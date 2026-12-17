import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { hashPassword, validateNewPassword, verifyPassword } from "./passwords.js";

const LOCK_ATTEMPTS = 5;
const LOCK_DURATION_MS = 15 * 60 * 1000;

function normalizeLogin(login) {
  return login.trim().toLowerCase();
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function createAuthService(database, { sessionIdleMinutes = 30, now = () => new Date() } = {}) {
  const dummy = hashPassword("DummyPassword2026");

  function withDepartments(user) {
    if (!user) return null;
    const departmentCodes = database.prepare("SELECT department_code FROM user_departments WHERE user_id = ? ORDER BY department_code").all(user.id || user.user_id).map((row) => row.department_code);
    return { ...user, department_codes: departmentCodes.length ? departmentCodes : (user.department_code ? [user.department_code] : ["COMPANY"]) };
  }

  function findUserByLogin(login) {
    return withDepartments(database.prepare("SELECT * FROM users WHERE login_normalized = ?").get(normalizeLogin(login)));
  }

  function getFailure(loginHash, currentTime) {
    const failure = database.prepare("SELECT * FROM login_failures WHERE login_hash = ?").get(loginHash);
    if (!failure) return null;
    if (failure.blocked_until && new Date(failure.blocked_until) <= currentTime) {
      database.prepare("DELETE FROM login_failures WHERE login_hash = ?").run(loginHash);
      return null;
    }
    return failure;
  }

  function recordFailure(loginHash, currentTime) {
    const existing = getFailure(loginHash, currentTime);
    const attempts = (existing?.attempts || 0) + 1;
    const blockedUntil = attempts >= LOCK_ATTEMPTS
      ? new Date(currentTime.getTime() + LOCK_DURATION_MS).toISOString()
      : null;
    database.prepare(`
      INSERT INTO login_failures (login_hash, attempts, blocked_until, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(login_hash) DO UPDATE SET
        attempts = excluded.attempts,
        blocked_until = excluded.blocked_until,
        updated_at = excluded.updated_at
    `).run(loginHash, attempts, blockedUntil, currentTime.toISOString());
    return { attempts, blockedUntil };
  }

  function createSession(userId, currentTime) {
    const token = randomBytes(32).toString("base64url");
    const csrfToken = randomBytes(24).toString("base64url");
    database.prepare(`
      INSERT INTO sessions (token_hash, user_id, csrf_token, created_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(sha256(token), userId, csrfToken, currentTime.toISOString(), currentTime.toISOString());
    return { token, csrfToken };
  }

  function login(login, password) {
    const currentTime = now();
    const normalized = normalizeLogin(login);
    const loginHash = sha256(normalized);
    const failure = getFailure(loginHash, currentTime);
    if (failure?.blocked_until) {
      return {
        status: "blocked",
        remainingSeconds: Math.max(1, Math.ceil((new Date(failure.blocked_until) - currentTime) / 1000))
      };
    }

    const user = findUserByLogin(normalized);
    const validPassword = user?.status === "ACTIVE" && user.password_hash
      ? verifyPassword(password, user.password_salt, user.password_hash)
      : verifyPassword(password, dummy.salt, dummy.hash) && false;

    if (!validPassword) {
      const result = recordFailure(loginHash, currentTime);
      if (result.blockedUntil) {
        return { status: "blocked", remainingSeconds: LOCK_DURATION_MS / 1000 };
      }
      return { status: "invalid", remainingAttempts: LOCK_ATTEMPTS - result.attempts };
    }

    database.prepare("DELETE FROM login_failures WHERE login_hash = ?").run(loginHash);
    if (user.must_change_password && user.temporary_password_expires_at && new Date(user.temporary_password_expires_at) <= currentTime) {
      return { status: "temporary_expired" };
    }

    const session = createSession(user.id, currentTime);
    database.prepare("UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?")
      .run(currentTime.toISOString(), currentTime.toISOString(), user.id);
    return { status: "success", user, session };
  }

  function getSession(token, { touch = true } = {}) {
    if (!token) return null;
    const tokenHash = sha256(token);
    const session = database.prepare(`
      SELECT s.token_hash, s.user_id, s.csrf_token, s.created_at, s.last_seen_at,
             u.login, u.first_name, u.last_name, u.email, u.role, u.department_code,
             u.status, u.must_change_password, u.temporary_password_expires_at
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?
    `).get(tokenHash);
    if (!session || session.status !== "ACTIVE") return null;

    const currentTime = now();
    const configuredIdle = Number(database.prepare("SELECT value FROM auth_settings WHERE key = 'session_idle_minutes'").get()?.value || sessionIdleMinutes);
    const idleMs = currentTime - new Date(session.last_seen_at);
    if (idleMs > configuredIdle * 60 * 1000) {
      database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
      return null;
    }
    if (touch) {
      database.prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?")
        .run(currentTime.toISOString(), tokenHash);
    }
    return { ...withDepartments(session), tokenHash };
  }

  function changePassword({ session, currentPassword, newPassword, repeatedPassword }) {
    const user = database.prepare("SELECT * FROM users WHERE id = ?").get(session.user_id);
    if (!user || !verifyPassword(currentPassword, user.password_salt, user.password_hash)) {
      return { status: "invalid_current", field: user?.must_change_password ? "temporaryPassword" : "currentPassword" };
    }
    if (newPassword !== repeatedPassword) return { status: "mismatch", field: "repeatedPassword" };
    const passwordError = validateNewPassword(newPassword, currentPassword);
    if (passwordError) return { status: "invalid_new", field: "newPassword", message: passwordError };

    const replacement = hashPassword(newPassword);
    const currentTime = now().toISOString();
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare(`
        UPDATE users SET password_hash = ?, password_salt = ?, password_changed_at = ?,
          temporary_password_expires_at = NULL, must_change_password = 0, updated_at = ?
        WHERE id = ?
      `).run(replacement.hash, replacement.salt, currentTime, currentTime, user.id);
      database.prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash != ?")
        .run(user.id, session.tokenHash);
      database.prepare("UPDATE sessions SET csrf_token = ?, last_seen_at = ? WHERE token_hash = ?")
        .run(randomBytes(24).toString("base64url"), currentTime, session.tokenHash);
      database.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
        .run(currentTime, user.id);
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return { status: "success" };
  }

  function logout(token) {
    if (!token) return;
    database.prepare("DELETE FROM sessions WHERE token_hash = ?").run(sha256(token));
  }

  function isCsrfValid(session, token) {
    if (!session?.csrf_token || !token) return false;
    const expected = Buffer.from(session.csrf_token);
    const actual = Buffer.from(token);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  return { login, getSession, changePassword, logout, isCsrfValid };
}
