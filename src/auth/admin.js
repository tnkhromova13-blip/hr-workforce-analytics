import { randomBytes, randomUUID } from "node:crypto";
import { hashPassword } from "./passwords.js";

const ROLES = new Set(["HR", "DIRECTOR", "MANAGER"]);

export class AdminError extends Error {
  constructor(code, message, field = null, statusCode = 422) {
    super(message);
    this.name = "AdminError";
    this.code = code;
    this.field = field;
    this.statusCode = statusCode;
  }
}

function normalize(value) {
  return value.trim().toLowerCase();
}

function normalizeDepartmentCodes(input) {
  const supplied = Array.isArray(input.departmentCodes)
    ? input.departmentCodes
    : [input.departmentCodes || input.departmentCode];
  const codes = [...new Set(supplied.map((value) => String(value || "").trim()).filter(Boolean))].sort();
  return codes.includes("COMPANY") ? ["COMPANY"] : codes;
}

function temporaryPassword() {
  const letters = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const all = letters + digits;
  let value = letters[randomBytes(1)[0] % letters.length] + digits[randomBytes(1)[0] % digits.length];
  while (value.length < 16) value += all[randomBytes(1)[0] % all.length];
  return [...value].sort(() => randomBytes(1)[0] - 128).join("");
}

export function createAdminService(database, { now = () => new Date() } = {}) {
  function audit(actorId, action, targetId, details = {}) {
    database.prepare("INSERT INTO admin_audit (id, actor_id, action, target_id, details_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(randomUUID(), actorId, action, targetId || null, JSON.stringify(details), now().toISOString());
  }

  function validateUser(input, existingId = null) {
    const required = ["firstName", "lastName", "email", "login", "role"];
    for (const field of required) if (!input[field]?.trim()) throw new AdminError("REQUIRED", "Заполните обязательное поле", field);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(input.email.trim())) throw new AdminError("INVALID_EMAIL", "Укажите корректную рабочую почту", "email");
    if (!ROLES.has(input.role)) throw new AdminError("INVALID_ROLE", "Выберите допустимую роль", "role");
    const departmentCodes = normalizeDepartmentCodes(input);
    if (!departmentCodes.length) throw new AdminError("DEPARTMENT_REQUIRED", "Выберите хотя бы одно подразделение", "departmentCodes");
    if (departmentCodes.some((code) => !/^[A-ZА-ЯЁ0-9_-]+$/u.test(code))) throw new AdminError("INVALID_DEPARTMENT", "Выбран недопустимый доступ к данным", "departmentCodes");
    const loginConflict = database.prepare("SELECT id FROM users WHERE login_normalized = ? AND id != COALESCE(?, '')").get(normalize(input.login), existingId);
    if (loginConflict) throw new AdminError("LOGIN_CONFLICT", "Этот логин уже используется, включая архив", "login", 409);
    const emailConflict = database.prepare("SELECT id FROM users WHERE lower(trim(email)) = ? AND status = 'ACTIVE' AND id != COALESCE(?, '')").get(normalize(input.email), existingId);
    if (emailConflict) throw new AdminError("EMAIL_CONFLICT", "Эта почта уже используется активной записью", "email", 409);
    return departmentCodes;
  }

  function departmentCodesForUser(userId, fallback = null) {
    const codes = database.prepare("SELECT department_code FROM user_departments WHERE user_id = ? ORDER BY department_code").all(userId).map((row) => row.department_code);
    return codes.length ? codes : (fallback ? [fallback] : []);
  }

  function withDepartments(user) {
    return user ? { ...user, department_codes: user.anonymized_at ? [] : departmentCodesForUser(user.id, user.department_code) } : null;
  }

  function replaceDepartments(userId, departmentCodes) {
    database.prepare("DELETE FROM user_departments WHERE user_id = ?").run(userId);
    const insert = database.prepare("INSERT INTO user_departments (user_id, department_code) VALUES (?, ?)");
    for (const code of departmentCodes) insert.run(userId, code);
  }

  function issuePassword(userId) {
    const plain = temporaryPassword();
    const password = hashPassword(plain);
    const currentTime = now();
    database.prepare(`UPDATE users SET password_hash = ?, password_salt = ?, password_changed_at = NULL,
      temporary_password_expires_at = ?, must_change_password = 1, updated_at = ? WHERE id = ?`)
      .run(password.hash, password.salt, new Date(currentTime.getTime() + 72 * 60 * 60 * 1000).toISOString(), currentTime.toISOString(), userId);
    database.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    database.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL").run(currentTime.toISOString(), userId);
    return plain;
  }

  function listUsers({ search = "", status = "", role = "", department = "" } = {}) {
    const clauses = [];
    const params = [];
    if (search.trim()) {
      clauses.push("(lower(u.first_name || ' ' || u.last_name) LIKE ? OR lower(u.email) LIKE ? OR u.login_normalized LIKE ?)");
      const pattern = `%${normalize(search)}%`;
      params.push(pattern, pattern, pattern);
    }
    if (status) { clauses.push("u.status = ?"); params.push(status); }
    if (role) { clauses.push("u.role = ?"); params.push(role); }
    if (department) { clauses.push("EXISTS (SELECT 1 FROM user_departments ud WHERE ud.user_id = u.id AND ud.department_code = ?)"); params.push(department); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return database.prepare(`SELECT u.id, u.login, u.first_name, u.last_name, u.email, u.role, u.department_code, u.status, u.last_login_at, u.must_change_password, u.temporary_password_expires_at, u.archived_at, u.anonymized_at FROM users u ${where} ORDER BY u.status, u.last_name, u.first_name`).all(...params).map(withDepartments);
  }

  function getUser(id) {
    return withDepartments(database.prepare("SELECT id, login, first_name, last_name, email, role, department_code, status, last_login_at, must_change_password, temporary_password_expires_at, archived_at, anonymized_at FROM users WHERE id = ?").get(id) || null);
  }

  function createUser(actorId, input) {
    const departmentCodes = validateUser(input);
    const id = randomUUID();
    const currentTime = now().toISOString();
    const primaryDepartment = departmentCodes[0];
    database.exec("BEGIN IMMEDIATE");
    let password;
    try {
      database.prepare(`INSERT INTO users (id, login, login_normalized, first_name, last_name, email, role, department_code, status,
        must_change_password, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`)
        .run(id, input.login.trim(), normalize(input.login), input.firstName.trim(), input.lastName.trim(), input.email.trim(), input.role, primaryDepartment, currentTime, currentTime);
      replaceDepartments(id, departmentCodes);
      password = issuePassword(id);
      audit(actorId, "USER_CREATED", id, { role: input.role, departmentCodes });
      database.exec("COMMIT");
    } catch (error) { database.exec("ROLLBACK"); throw error; }
    return { user: getUser(id), temporaryPassword: password };
  }

  function updateUser(actorId, id, input) {
    const current = getUser(id);
    if (!current) throw new AdminError("NOT_FOUND", "Пользователь не найден", null, 404);
    if (current.anonymized_at) throw new AdminError("ANONYMIZED", "Обезличенную архивную запись нельзя восстановить или заполнить заново", null, 409);
    const departmentCodes = validateUser(input, id);
    if (current.role === "HR" && input.role !== "HR") ensureAnotherActiveHr(id);
    const currentCodes = current.department_codes || [];
    const rightsChanged = current.login !== input.login.trim() || current.role !== input.role || currentCodes.join("|") !== departmentCodes.join("|");
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare(`UPDATE users SET login = ?, login_normalized = ?, first_name = ?, last_name = ?, email = ?, role = ?, department_code = ?, updated_at = ? WHERE id = ?`)
        .run(input.login.trim(), normalize(input.login), input.firstName.trim(), input.lastName.trim(), input.email.trim(), input.role, departmentCodes[0], now().toISOString(), id);
      replaceDepartments(id, departmentCodes);
      database.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL").run(now().toISOString(), id);
      if (rightsChanged) database.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
      audit(actorId, "USER_UPDATED", id, { rightsChanged, departmentCodes });
      database.exec("COMMIT");
    } catch (error) { database.exec("ROLLBACK"); throw error; }
    return getUser(id);
  }

  function ensureAnotherActiveHr(excludedId) {
    const count = database.prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'HR' AND status = 'ACTIVE' AND id != ?").get(excludedId).count;
    if (count < 1) throw new AdminError("LAST_HR", "Нельзя отключить или изменить роль последнего активного HR", null, 409);
  }

  function archiveUser(actorId, id, reason = "") {
    const user = getUser(id);
    if (!user) throw new AdminError("NOT_FOUND", "Пользователь не найден", null, 404);
    if (user.status === "ARCHIVED") return user;
    if (user.role === "HR") ensureAnotherActiveHr(id);
    database.exec("BEGIN IMMEDIATE");
    try {
      const archivedAt = now().toISOString();
      database.prepare("UPDATE users SET status = 'ARCHIVED', password_hash = NULL, password_salt = NULL, temporary_password_expires_at = NULL, must_change_password = 0, archived_at = ?, anonymized_at = NULL, updated_at = ? WHERE id = ?").run(archivedAt, archivedAt, id);
      database.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
      database.prepare("UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL").run(archivedAt, id);
      database.prepare("UPDATE recovery_requests SET status = 'CLOSED', resolved_at = ? WHERE user_id = ? AND status = 'OPEN'").run(now().toISOString(), id);
      audit(actorId, "USER_ARCHIVED", id, { reason });
      database.exec("COMMIT");
    } catch (error) { database.exec("ROLLBACK"); throw error; }
    return getUser(id);
  }

  function restoreUser(actorId, id) {
    const user = getUser(id);
    if (!user) throw new AdminError("NOT_FOUND", "Пользователь не найден", null, 404);
    if (user.anonymized_at) throw new AdminError("ANONYMIZED", "Срок хранения персональных полей истёк: запись обезличена и восстановлению не подлежит", null, 409);
    const emailConflict = database.prepare("SELECT id FROM users WHERE lower(trim(email)) = lower(trim(?)) AND status = 'ACTIVE' AND id != ?").get(user.email, id);
    if (emailConflict) throw new AdminError("EMAIL_CONFLICT", "Почта уже используется активной записью", "email", 409);
    if (!user.department_codes.length) throw new AdminError("DEPARTMENT_REQUIRED", "Сначала назначьте подразделение", "departmentCodes", 409);
    database.prepare("UPDATE users SET status = 'ACTIVE', archived_at = NULL, updated_at = ? WHERE id = ?").run(now().toISOString(), id);
    const password = issuePassword(id);
    audit(actorId, "USER_RESTORED", id);
    return { user: getUser(id), temporaryPassword: password };
  }

  function resetPassword(actorId, id) {
    const user = getUser(id);
    if (!user || user.status !== "ACTIVE") throw new AdminError("NOT_ACTIVE", "Сброс доступен только активному пользователю", null, 409);
    const password = issuePassword(id);
    database.prepare("UPDATE recovery_requests SET status = 'RESOLVED', resolved_at = ? WHERE user_id = ? AND status = 'OPEN'").run(now().toISOString(), id);
    audit(actorId, "PASSWORD_RESET", id);
    return { user: getUser(id), temporaryPassword: password };
  }

  function requestRecovery(identifier) {
    const normalized = normalize(identifier);
    const user = database.prepare("SELECT id FROM users WHERE status = 'ACTIVE' AND (login_normalized = ? OR lower(trim(email)) = ?)").get(normalized, normalized);
    if (user) database.prepare("INSERT OR IGNORE INTO recovery_requests (id, user_id, status, created_at) VALUES (?, ?, 'OPEN', ?)").run(randomUUID(), user.id, now().toISOString());
  }

  function getNotifications() {
    const requests = database.prepare(`SELECT r.id, r.created_at, u.id AS user_id, u.first_name, u.last_name, u.login FROM recovery_requests r JOIN users u ON u.id = r.user_id WHERE r.status = 'OPEN' ORDER BY r.created_at`).all();
    const expiring = database.prepare("SELECT id, first_name, last_name, login, temporary_password_expires_at FROM users WHERE status = 'ACTIVE' AND must_change_password = 1 ORDER BY temporary_password_expires_at").all();
    return { requests, expiring };
  }

  function getAudit() {
    return database.prepare("SELECT * FROM admin_audit ORDER BY created_at DESC LIMIT 200").all().map((row) => ({ ...row, details: JSON.parse(row.details_json) }));
  }

  function updateIdleMinutes(actorId, minutes) {
    if (!Number.isInteger(minutes) || minutes < 5 || minutes > 1440) throw new AdminError("INVALID_IDLE", "Укажите от 5 до 1440 минут", "idleMinutes");
    database.prepare("UPDATE auth_settings SET value = ?, updated_by = ?, updated_at = ? WHERE key = 'session_idle_minutes'").run(String(minutes), actorId, now().toISOString());
    audit(actorId, "SESSION_IDLE_UPDATED", null, { minutes });
  }

  function getIdleMinutes() {
    return Number(database.prepare("SELECT value FROM auth_settings WHERE key = 'session_idle_minutes'").get()?.value || 30);
  }

  function anonymizeExpiredArchivedUsers(actorId = "system") {
    const cutoff = new Date(now());
    cutoff.setUTCFullYear(cutoff.getUTCFullYear() - 1);
    const users = database.prepare(`SELECT id, role FROM users
      WHERE status = 'ARCHIVED' AND anonymized_at IS NULL AND archived_at IS NOT NULL AND archived_at <= ?
      ORDER BY archived_at, id`).all(cutoff.toISOString());
    if (!users.length) return { anonymizedCount: 0 };
    const timestamp = now().toISOString();
    database.exec("BEGIN IMMEDIATE");
    try {
      for (const user of users) {
        const anonymousLogin = `archived-${user.id}`;
        database.prepare(`UPDATE users SET login = ?, login_normalized = ?, first_name = 'Архивный', last_name = 'пользователь',
          email = ?, department_code = ?, password_hash = NULL, password_salt = NULL, temporary_password_expires_at = NULL,
          must_change_password = 0, anonymized_at = ?, updated_at = ? WHERE id = ?`)
          .run(anonymousLogin, anonymousLogin.toLowerCase(), `${anonymousLogin}@invalid.local`, user.role === "MANAGER" ? "ANONYMIZED" : null, timestamp, timestamp, user.id);
        database.prepare("DELETE FROM user_departments WHERE user_id = ?").run(user.id);
        audit(actorId, "USER_ANONYMIZED", user.id, { retentionMonths: 12 });
      }
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return { anonymizedCount: users.length };
  }

  function cleanupExpiredAudit(actorId = "system") {
    const cutoff = new Date(now());
    cutoff.setUTCMonth(cutoff.getUTCMonth() - 36);
    const expired = database.prepare("SELECT id FROM admin_audit WHERE created_at < ? ORDER BY created_at, id").all(cutoff.toISOString());
    if (!expired.length) return { removedCount: 0, retentionMonths: 36 };
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("DELETE FROM admin_audit WHERE created_at < ?").run(cutoff.toISOString());
      audit(actorId, "AUDIT_ROTATED", null, { removedCount: expired.length, retentionMonths: 36 });
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return { removedCount: expired.length, retentionMonths: 36 };
  }

  return { listUsers, getUser, createUser, updateUser, archiveUser, restoreUser, resetPassword, requestRecovery, getNotifications, getAudit, updateIdleMinutes, getIdleMinutes, anonymizeExpiredArchivedUsers, cleanupExpiredAudit };
}
