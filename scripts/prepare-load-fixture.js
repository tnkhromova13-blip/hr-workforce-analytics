import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { openAuthDatabase } from "../src/auth/database.js";
import { hashPassword } from "../src/auth/passwords.js";
import { openBusinessDatabase } from "../src/business/database.js";

const targetRoot = resolve(process.argv[2] || "load-fixture");
if (existsSync(targetRoot)) {
  console.error("Папка нагрузочного набора уже существует; укажите новую пустую папку");
  process.exitCode = 2;
} else {
  await mkdir(join(targetRoot, "storage", "originals"), { recursive: true });
  const now = new Date("2026-11-20T00:00:00Z").toISOString();
  const auth = openAuthDatabase(join(targetRoot, "auth.sqlite"), { seedTestUsers: false });
  const business = openBusinessDatabase(join(targetRoot, "business.sqlite"));
  const accounts = [];
  try {
    const sharedPassword = "LoadTest2026";
    const password = hashPassword(sharedPassword);
    const insertUser = auth.prepare(`INSERT INTO users (id, login, login_normalized, first_name, last_name, email, role, department_code, status, password_hash, password_salt, password_changed_at, must_change_password, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?, 0, ?, ?)`);
    auth.exec("BEGIN IMMEDIATE");
    try {
      for (let index = 0; index < 1000; index += 1) {
        const login = `load.user.${String(index + 1).padStart(4, "0")}`;
        const departmentCode = `D${String((index % 100) + 1).padStart(3, "0")}`;
        const role = index === 0 ? "HR" : index === 1 ? "DIRECTOR" : "MANAGER";
        insertUser.run(`load-user-${index + 1}`, login, login, "Тест", `Пользователь ${index + 1}`, `${login}@example.local`, role, role === "MANAGER" ? departmentCode : null, password.hash, password.salt, now, now, now);
        accounts.push({ login, password: sharedPassword, startPath: role === "MANAGER" ? `/dashboard?department=${departmentCode}` : role === "DIRECTOR" ? "/dashboard" : "/users" });
      }
      auth.exec("COMMIT");
    } catch (error) {
      auth.exec("ROLLBACK");
      throw error;
    }

    const insertDepartment = business.prepare("INSERT OR REPLACE INTO departments (code, name, active) VALUES (?, ?, 1)");
    const insertMetric = business.prepare("INSERT INTO metric_values (id, version_id, scope_code, metric_code, period_type, period_id, value, unit, created_at) VALUES (?, 'load-version', ?, ?, 'MONTH', ?, ?, ?, ?)");
    const insertVacancy = business.prepare("INSERT INTO vacancy_snapshots (id, version_id, vacancy_id, department_code, snapshot_month, opened_on, planned_close_on, actual_close_on, status, created_at) VALUES (?, 'load-version', ?, ?, ?, '2026-01-01', '2026-02-01', NULL, 'open', ?)");
    const insertPlan = business.prepare("INSERT INTO plans (id, department_code, month, planned_headcount, state, version, author_id, updated_at) VALUES (?, ?, '2026-12', 50, 'PENDING_CONFIRMATION', 1, 'load-user-1', ?)");
    business.exec("BEGIN IMMEDIATE");
    try {
      business.prepare("INSERT INTO uploads (id, source_type, status, periods_json, is_synthetic, unverified_fields_json, created_by, created_at) VALUES ('load-upload', 'movement', 'ACCEPTED', '[]', 1, '[]', 'load-user-1', ?)").run(now);
      business.prepare("INSERT INTO upload_versions (id, upload_id, version_number, correction_reason, created_by, created_at) VALUES ('load-version', 'load-upload', 1, NULL, 'load-user-1', ?)").run(now);
      const metrics = [["headcount", "people"], ["hires", "people"], ["dismissals", "people"], ["turnover", "percent"], ["growth", "people"], ["vacancies", "count"], ["staffing", "percent"]];
      const periods = [];
      for (let offset = 35; offset >= 0; offset -= 1) {
        const date = new Date(Date.UTC(2026, 8 - offset, 1));
        periods.push(date.toISOString().slice(0, 7));
      }
      for (let departmentIndex = 1; departmentIndex <= 100; departmentIndex += 1) {
        const code = `D${String(departmentIndex).padStart(3, "0")}`;
        insertDepartment.run(code, `Подразделение ${departmentIndex}`);
        insertPlan.run(`load-plan-${code}`, code, now);
        for (const [periodIndex, period] of periods.entries()) {
          for (const [metricIndex, [metric, unit]] of metrics.entries()) insertMetric.run(randomUUID(), code, metric, period, 40 + (departmentIndex % 20) + periodIndex + metricIndex / 10, unit, now);
        }
      }
      for (let index = 0; index < 100000; index += 1) {
        const code = `D${String((index % 100) + 1).padStart(3, "0")}`;
        const period = periods[index % periods.length];
        insertVacancy.run(randomUUID(), `LOAD-VAC-${String(index + 1).padStart(6, "0")}`, code, period, now);
      }
      business.exec("COMMIT");
    } catch (error) {
      business.exec("ROLLBACK");
      throw error;
    }
    await writeFile(join(targetRoot, "accounts.json"), `${JSON.stringify(accounts)}\n`, { flag: "wx" });
    console.log(JSON.stringify({ users: 1000, departments: 100, months: 36, vacancyRows: 100000, targetRoot }));
  } finally {
    business.close();
    auth.close();
  }
}
