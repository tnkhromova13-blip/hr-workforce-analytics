import { DatabaseSync } from "node:sqlite";
import { loadConfig } from "../src/config.js";

const config = loadConfig();
const database = new DatabaseSync(config.businessDatabasePath, { readOnly: true });
const queries = {
  dashboard: ["SELECT value FROM metric_values WHERE scope_code = ? AND period_type = ? AND period_id = ? AND metric_code = ?", ["A", "MONTH", "2026-09", "headcount"]],
  vacancies: ["SELECT vacancy_id FROM vacancy_snapshots WHERE department_code = ? AND snapshot_month = ?", ["A", "2026-09"]],
  uploadHistory: ["SELECT id FROM upload_versions ORDER BY created_at DESC LIMIT 20", []]
};

try {
  const plans = Object.fromEntries(Object.entries(queries).map(([name, [sql, params]]) => [name, database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params)]));
  console.log(JSON.stringify(plans, null, 2));
} finally {
  database.close();
}
