import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const MIGRATION = `
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS business_migrations (
    version INTEGER PRIMARY KEY,
    applied_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS departments (
    code TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    active INTEGER NOT NULL DEFAULT 1 CHECK (active IN (0, 1))
  );
  CREATE TABLE IF NOT EXISTS uploads (
    id TEXT PRIMARY KEY,
    source_type TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('ACCEPTED', 'REJECTED')),
    periods_json TEXT NOT NULL,
    is_synthetic INTEGER NOT NULL DEFAULT 0 CHECK (is_synthetic IN (0, 1)),
    unverified_fields_json TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS upload_versions (
    id TEXT PRIMARY KEY,
    upload_id TEXT NOT NULL REFERENCES uploads(id) ON DELETE RESTRICT,
    version_number INTEGER NOT NULL CHECK (version_number > 0),
    correction_reason TEXT,
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (upload_id, version_number)
  );
  CREATE INDEX IF NOT EXISTS upload_versions_created_idx ON upload_versions(created_at DESC);
  CREATE TABLE IF NOT EXISTS original_files (
    id TEXT PRIMARY KEY,
    version_id TEXT NOT NULL UNIQUE REFERENCES upload_versions(id) ON DELETE RESTRICT,
    storage_key TEXT NOT NULL UNIQUE,
    original_filename TEXT NOT NULL,
    size_bytes INTEGER NOT NULL CHECK (size_bytes > 0),
    checksum_sha256 TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS metric_values (
    id TEXT PRIMARY KEY,
    version_id TEXT NOT NULL REFERENCES upload_versions(id) ON DELETE RESTRICT,
    scope_code TEXT NOT NULL,
    metric_code TEXT NOT NULL,
    period_type TEXT NOT NULL CHECK (period_type IN ('MONTH', 'YEAR')),
    period_id TEXT NOT NULL,
    value REAL NOT NULL,
    unit TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (version_id, scope_code, metric_code, period_type, period_id)
  );
  CREATE INDEX IF NOT EXISTS metric_period_idx ON metric_values(scope_code, period_type, period_id, metric_code);
  CREATE TABLE IF NOT EXISTS vacancy_snapshots (
    id TEXT PRIMARY KEY,
    version_id TEXT NOT NULL REFERENCES upload_versions(id) ON DELETE RESTRICT,
    vacancy_id TEXT NOT NULL,
    title TEXT,
    department_code TEXT NOT NULL,
    snapshot_month TEXT NOT NULL,
    opened_on TEXT NOT NULL,
    planned_close_on TEXT NOT NULL,
    actual_close_on TEXT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (version_id, vacancy_id, snapshot_month)
  );
  CREATE INDEX IF NOT EXISTS vacancy_period_idx ON vacancy_snapshots(department_code, snapshot_month);
  CREATE TABLE IF NOT EXISTS termination_reason_imports (
    id TEXT PRIMARY KEY,
    checksum_sha256 TEXT NOT NULL UNIQUE,
    storage_key TEXT UNIQUE,
    original_filename TEXT NOT NULL,
    size_bytes INTEGER CHECK (size_bytes > 0),
    reporting_year TEXT NOT NULL,
    row_count INTEGER NOT NULL CHECK (row_count > 0),
    created_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    replaces_import_id TEXT,
    correction_reason TEXT
  );
  CREATE TABLE IF NOT EXISTS termination_reasons (
    id TEXT PRIMARY KEY,
    import_id TEXT NOT NULL REFERENCES termination_reason_imports(id) ON DELETE RESTRICT,
    source_row INTEGER NOT NULL CHECK (source_row > 1),
    period_id TEXT NOT NULL,
    department_code TEXT NOT NULL,
    tenure_group TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at TEXT NOT NULL,
    UNIQUE (import_id, source_row)
  );
  CREATE INDEX IF NOT EXISTS termination_reason_period_idx ON termination_reasons(import_id, department_code, period_id);
  CREATE TABLE IF NOT EXISTS plans (
    id TEXT PRIMARY KEY,
    department_code TEXT NOT NULL,
    month TEXT NOT NULL,
    planned_headcount INTEGER NOT NULL CHECK (planned_headcount >= 0),
    state TEXT NOT NULL CHECK (state IN ('DRAFT', 'PENDING_CONFIRMATION', 'CONFIRMED')),
    version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
    author_id TEXT NOT NULL,
    confirmed_at TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE (department_code, month)
  );
  CREATE TABLE IF NOT EXISTS plan_history (
    id TEXT PRIMARY KEY,
    plan_id TEXT NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
    version INTEGER NOT NULL,
    planned_headcount INTEGER NOT NULL,
    state TEXT NOT NULL,
    author_id TEXT NOT NULL,
    recorded_at TEXT NOT NULL,
    UNIQUE (plan_id, version)
  );
  CREATE TABLE IF NOT EXISTS import_mappings (
    source_type TEXT NOT NULL,
    source_header TEXT NOT NULL,
    target_field TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (source_type, source_header)
  );
  CREATE TABLE IF NOT EXISTS business_audit_state (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    anchor_hash TEXT,
    head_hash TEXT,
    retention_days INTEGER NOT NULL DEFAULT 1095 CHECK (retention_days >= 365)
  );
  INSERT OR IGNORE INTO business_audit_state (id, retention_days) VALUES (1, 1095);
  CREATE TABLE IF NOT EXISTS business_audit (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    actor_id TEXT NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT,
    target_id TEXT,
    details_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    previous_hash TEXT,
    entry_hash TEXT NOT NULL UNIQUE
  );
  CREATE INDEX IF NOT EXISTS business_audit_created_idx ON business_audit(created_at, sequence);
  CREATE TABLE IF NOT EXISTS business_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_by TEXT,
    updated_at TEXT NOT NULL
  );
  INSERT OR IGNORE INTO business_settings (key, value, updated_at) VALUES ('published_retention_months', '36', '1970-01-01T00:00:00.000Z');
  CREATE TABLE IF NOT EXISTS pending_file_deletions (
    id TEXT PRIMARY KEY,
    storage_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
  );
`;

