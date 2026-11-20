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
  const metricTrend = database.prepare(`
    SELECT period_id, value, unit, published_at FROM (
      SELECT m.period_id, m.value, m.unit, v.created_at AS published_at,
        ROW_NUMBER() OVER (PARTITION BY m.period_id ORDER BY v.created_at DESC, v.version_number DESC) AS position
      FROM metric_values m JOIN upload_versions v ON v.id = m.version_id
      WHERE m.scope_code = ? AND m.period_type = ? AND m.metric_code = ?
    ) WHERE position = 1 ORDER BY period_id
  `);

  function assertScope(requester, scopeCode) {
    if (requester.role === "MANAGER" && scopeCode !== requester.departmentCode) {
      logger?.warning("workforce_access_denied", "Отказ в доступе к чужому подразделению", { userId: requester.userId, scopeCode });
      throw new WorkforceError("ACCESS_DENIED", "Данные другого подразделения недоступны", 403);
    }
  }

  function getDashboard(requester, { scopeCode, periodType = "MONTH", periodId, compareId = "" }) {
    try {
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
          delta: current && comparison ? current.value - comparison.value : null,
          trend: metricTrend.all(scopeCode, periodType, code).slice(-12)
        };
      });
      const vacancies = periodType === "MONTH" ? database.prepare(`
        SELECT vacancy_id, department_code, snapshot_month, opened_on, planned_close_on, actual_close_on, status FROM (
          SELECT s.*, ROW_NUMBER() OVER (PARTITION BY s.vacancy_id, s.snapshot_month ORDER BY v.created_at DESC, v.version_number DESC) AS position
          FROM vacancy_snapshots s JOIN upload_versions v ON v.id = s.version_id
          WHERE s.department_code = ? AND s.snapshot_month = ?
        ) WHERE position = 1 ORDER BY vacancy_id
      `).all(scopeCode, periodId) : [];
      const updatedAt = metrics.map((item) => item.publishedAt).filter(Boolean).sort().at(-1) || null;
      logger?.info("dashboard_read", "Данные дашборда получены", { userId: requester.userId, role: requester.role, scopeCode, periodType, periodId });
      return { scopeCode, periodType, periodId, compareId, metrics, vacancies, updatedAt };
    } catch (error) {
      if (!(error instanceof WorkforceError)) logger?.error("dashboard_read_failed", "Не удалось получить данные дашборда", { userId: requester.userId, errorName: error.name });
      throw error;
    }
  }

  function listPlans(requester) {
    try {
      const where = requester.role === "MANAGER" ? "WHERE p.department_code = ?" : "";
      const params = requester.role === "MANAGER" ? [requester.departmentCode] : [];
      const metricValue = (code) => `(SELECT m.value FROM metric_values m JOIN upload_versions v ON v.id = m.version_id
        WHERE m.scope_code = p.department_code AND m.metric_code = '${code}' AND m.period_type = 'MONTH' AND m.period_id = p.month
        ORDER BY v.created_at DESC, v.version_number DESC LIMIT 1)`;
      const plans = database.prepare(`SELECT p.*, ${metricValue("headcount")} AS actual_headcount,
        ${metricValue("vacancies")} AS vacancies, ${metricValue("staffing")} AS staffing,
        ${metricValue("dismissals")} AS dismissals
        FROM plans p ${where} ORDER BY p.month DESC, p.department_code`).all(...params);
      logger?.info("planning_read", "Данные планирования получены", { userId: requester.userId, role: requester.role, count: plans.length });
      return plans;
    } catch (error) {
      logger?.error("planning_read_failed", "Не удалось получить данные планирования", { userId: requester.userId, errorName: error.name });
      throw error;
    }
  }

  function listDepartments(requester) {
    if (requester.role === "MANAGER") return database.prepare("SELECT code, name FROM departments WHERE code = ? AND active = 1").all(requester.departmentCode);
    return database.prepare("SELECT code, name FROM departments WHERE active = 1 ORDER BY CASE WHEN code = 'COMPANY' THEN 0 ELSE 1 END, name").all();
  }

  function getDirectorOverview(requester, { periodType = "MONTH", periodId, compareId = "" }) {
    if (requester.role !== "DIRECTOR") {
      logger?.warning("director_overview_denied", "Отказ в доступе к сводке ИД", { userId: requester.userId, role: requester.role });
      throw new WorkforceError("ACCESS_DENIED", "Сводка компании по подразделениям доступна только ИД", 403);
    }
    try {
      const company = getDashboard(requester, { scopeCode: "COMPANY", periodType, periodId, compareId });
      const departments = database.prepare("SELECT code, name FROM departments WHERE active = 1 AND code <> 'COMPANY' ORDER BY name").all()
        .map((department) => ({ ...department, dashboard: getDashboard(requester, { scopeCode: department.code, periodType, periodId, compareId }) }));
      const hasCompanySummary = company.metrics.some((metric) => metric.value !== null);
      if (!hasCompanySummary) logger?.warning("director_company_summary_missing", "Готовая сводка компании отсутствует", { userId: requester.userId, periodType, periodId });
      logger?.info("director_summary_read", "Сводка компании и подразделений получена", { userId: requester.userId, periodType, periodId, departmentCount: departments.length, hasCompanySummary });
      return { company, departments, hasCompanySummary };
    } catch (error) {
      if (!(error instanceof WorkforceError)) logger?.error("director_summary_failed", "Не удалось получить сводку ИД", { userId: requester.userId, errorName: error.name });
      throw error;
    }
  }

  function getLatestPeriod(requester, { scopeCode, periodType = "MONTH" }) {
    assertScope(requester, scopeCode);
    if (!new Set(["MONTH", "YEAR"]).has(periodType)) throw new WorkforceError("INVALID_PERIOD", "Тип периода не поддерживается");
    return database.prepare(`SELECT m.period_id FROM metric_values m JOIN upload_versions v ON v.id = m.version_id
      WHERE m.scope_code = ? AND m.period_type = ? ORDER BY m.period_id DESC, v.created_at DESC LIMIT 1`).get(scopeCode, periodType)?.period_id || (periodType === "MONTH" ? now().toISOString().slice(0, 7) : now().toISOString().slice(0, 4));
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

  return { getDashboard, getDirectorOverview, getLatestPeriod, listPlans, listDepartments, savePlan, confirmPlan };
}
