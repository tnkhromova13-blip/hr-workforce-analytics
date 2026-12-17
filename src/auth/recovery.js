import { createHash, randomBytes, randomUUID } from "node:crypto";
import { hashPassword, validateNewPassword } from "./passwords.js";

const tokenHash = (token) => createHash("sha256").update(token).digest("hex");

export class RecoveryError extends Error {
  constructor(code, message, field = null) {
    super(message);
    this.name = "RecoveryError";
    this.code = code;
    this.field = field;
  }
}

export function createRecoveryService(database, { now = () => new Date(), tokenLifetimeMinutes = 30 } = {}) {
  function request(identifier) {
    const normalized = String(identifier || "").trim().toLowerCase();
    const user = database.prepare(`SELECT id, login, first_name, last_name, email FROM users
      WHERE status = 'ACTIVE' AND (login_normalized = ? OR lower(trim(email)) = ?)`)
      .get(normalized, normalized);
    if (!user) return null;

    const currentTime = now();
    const expiresAt = new Date(currentTime.getTime() + tokenLifetimeMinutes * 60 * 1000);
    const token = randomBytes(32).toString("base64url");
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
        .run(currentTime.toISOString(), user.id);
      database.prepare(`INSERT INTO password_reset_tokens
        (id, user_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)`)
        .run(randomUUID(), user.id, tokenHash(token), currentTime.toISOString(), expiresAt.toISOString());
      database.prepare("INSERT OR IGNORE INTO recovery_requests (id, user_id, status, created_at) VALUES (?, ?, 'OPEN', ?)")
        .run(randomUUID(), user.id, currentTime.toISOString());
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }

    const hrRecipients = database.prepare("SELECT email FROM users WHERE status = 'ACTIVE' AND role = 'HR' ORDER BY id")
      .all().map((row) => row.email);
    return { user, token, expiresAt: expiresAt.toISOString(), hrRecipients };
  }

  function inspect(token) {
    if (!token) return null;
    const record = database.prepare(`SELECT t.id, t.user_id, t.expires_at, t.used_at, u.status
      FROM password_reset_tokens t JOIN users u ON u.id = t.user_id WHERE t.token_hash = ?`)
      .get(tokenHash(token));
    if (!record || record.used_at || record.status !== "ACTIVE" || Date.parse(record.expires_at) <= now().getTime()) return null;
    return { tokenId: record.id, userId: record.user_id, expiresAt: record.expires_at };
  }

  function reset({ token, newPassword, repeatedPassword }) {
    if (newPassword !== repeatedPassword) throw new RecoveryError("PASSWORD_MISMATCH", "Пароли не совпадают", "repeatedPassword");
    const validationMessage = validateNewPassword(newPassword || "", "");
    if (validationMessage) throw new RecoveryError("INVALID_PASSWORD", validationMessage, "newPassword");

    const currentTime = now();
    const record = inspect(token);
    if (!record) throw new RecoveryError("INVALID_TOKEN", "Ссылка недействительна или срок её действия истёк");
    const password = hashPassword(newPassword);

    database.exec("BEGIN IMMEDIATE");
    try {
      const consumed = database.prepare(`UPDATE password_reset_tokens SET used_at = ?
        WHERE id = ? AND used_at IS NULL AND expires_at > ?`).run(currentTime.toISOString(), record.tokenId, currentTime.toISOString());
      if (consumed.changes !== 1) throw new RecoveryError("INVALID_TOKEN", "Ссылка недействительна или срок её действия истёк");
      database.prepare(`UPDATE users SET password_hash = ?, password_salt = ?, password_changed_at = ?,
        temporary_password_expires_at = NULL, must_change_password = 0, updated_at = ? WHERE id = ? AND status = 'ACTIVE'`)
        .run(password.hash, password.salt, currentTime.toISOString(), currentTime.toISOString(), record.userId);
      database.prepare("DELETE FROM sessions WHERE user_id = ?").run(record.userId);
      database.prepare("UPDATE recovery_requests SET status = 'RESOLVED', resolved_at = ? WHERE user_id = ? AND status = 'OPEN'")
        .run(currentTime.toISOString(), record.userId);
      database.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL")
        .run(currentTime.toISOString(), record.userId);
      database.prepare(`INSERT INTO admin_audit (id, actor_id, action, target_id, details_json, created_at)
        VALUES (?, 'self-recovery', 'PASSWORD_RESET_BY_LINK', ?, '{}', ?)`)
        .run(randomUUID(), record.userId, currentTime.toISOString());
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return { userId: record.userId };
  }

  function cleanupExpired() {
    const cutoff = new Date(now().getTime() - 24 * 60 * 60 * 1000).toISOString();
    return database.prepare("DELETE FROM password_reset_tokens WHERE expires_at < ?").run(cutoff).changes;
  }

  return { request, inspect, reset, cleanupExpired };
}
