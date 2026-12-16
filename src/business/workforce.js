import { randomUUID } from "node:crypto";

const METRIC_LABELS = Object.freeze({
  headcount: ["Численность", "чел."],
  hires: ["Приёмы", "чел."],
  dismissals: ["Увольнения", "чел."],
  turnover: ["Текучесть", "%"],
  turnover_plan: ["План текучести", "%"],
  growth: ["Прирост с начала года", "чел."],
  vacancies: ["Вакансии", "шт."],
  staffing: ["Укомплектованность", "%"],
  staffing_plan: ["План укомплектованности", "%"],
  headcount_plan: ["Плановая численность", "чел."],
  probation: ["Количество сотрудников на ИС", "чел."]
});
const TENURE_GROUP_ORDER = ["до 3 мес", "3 - 6 мес", "6 мес - 1 год", "1 - 3 года", "свыше 3 лет"];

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
  const latestMetricsForPeriod = database.prepare(`
    SELECT metric_code, value, unit, published_at, version_id FROM (
      SELECT m.metric_code, m.value, m.unit, v.created_at AS published_at, v.id AS version_id,
        ROW_NUMBER() OVER (PARTITION BY m.metric_code ORDER BY v.created_at DESC, v.version_number DESC) AS position
      FROM metric_values m JOIN upload_versions v ON v.id = m.version_id JOIN uploads u ON u.id = v.upload_id
      WHERE m.scope_code = ? AND m.period_type = ? AND m.period_id = ?
        AND (u.is_synthetic = 0 OR NOT EXISTS (SELECT 1 FROM uploads real_upload WHERE real_upload.is_synthetic = 0))
    ) WHERE position = 1
  `);
  const metricTrends = database.prepare(`
    SELECT metric_code, period_id, value, unit, published_at FROM (
      SELECT m.metric_code, m.period_id, m.value, m.unit, v.created_at AS published_at,
        ROW_NUMBER() OVER (PARTITION BY m.metric_code, m.period_id ORDER BY v.created_at DESC, v.version_number DESC) AS position
      FROM metric_values m JOIN upload_versions v ON v.id = m.version_id JOIN uploads u ON u.id = v.upload_id
      WHERE m.scope_code = ? AND m.period_type = ?
        AND (u.is_synthetic = 0 OR NOT EXISTS (SELECT 1 FROM uploads real_upload WHERE real_upload.is_synthetic = 0))
    ) WHERE position = 1 ORDER BY metric_code, period_id
  `);
  const availableYearsForScope = database.prepare(`
    SELECT DISTINCT substr(m.period_id, 1, 4) AS year
    FROM metric_values m
    JOIN upload_versions v ON v.id = m.version_id
    JOIN uploads u ON u.id = v.upload_id
    WHERE m.scope_code = ? AND m.period_type = 'MONTH'
      AND (u.is_synthetic = 0 OR NOT EXISTS (SELECT 1 FROM uploads real_upload WHERE real_upload.is_synthetic = 0))
    ORDER BY year DESC
  `);
  const availablePeriodsForScope = database.prepare(`
    SELECT DISTINCT m.period_id
    FROM metric_values m
    JOIN upload_versions v ON v.id = m.version_id
    JOIN uploads u ON u.id = v.upload_id
    WHERE m.scope_code = ? AND m.period_type = ?
      AND (u.is_synthetic = 0 OR NOT EXISTS (SELECT 1 FROM uploads real_upload WHERE real_upload.is_synthetic = 0))
    ORDER BY m.period_id DESC
  `);
  const latestVacancyMetric = database.prepare(`
    SELECT m.period_id, m.value, v.created_at AS published_at FROM metric_values m
    JOIN upload_versions v ON v.id = m.version_id JOIN uploads u ON u.id = v.upload_id
    WHERE m.scope_code = ? AND m.metric_code = 'vacancies' AND m.period_type = 'MONTH'
      AND (u.is_synthetic = 0 OR NOT EXISTS (SELECT 1 FROM uploads real_upload WHERE real_upload.is_synthetic = 0))
    ORDER BY m.period_id DESC, v.created_at DESC, v.version_number DESC LIMIT 1
  `);
  const vacancyRowsForMonth = database.prepare(`
    SELECT s.vacancy_id, s.title, s.department_code, d.name AS department_name, s.snapshot_month,
      s.opened_on, s.planned_close_on, s.actual_close_on, s.status
    FROM vacancy_snapshots s LEFT JOIN departments d ON d.code = s.department_code
    WHERE (? = 'COMPANY' OR s.department_code = ?) AND s.snapshot_month = ? AND s.version_id = (
      SELECT s.version_id FROM vacancy_snapshots s JOIN upload_versions v ON v.id = s.version_id JOIN uploads u ON u.id = v.upload_id
      WHERE s.snapshot_month = ? AND (u.is_synthetic = 0 OR NOT EXISTS (SELECT 1 FROM uploads real_upload WHERE real_upload.is_synthetic = 0))
      ORDER BY v.created_at DESC, v.version_number DESC LIMIT 1
    ) ORDER BY COALESCE(d.name, s.department_code), s.title, s.vacancy_id
  `);
  const terminationReasonRows = database.prepare(`
    SELECT reason, tenure_group, COUNT(*) AS count
    FROM termination_reasons
    WHERE import_id = (SELECT id FROM termination_reason_imports WHERE reporting_year = ? ORDER BY created_at DESC, id DESC LIMIT 1)
      AND period_id >= ? AND period_id <= ? AND (? = 'COMPANY' OR department_code = ?)
    GROUP BY reason, tenure_group
    ORDER BY reason, tenure_group
  `);
  const dashboardCache = new Map();

  function terminationReasonSummary(scopeCode, periodId) {
    const year = periodId.slice(0, 4);
    const rows = terminationReasonRows.all(year, `${year}-01`, periodId, scopeCode, scopeCode);
    const tenureNames = [...TENURE_GROUP_ORDER, ...new Set(rows.map((item) => item.tenure_group).filter((item) => !TENURE_GROUP_ORDER.includes(item)))];
    const tenureTotals = new Map(tenureNames.map((name) => [name, 0]));
    const reasons = new Map();
    for (const row of rows) {
      const count = Number(row.count);
      tenureTotals.set(row.tenure_group, (tenureTotals.get(row.tenure_group) || 0) + count);
      if (!reasons.has(row.reason)) reasons.set(row.reason, new Map());
      reasons.get(row.reason).set(row.tenure_group, count);
    }
    const reasonRows = [...reasons.entries()].map(([reason, counts]) => ({
      reason,
      total: [...counts.values()].reduce((sum, count) => sum + count, 0),
      groups: tenureNames.map((name) => ({ name, count: counts.get(name) || 0 }))
    })).sort((left, right) => right.total - left.total || left.reason.localeCompare(right.reason, "ru"));
    return {
      total: reasonRows.reduce((sum, item) => sum + item.total, 0),
      tenureGroups: tenureNames.map((name) => ({ name, count: tenureTotals.get(name) || 0 })),
      reasons: reasonRows
    };
  }

  function restrictedDepartmentCodes(requester) {
    const codes = Array.isArray(requester.departmentCodes) && requester.departmentCodes.length
      ? requester.departmentCodes
      : (requester.departmentCode ? [requester.departmentCode] : ["COMPANY"]);
    return codes.includes("COMPANY") ? null : [...new Set(codes)];
  }

  function assertScope(requester, scopeCode) {
    const restrictedCodes = restrictedDepartmentCodes(requester);
    if (restrictedCodes && !restrictedCodes.includes(scopeCode)) {
      logger?.warning("workforce_access_denied", "Отказ в доступе к чужому подразделению", { userId: requester.userId, scopeCode });
      throw new WorkforceError("ACCESS_DENIED", "Данные другого подразделения недоступны", 403);
    }
  }

  function getDashboard(requester, { scopeCode, periodType = "MONTH", periodId, compareId = "" }) {
    try {
      assertScope(requester, scopeCode);
      assertPeriod(periodType, periodId);
      if (compareId) assertPeriod(periodType, compareId);
      const revision = database.prepare("SELECT COUNT(*) AS count, MAX(created_at) AS latest FROM upload_versions").get();
      const terminationRevision = database.prepare("SELECT COUNT(*) AS count, MAX(created_at) AS latest FROM termination_reason_imports").get();
      const cacheKey = `${scopeCode}|${periodType}|${periodId}|${compareId}|${revision.count}|${revision.latest}|${terminationRevision.count}|${terminationRevision.latest}`;
      const cached = dashboardCache.get(cacheKey);
      if (cached && cached.expiresAt > now().getTime()) {
        logger?.info("dashboard_read", "Данные дашборда получены", { userId: requester.userId, role: requester.role, scopeCode, periodType, periodId, cached: true });
        return cached.value;
      }
      const currentValues = new Map(latestMetricsForPeriod.all(scopeCode, periodType, periodId).map((item) => [item.metric_code, item]));
      const comparisonValues = compareId ? new Map(latestMetricsForPeriod.all(scopeCode, periodType, compareId).map((item) => [item.metric_code, item])) : new Map();
      const trendsByMetric = new Map();
      for (const item of metricTrends.all(scopeCode, periodType)) {
        if (!trendsByMetric.has(item.metric_code)) trendsByMetric.set(item.metric_code, []);
        trendsByMetric.get(item.metric_code).push({ period_id: item.period_id, value: item.value, unit: item.unit, published_at: item.published_at });
      }
      const metrics = Object.entries(METRIC_LABELS).map(([code, [label, displayUnit]]) => {
        const current = currentValues.get(code);
        const comparison = comparisonValues.get(code);
        const completeTrend = trendsByMetric.get(code) || [];
        const visibleTrend = periodType === "MONTH"
          ? completeTrend.filter((item) => item.period_id.startsWith(periodId.slice(0, 4)))
          : completeTrend.slice(-12);
        return {
          code, label, displayUnit,
          value: current?.value ?? null,
          unit: current?.unit ?? null,
          publishedAt: current?.published_at ?? null,
          versionId: current?.version_id ?? null,
          compareValue: comparison?.value ?? null,
          delta: current && comparison ? current.value - comparison.value : null,
          trend: visibleTrend
        };
      });
      const vacancies = periodType === "MONTH" && (currentValues.get("vacancies")?.value || 0) > 0
        ? vacancyRowsForMonth.all(scopeCode, scopeCode, periodId, periodId) : [];
      const latestVacancy = latestVacancyMetric.get(scopeCode);
      const vacancySnapshot = latestVacancy ? {
        periodId: latestVacancy.period_id,
        count: latestVacancy.value,
        publishedAt: latestVacancy.published_at,
        vacancies: latestVacancy.value > 0 ? vacancyRowsForMonth.all(scopeCode, scopeCode, latestVacancy.period_id, latestVacancy.period_id) : []
      } : null;
      const yearToDateMetrics = periodType === "MONTH"
        ? ["hires", "dismissals", "turnover"].flatMap((code) => {
          const metric = metrics.find((item) => item.code === code);
          const values = (metric?.trend || []).filter((item) => item.period_id.startsWith(periodId.slice(0, 4)) && item.period_id <= periodId);
          if (!values.length) return [];
          return [{
            code, periodId: periodId.slice(0, 4), value: values.reduce((sum, item) => sum + Number(item.value), 0),
            unit: metric.unit, publishedAt: values.map((item) => item.published_at).filter(Boolean).sort().at(-1) || null
          }];
        })
        : [];
      const turnoverPlanMetric = metrics.find((item) => item.code === "turnover_plan");
      const turnoverPlanValues = periodType === "MONTH"
        ? (turnoverPlanMetric?.trend || []).filter((item) => item.period_id.startsWith(periodId.slice(0, 4)) && item.period_id <= periodId)
        : [];
      const turnoverPlanYtd = periodType === "MONTH"
        ? (turnoverPlanValues.length ? turnoverPlanValues.reduce((sum, item) => sum + Number(item.value), 0) : null)
        : null;
      const terminationReasons = periodType === "MONTH" ? terminationReasonSummary(scopeCode, periodId) : { total: 0, tenureGroups: [], reasons: [] };
      const availableYears = availableYearsForScope.all(scopeCode).map((item) => item.year);
      const availablePeriods = availablePeriodsForScope.all(scopeCode, periodType).map((item) => item.period_id);
      const updatedAt = metrics.map((item) => item.publishedAt).filter(Boolean).sort().at(-1) || null;
      logger?.info("dashboard_read", "Данные дашборда получены", { userId: requester.userId, role: requester.role, scopeCode, periodType, periodId });
      const result = { scopeCode, periodType, periodId, compareId, availableYears, availablePeriods, metrics, vacancies, vacancySnapshot, yearToDateMetrics, turnoverPlanYtd, terminationReasons, updatedAt };
      dashboardCache.set(cacheKey, { value: result, expiresAt: now().getTime() + 5 * 60 * 1000 });
      if (dashboardCache.size > 1000) dashboardCache.clear();
      return result;
    } catch (error) {
      if (!(error instanceof WorkforceError)) logger?.error("dashboard_read_failed", "Не удалось получить данные дашборда", { userId: requester.userId, errorName: error.name });
      throw error;
    }
  }

  function listPlans(requester) {
    try {
      const restrictedCodes = restrictedDepartmentCodes(requester);
      const where = restrictedCodes ? `WHERE p.department_code IN (${restrictedCodes.map(() => "?").join(", ")})` : "";
      const params = restrictedCodes || [];
      const metricValue = (code) => `(SELECT m.value FROM metric_values m JOIN upload_versions v ON v.id = m.version_id JOIN uploads u ON u.id = v.upload_id
        WHERE m.scope_code = p.department_code AND m.metric_code = '${code}' AND m.period_type = 'MONTH' AND m.period_id = p.month
          AND (u.is_synthetic = 0 OR NOT EXISTS (SELECT 1 FROM uploads real_upload WHERE real_upload.is_synthetic = 0))
        ORDER BY v.created_at DESC, v.version_number DESC LIMIT 1)`;
      const plans = database.prepare(`SELECT p.*, d.name AS department_name, ${metricValue("headcount")} AS actual_headcount,
        ${metricValue("vacancies")} AS vacancies, ${metricValue("staffing")} AS staffing,
        ${metricValue("dismissals")} AS dismissals
        FROM plans p LEFT JOIN departments d ON d.code = p.department_code ${where} ORDER BY p.month DESC, p.department_code`).all(...params);
      logger?.info("planning_read", "Данные планирования получены", { userId: requester.userId, role: requester.role, count: plans.length });
      return plans;
    } catch (error) {
      logger?.error("planning_read_failed", "Не удалось получить данные планирования", { userId: requester.userId, errorName: error.name });
      throw error;
    }
  }

  function listDepartments(requester) {
    const restrictedCodes = restrictedDepartmentCodes(requester);
    if (restrictedCodes) return database.prepare(`SELECT code, name FROM departments WHERE code IN (${restrictedCodes.map(() => "?").join(", ")}) AND active = 1 ORDER BY name`).all(...restrictedCodes);
    return database.prepare(`SELECT code, name FROM departments d WHERE active = 1 AND (
      code = 'COMPANY' OR NOT EXISTS (SELECT 1 FROM uploads WHERE is_synthetic = 0) OR EXISTS (
        SELECT 1 FROM metric_values m JOIN upload_versions v ON v.id = m.version_id JOIN uploads u ON u.id = v.upload_id
        WHERE m.scope_code = d.code AND u.is_synthetic = 0
      )) ORDER BY CASE WHEN code = 'COMPANY' THEN 0 ELSE 1 END, name`).all();
  }

  function getDirectorOverview(requester, { periodType = "MONTH", periodId, compareId = "" }) {
    if (requester.role !== "DIRECTOR") {
      logger?.warning("director_overview_denied", "Отказ в доступе к сводке ИД", { userId: requester.userId, role: requester.role });
      throw new WorkforceError("ACCESS_DENIED", "Сводка компании по подразделениям доступна только ИД", 403);
    }
    try {
      const company = getDashboard(requester, { scopeCode: "COMPANY", periodType, periodId, compareId });
      const departments = listDepartments(requester).filter((department) => department.code !== "COMPANY")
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
    return database.prepare(`SELECT m.period_id FROM metric_values m JOIN upload_versions v ON v.id = m.version_id JOIN uploads u ON u.id = v.upload_id
      WHERE m.scope_code = ? AND m.period_type = ?
        AND (u.is_synthetic = 0 OR NOT EXISTS (SELECT 1 FROM uploads real_upload WHERE real_upload.is_synthetic = 0))
      ORDER BY m.period_id DESC, v.created_at DESC LIMIT 1`).get(scopeCode, periodType)?.period_id || (periodType === "MONTH" ? now().toISOString().slice(0, 7) : now().toISOString().slice(0, 4));
  }

  function requireManagerScope(requester, departmentCode) {
    const restrictedCodes = restrictedDepartmentCodes(requester);
    if (requester.role !== "MANAGER" || (restrictedCodes && !restrictedCodes.includes(departmentCode))) {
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
