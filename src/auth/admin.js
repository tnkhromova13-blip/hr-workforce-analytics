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
    if (input.role === "MANAGER" && !input.departmentCode?.trim()) throw new AdminError("DEPARTMENT_REQUIRED", "Выберите подразделение руководителя", "departmentCode");
    const loginConflict = database.prepare("SELECT id FROM users WHERE login_normalized = ? AND id != COALESCE(?, '')").get(normalize(input.login), existingId);
    if (loginConflict) throw new AdminError("LOGIN_CONFLICT", "Этот логин уже используется, включая архив", "login", 409);
    const emailConflict = database.prepare("SELECT id FROM users WHERE lower(trim(email)) = ? AND status = 'ACTIVE' AND id != COALESCE(?, '')").get(normalize(input.email), existingId);
    if (emailConflict) throw new AdminError("EMAIL_CONFLICT", "Эта почта уже используется активной записью", "email", 409);
  }

  function issuePassword(userId) {
    const plain = temporaryPassword();
    const password = hashPassword(plain);
    const currentTime = now();
    database.prepare(`UPDATE users SET password_hash = ?, password_salt = ?, password_changed_at = NULL,
      temporary_password_expires_at = ?, must_change_password = 1, updated_at = ? WHERE id = ?`)
      .run(password.hash, password.salt, new Date(currentTime.getTime() + 72 * 60 * 60 * 1000).toISOString(), currentTime.toISOString(), userId);
    database.prepare("DELETE FROM sessions WHERE user_id = ?").run(userId);
    return plain;
  }

  function listUsers({ search = "", status = "", role = "", department = "" } = {}) {
    const clauses = [];
    const params = [];
    if (search.trim()) {
      clauses.push("(lower(first_name || ' ' || last_name) LIKE ? OR lower(email) LIKE ? OR login_normalized LIKE ?)");
      const pattern = `%${normalize(search)}%`;
      params.push(pattern, pattern, pattern);
    }
    if (status) { clauses.push("status = ?"); params.push(status); }
    if (role) { clauses.push("role = ?"); params.push(role); }
    if (department) { clauses.push("department_code = ?"); params.push(department); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    return database.prepare(`SELECT id, login, first_name, last_name, email, role, department_code, status, last_login_at, must_change_password, temporary_password_expires_at FROM users ${where} ORDER BY status, last_name, first_name`).all(...params);
  }

  function getUser(id) {
    return database.prepare("SELECT id, login, first_name, last_name, email, role, department_code, status, last_login_at, must_change_password, temporary_password_expires_at FROM users WHERE id = ?").get(id) || null;
  }

  function createUser(actorId, input) {
    validateUser(input);
    const id = randomUUID();
    const currentTime = now().toISOString();
    database.prepare(`INSERT INTO users (id, login, login_normalized, first_name, last_name, email, role, department_code, status,
      must_change_password, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 1, ?, ?)`)
      .run(id, input.login.trim(), normalize(input.login), input.firstName.trim(), input.lastName.trim(), input.email.trim(), input.role, input.role === "MANAGER" ? input.departmentCode.trim() : null, currentTime, currentTime);
    const password = issuePassword(id);
    audit(actorId, "USER_CREATED", id, { role: input.role, departmentCode: input.departmentCode || null });
    return { user: getUser(id), temporaryPassword: password };
  }

  function updateUser(actorId, id, input) {
    const current = getUser(id);
    if (!current) throw new AdminError("NOT_FOUND", "Пользователь не найден", null, 404);
    validateUser(input, id);
    if (current.role === "HR" && input.role !== "HR") ensureAnotherActiveHr(id);
    database.prepare(`UPDATE users SET login = ?, login_normalized = ?, first_name = ?, last_name = ?, email = ?, role = ?, department_code = ?, updated_at = ? WHERE id = ?`)
      .run(input.login.trim(), normalize(input.login), input.firstName.trim(), input.lastName.trim(), input.email.trim(), input.role, input.role === "MANAGER" ? input.departmentCode.trim() : null, now().toISOString(), id);
    const rightsChanged = current.login !== input.login.trim() || current.role !== input.role || current.department_code !== (input.role === "MANAGER" ? input.departmentCode.trim() : null);
    if (rightsChanged) database.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    audit(actorId, "USER_UPDATED", id, { rightsChanged });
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
      database.prepare("UPDATE users SET status = 'ARCHIVED', password_hash = NULL, password_salt = NULL, temporary_password_expires_at = NULL, must_change_password = 0, updated_at = ? WHERE id = ?").run(now().toISOString(), id);
      database.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
      database.prepare("UPDATE recovery_requests SET status = 'CLOSED', resolved_at = ? WHERE user_id = ? AND status = 'OPEN'").run(now().toISOString(), id);
      audit(actorId, "USER_ARCHIVED", id, { reason });
      database.exec("COMMIT");
    } catch (error) { database.exec("ROLLBACK"); throw error; }
    return getUser(id);
  }

  function restoreUser(actorId, id) {
    const user = getUser(id);
    if (!user) throw new AdminError("NOT_FOUND", "Пользователь не найден", null, 404);
    const emailConflict = database.prepare("SELECT id FROM users WHERE lower(trim(email)) = lower(trim(?)) AND status = 'ACTIVE' AND id != ?").get(user.email, id);
    if (emailConflict) throw new AdminError("EMAIL_CONFLICT", "Почта уже используется активной записью", "email", 409);
    if (user.role === "MANAGER" && !user.department_code) throw new AdminError("DEPARTMENT_REQUIRED", "Сначала назначьте подразделение", "departmentCode", 409);
    database.prepare("UPDATE users SET status = 'ACTIVE', updated_at = ? WHERE id = ?").run(now().toISOString(), id);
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

  return { listUsers, getUser, createUser, updateUser, archiveUser, restoreUser, resetPassword, requestRecovery, getNotifications, getAudit, updateIdleMinutes, getIdleMinutes };
}