export function openBusinessDatabase(databasePath, { now = () => new Date() } = {}) {
  if (databasePath !== ":memory:") mkdirSync(dirname(databasePath), { recursive: true });
  const database = new DatabaseSync(databasePath);
  database.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
  database.exec("BEGIN IMMEDIATE");
  try {
    database.exec(MIGRATION);
    const vacancyColumns = database.prepare("PRAGMA table_info(vacancy_snapshots)").all();
    if (!vacancyColumns.some((column) => column.name === "title")) {
      database.exec("ALTER TABLE vacancy_snapshots ADD COLUMN title TEXT");
    }
    const terminationImportColumns = database.prepare("PRAGMA table_info(termination_reason_imports)").all();
    if (!terminationImportColumns.some((column) => column.name === "replaces_import_id")) {
      database.exec("ALTER TABLE termination_reason_imports ADD COLUMN replaces_import_id TEXT");
    }
    if (!terminationImportColumns.some((column) => column.name === "correction_reason")) {
      database.exec("ALTER TABLE termination_reason_imports ADD COLUMN correction_reason TEXT");
    }
    if (!terminationImportColumns.some((column) => column.name === "storage_key")) {
      database.exec("ALTER TABLE termination_reason_imports ADD COLUMN storage_key TEXT");
    }
    if (!terminationImportColumns.some((column) => column.name === "size_bytes")) {
      database.exec("ALTER TABLE termination_reason_imports ADD COLUMN size_bytes INTEGER");
    }
    database.exec("CREATE UNIQUE INDEX IF NOT EXISTS termination_reason_storage_key_idx ON termination_reason_imports(storage_key) WHERE storage_key IS NOT NULL");
    database.prepare("INSERT OR IGNORE INTO business_migrations (version, applied_at) VALUES (1, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO business_migrations (version, applied_at) VALUES (2, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO business_migrations (version, applied_at) VALUES (3, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO business_migrations (version, applied_at) VALUES (4, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO business_migrations (version, applied_at) VALUES (5, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO business_migrations (version, applied_at) VALUES (6, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO business_migrations (version, applied_at) VALUES (7, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO business_migrations (version, applied_at) VALUES (8, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO business_migrations (version, applied_at) VALUES (9, ?)").run(now().toISOString());
    database.prepare("INSERT OR IGNORE INTO departments (code, name) VALUES ('A', 'Подразделение A'), ('B', 'Подразделение B'), ('COMPANY', 'Компания')").run();
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    database.close();
    throw error;
  }
  return database;
}
