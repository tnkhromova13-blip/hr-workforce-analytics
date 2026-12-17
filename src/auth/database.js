import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hashPassword } from "./passwords.js";

export const TEST_ACCOUNTS = Object.freeze([
  {
    id: "test-hr",
    login: "hr.test",
    password: "HrSafe2026Pass",
    firstName: "Елена",
    lastName: "Крылова",
    email: "hr.test@example.local",
    role: "HR",
    departmentCode: null,
    mustChangePassword: false
  },
  {
    id: "test-director",
    login: "director.test",
    password: "Director2026Pass",
    firstName: "Игорь",
    lastName: "Демидов",
    email: "director.test@example.local",
    role: "DIRECTOR",
    departmentCode: null,
    mustChangePassword: false
  },
  {
    id: "test-manager-a",
    login: "manager.a.test",
    password: "Manager2026Pass",
    firstName: "Анна",
    lastName: "Волкова",
    email: "manager.a.test@example.local",
    role: "MANAGER",
    departmentCode: "A",
    mustChangePassword: false
  },
  {
    id: "test-first-login",
    login: "first.login.test",
    password: "Temporary2026",
    firstName: "Мария",
    lastName: "Орлова",
    email: "first.login.test@example.local",
    role: "MANAGER",
    departmentCode: "A",
    mustChangePassword: true
  }
]);

const MIGRATION = `
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS schema_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    login TEXT NOT NULL,
    login_normalized TEXT NOT NULL UNIQUE,
    first_name TEXT NOT NULL,
    last_name TEXT NOT NULL,
    email TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('HR', 'DIRECTOR', 'MANAGER')),
    department_code TEXT,
    status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'ARCHIVED')),
    password_hash TEXT,
    password_salt TEXT,
    password_changed_at TEXT,
    temporary_password_expires_at TEXT,
    must_change_password INTEGER NOT NULL DEFAULT 0 CHECK (must_change_password IN (0, 1)),
    last_login_at TEXT,
    archived_at TEXT,
    anonymized_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((role = 'MANAGER' AND department_code IS NOT NULL) OR role != 'MANAGER')
  );
  CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    csrf_token TEXT NOT NULL,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sessions_user_id_idx ON sessions(user_id);
  CREATE INDEX IF NOT EXISTS sessions_last_seen_idx ON sessions(last_seen_at);
  CREATE TABLE IF NOT EXISTS user_departments (
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    department_code TEXT NOT NULL,
    PRIMARY KEY (user_id, department_code)
  );
  CREATE INDEX IF NOT EXISTS user_departments_department_idx ON user_departments(department_code);
  CREATE TABLE IF NOT EXISTS login_failures (
    login_hash TEXT PRIMARY KEY,
    attempts INTEGER NOT NULL,
    blocked_until TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS admin_audit (
    id TEXT PRIMARY KEY,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target_id TEXT,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS admin_audit_created_idx ON admin_audit(created_at DESC);
  CREATE TABLE IF NOT EXISTS recovery_requests (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('OPEN', 'RESOLVED', 'CLOSED')),
    created_at TEXT NOT NULL,
    resolved_at TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS recovery_requests_open_idx ON recovery_requests(user_id) WHERE status = 'OPEN';
  CREATE TABLE IF NOT EXISTS password_reset_tokens (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    used_at TEXT
  );
  CREATE INDEX IF NOT EXISTS password_reset_tokens_user_idx ON password_reset_tokens(user_id, created_at DESC);
  CREATE INDEX IF NOT EXISTS password_reset_tokens_expiry_idx ON password_reset_tokens(expires_at);
  CREATE TABLE IF NOT EXISTS mail_delivery_log (
    id TEXT PRIMARY KEY,
    user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
    recipient TEXT NOT NULL,
    template TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('SENT', 'FAILED', 'SKIPPED')),
    error_code TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT
  );
  CREATE INDEX IF NOT EXISTS mail_delivery_log_created_idx ON mail_delivery_log(created_at DESC);
  CREATE INDEX IF NOT EXISTS mail_delivery_log_user_idx ON mail_delivery_log(user_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS auth_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_by TEXT,
    updated_at TEXT NOT NULL
  );
`;

export function openAuthDatabase(databasePath, { seedTestUsers = false, now = () => new Date() } = {}) {
  if (databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  database.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");

  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(MIGRATION);
    database.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (1, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (2, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO user_departments (user_id, department_code) SELECT id, COALESCE(department_code, 'COMPANY') FROM users").run();
    database.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (3, ?)").run(now().toISOString());
    const userColumns = database.prepare("PRAGMA table_info(users)").all();
    if (!userColumns.some((column) => column.name === "archived_at")) database.exec("ALTER TABLE users ADD COLUMN archived_at TEXT");
    if (!userColumns.some((column) => column.name === "anonymized_at")) database.exec("ALTER TABLE users ADD COLUMN anonymized_at TEXT");
    database.prepare("UPDATE users SET archived_at = updated_at WHERE status = 'ARCHIVED' AND archived_at IS NULL").run();
    database.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (4, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (5, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO auth_settings (key, value, updated_at) VALUES ('session_idle_minutes', '30', ?)").run(now().toISOString());
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    database.close();
    throw error;
  }

  if (seedTestUsers) seedUsers(database, now());
  return database;
}

function seedUsers(database, now) {
  const insert = database.prepare(`
    INSERT OR IGNORE INTO users (
      id, login, login_normalized, first_name, last_name, email, role, department_code,
      password_hash, password_salt, password_changed_at, temporary_password_expires_at,
      must_change_password, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const createdAt = now.toISOString();
  const insertDepartment = database.prepare("INSERT OR IGNORE INTO user_departments (user_id, department_code) VALUES (?, ?)");

  database.exec("BEGIN IMMEDIATE");
  try {
    for (const account of TEST_ACCOUNTS) {
      const password = hashPassword(account.password);
      const temporaryExpiresAt = account.mustChangePassword
        ? new Date(now.getTime() + 72 * 60 * 60 * 1000).toISOString()
        : null;
      insert.run(
        account.id,
        account.login,
        account.login.toLowerCase(),
        account.firstName,
        account.lastName,
        account.email,
        account.role,
        account.departmentCode,
        password.hash,
        password.salt,
        account.mustChangePassword ? null : createdAt,
        temporaryExpiresAt,
        account.mustChangePassword ? 1 : 0,
        createdAt,
        createdAt
      );
      insertDepartment.run(account.id, account.departmentCode || "COMPANY");
    }
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}
