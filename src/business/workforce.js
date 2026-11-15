import { randomUUID } from "node:crypto";

const METRIC_LABELS = Object.freeze({
  headcount: ["Численность", "чел."],
  hires: ["Приёмы", "чел."],
  dismissals: ["Увольнения", "чел."],
  turnover: ["Текучесть", "%"],
  growth: ["Прирост с начала года", "чел."],
  vacancies: ["Вакансии", "шт."],
  staffing: ["Укомплектованность", "%"]
});

export class WorkforceError extends Error {
  constructor(code, message, statusCode = 422) {
    super(message);
    this.name = "WorkforceError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function assertPeriod(periodType, periodId) {
  if (periodType === "MONTH" && /^\d{4}-(0[1-9]|1[0-2])$/u.test(periodId)) return;
  if (periodType === "YEAR" && /^\d{4}$/u.test(periodId)) return;
  throw new WorkforceError("INVALID_PERIOD", "Период имеет неверный формат");
}

export function createWorkforceService(database, { logger, now = () => new Date() } = {}) {
  const latestMetric = database.prepare(`
    SELECT m.value, m.unit, m.metric_code, v.created_at AS published_at, v.id AS version_id
    FROM metric_values m JOIN upload_versions v ON v.id = m.version_id
    WHERE m.scope_code = ? AND m.period_type = ? AND m.period_id = ? AND m.metric_code = ?
    ORDER BY v.created_at DESC, v.version_number DESC LIMIT 1
  `);

  function assertScope(requester, scopeCode) {
    if (requester.role === "MANAGER" && scopeCode !== requester.departmentCode) {
      logger?.warning("workforce_access_denied", "Отказ в доступе к чужому подразделению", { userId: requester.userId, scopeCode });
      throw new WorkforceError("ACCESS_DENIED", "Данные другого подразделения недоступны", 403);
    }
  }

  function getDashboard(requester, { scopeCode, periodType = "MONTH", periodId, compareId = "" }) {
    assertScope(requester, scopeCode);
    assertPeriod(periodType, periodId);
    if (compareId) assertPeriod(periodType, compareId);
    const metrics = Object.entries(METRIC_LABELS).map(([code, [label, displayUnit]]) => {
      const current = latestMetric.get(scopeCode, periodType, periodId, code);
      const comparison = compareId ? latestMetric.get(scopeCode, periodType, compareId, code) : null;
      return {
        code, label, displayUnit,
        value: current?.value ?? null,
        unit: current?.unit ?? null,
        publishedAt: current?.published_at ?? null,
        versionId: current?.version_id ?? null,
        compareValue: comparison?.value ?? null,
        delta: current && comparison ? current.value - comparison.value : null
      };
    });
    const vacancies = periodType === "MONTH" ? database.prepare(`
      SELECT vacancy_id, department_code, snapshot_month, opened_on, planned_close_on, actual_close_on, status
      FROM vacancy_snapshots WHERE department_code = ? AND snapshot_month = ? ORDER BY vacancy_id
    `).all(scopeCode, periodId) : [];
    logger?.info("dashboard_read", "Данные дашборда получены", { userId: requester.userId, role: requester.role, scopeCode, periodType, periodId });
    return { scopeCode, periodType, periodId, compareId, metrics, vacancies };
  }

  function listPlans(requester) {
    const where = requester.role === "MANAGER" ? "WHERE p.department_code = ?" : "";
    const params = requester.role === "MANAGER" ? [requester.departmentCode] : [];
    return database.prepare(`SELECT p.*, (SELECT m.value FROM metric_values m JOIN upload_versions v ON v.id = m.version_id
      WHERE m.scope_code = p.department_code AND m.metric_code = 'headcount' AND m.period_type = 'MONTH' AND m.period_id = p.month
      ORDER BY v.created_at DESC, v.version_number DESC LIMIT 1) AS actual_headcount
      FROM plans p ${where} ORDER BY p.month DESC, p.department_code`).all(...params);
  }

  function listDepartments(requester) {
    if (requester.role === "MANAGER") return database.prepare("SELECT code, name FROM departments WHERE code = ? AND active = 1").all(requester.departmentCode);
    return database.prepare("SELECT code, name FROM departments WHERE active = 1 ORDER BY CASE WHEN code = 'COMPANY' THEN 0 ELSE 1 END, name").all();
  }

  function requireManagerScope(requester, departmentCode) {
    if (requester.role !== "MANAGER" || requester.departmentCode !== departmentCode) {
      logger?.warning("plan_access_denied", "Отказ в изменении плана", { userId: requester.userId, role: requester.role, departmentCode });
      throw new WorkforceError("ACCESS_DENIED", "Изменять и подтверждать план может только руководитель своего подразделения", 403);
    }
  }

  function savePlan(requester, { departmentCode, month, plannedHeadcount, expectedVersion = 0 }) {
    requireManagerScope(requester, departmentCode);
    assertPeriod("MONTH", month);
    const currentMonth = now().toISOString().slice(0, 7);
    if (month <= currentMonth) throw new WorkforceError("FUTURE_ONLY", "План можно изменить только для будущего месяца");
    if (!/^\d+$/u.test(String(plannedHeadcount)) || Number(plannedHeadcount) < 0) throw new WorkforceError("INVALID_HEADCOUNT", "Введите целое неотрицательное значение численности");
    const current = database.prepare("SELECT * FROM plans WHERE department_code = ? AND month = ?").get(departmentCode, month);
    if (current && Number(expectedVersion) !== current.version) throw new WorkforceError("VERSION_CONFLICT", "План изменился. Обновите страницу и повторите действие", 409);
    const timestamp = now().toISOString();
    const id = current?.id || randomUUID();
    const version = (current?.version || 0) + 1;
    database.exec("BEGIN IMMEDIATE");
    try {
      if (current) database.prepare("UPDATE plans SET planned_headcount = ?, state = 'PENDING_CONFIRMATION', version = ?, author_id = ?, confirmed_at = NULL, updated_at = ? WHERE id = ?")
        .run(Number(plannedHeadcount), version, requester.userId, timestamp, id);
      else database.prepare("INSERT INTO plans (id, department_code, month, planned_headcount, state, version, author_id, updated_at) VALUES (?, ?, ?, ?, 'PENDING_CONFIRMATION', ?, ?, ?)")
        .run(id, departmentCode, month, Number(plannedHeadcount), version, requester.userId, timestamp);
      database.prepare("INSERT INTO plan_history (id, plan_id, version, planned_headcount, state, author_id, recorded_at) VALUES (?, ?, ?, ?, 'PENDING_CONFIRMATION', ?, ?)")
        .run(randomUUID(), id, version, Number(plannedHeadcount), requester.userId, timestamp);
      database.exec("COMMIT");
    } catch (error) { database.exec("ROLLBACK"); logger?.error("plan_save_failed", "Не удалось сохранить план", { userId: requester.userId, errorName: error.name }); throw error; }
    logger?.info("plan_saved", "План сохранён", { userId: requester.userId, planId: id, departmentCode, month, version });
    return database.prepare("SELECT * FROM plans WHERE id = ?").get(id);
  }

  function confirmPlan(requester, { planId, expectedVersion }) {
    const plan = database.prepare("SELECT * FROM plans WHERE id = ?").get(planId);
    if (!plan) throw new WorkforceError("NOT_FOUND", "План не найден", 404);
    requireManagerScope(requester, plan.department_code);
    if (plan.version !== Number(expectedVersion)) throw new WorkforceError("VERSION_CONFLICT", "План изменился. Обновите страницу и повторите подтверждение", 409);
    const timestamp = now().toISOString();
    const version = plan.version + 1;
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = database.prepare("UPDATE plans SET state = 'CONFIRMED', version = ?, author_id = ?, confirmed_at = ?, updated_at = ? WHERE id = ? AND version = ?")
        .run(version, requester.userId, timestamp, timestamp, plan.id, plan.version);
      if (result.changes !== 1) throw new WorkforceError("VERSION_CONFLICT", "План изменился. Обновите страницу", 409);
      database.prepare("INSERT INTO plan_history (id, plan_id, version, planned_headcount, state, author_id, recorded_at) VALUES (?, ?, ?, ?, 'CONFIRMED', ?, ?)")
        .run(randomUUID(), plan.id, version, plan.planned_headcount, requester.userId, timestamp);
      database.exec("COMMIT");
    } catch (error) { database.exec("ROLLBACK"); logger?.error("plan_confirm_failed", "Не удалось подтвердить план", { userId: requester.userId, planId, errorName: error.name }); throw error; }
    logger?.info("plan_confirmed", "План подтверждён", { userId: requester.userId, planId, departmentCode: plan.department_code, month: plan.month, version });
    return database.prepare("SELECT * FROM plans WHERE id = ?").get(plan.id);
  }

  return { getDashboard, listPlans, listDepartments, savePlan, confirmPlan };
}
