import { XlsxError } from "./xlsx.js";

export const DASHBOARD_SCOPES = Object.freeze([
  { code: "REGIONAL_WAREHOUSES", name: "Региональные склады" },
  { code: "CENTRAL_WAREHOUSE", name: "ЦС" },
  { code: "SALES", name: "Продажи" },
  { code: "OFFICE", name: "Офис" }
]);

const MONTH_NAMES = ["янв", "фев", "март", "апрел", "май", "июн", "июл", "август", "сентябр", "октябр", "ноябр", "декабр"];
const text = (value) => String(value ?? "").trim();
const normalized = (value) => text(value).replace(/ё/gu, "е").replace(/\s+/gu, " ").toLocaleLowerCase("ru-RU");
const cell = (sheet, row, column) => sheet.rows[row - 1]?.[column - 1] ?? "";
const blank = (value) => value === "" || value === null || value === undefined;
const metric = (scopeCode, metricCode, periodType, periodId, value, unit) => ({ scopeCode, metricCode, periodType, periodId, value, unit });

function number(value, label, { integer = false, min = null, max = null } = {}) {
  if (blank(value) || !Number.isFinite(Number(value))) throw new XlsxError("INVALID_CELL", `${label}: ожидается число`);
  const result = Number(value);
  if (integer && !Number.isInteger(result)) throw new XlsxError("INVALID_CELL", `${label}: ожидается целое число`);
  if (min !== null && result < min) throw new XlsxError("INVALID_CELL", `${label}: значение меньше ${min}`);
  if (max !== null && result > max) throw new XlsxError("INVALID_CELL", `${label}: значение больше ${max}`);
  return result;
}

function percent(value, label) {
  return Number((number(value, label, { min: 0, max: 1 }) * 100).toFixed(6));
}

function isoDate(value, label) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) throw new XlsxError("INVALID_DATE", `${label}: дата не распознана`);
    return new Date(Date.UTC(1899, 11, 30) + Math.round(value) * 86_400_000).toISOString().slice(0, 10);
  }
  const source = text(value);
  const iso = source.match(/^(\d{4})-(\d{2})-(\d{2})$/u);
  const russian = source.match(/^(\d{2})\.(\d{2})\.(\d{4})$/u);
  const parts = iso ? [Number(iso[1]), Number(iso[2]), Number(iso[3])] : russian ? [Number(russian[3]), Number(russian[2]), Number(russian[1])] : null;
  if (!parts) throw new XlsxError("INVALID_DATE", `${label}: используйте дату Excel, ДД.ММ.ГГГГ или ГГГГ-ММ-ДД`);
  const [year, month, day] = parts;
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    throw new XlsxError("INVALID_DATE", `${label}: такой календарной даты не существует`);
  }
  return date.toISOString().slice(0, 10);
}

function addBusinessDays(iso, days) {
  const date = new Date(`${iso}T00:00:00Z`);
  for (let remaining = days; remaining > 0;) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (![0, 6].includes(date.getUTCDay())) remaining -= 1;
  }
  return date.toISOString().slice(0, 10);
}

function scopeCode(value) {
  const source = normalized(value);
  if (new Set(["вся компания", "компания", "итого по компании"]).has(source)) return "COMPANY";
  return DASHBOARD_SCOPES.find((scope) => normalized(scope.name) === source)?.code || "";
}

function findSheet(workbook, name) {
  return workbook.sheets.find((sheet) => normalized(sheet.name) === name);
}

function rowByLabel(sheet, label, { start = 1, end = sheet.rows.length, startsWith = false } = {}) {
  const expected = normalized(label);
  for (let row = start; row <= end; row += 1) {
    const actual = normalized(cell(sheet, row, 1));
    if (startsWith ? actual.startsWith(expected) : actual === expected) return row;
  }
  return 0;
}

function requiredRow(sheet, label, options = {}) {
  const row = rowByLabel(sheet, label, options);
  if (!row) throw new XlsxError("INVALID_LAYOUT", `На листе «${sheet.name}» не найдена строка «${label}»`);
  return row;
}

function scopeRows(sheet, start, end) {
  const result = new Map();
  for (let row = start; row <= end; row += 1) {
    const code = scopeCode(cell(sheet, row, 1));
    if (code && !result.has(code)) result.set(code, row);
  }
  return result;
}

function movementSheets(workbook) {
  return workbook.sheets
    .map((sheet) => ({ sheet, match: text(sheet.name).match(/^(\d{4})(?:\s+год)?$/iu) }))
    .filter((item) => item.match && text(cell(item.sheet, 1, 1)) !== "")
    .map((item) => ({ sheet: item.sheet, year: Number(item.match[1]) }))
    .sort((left, right) => left.year - right.year);
}

export function isDashboardWorkbook(workbook) {
  return movementSheets(workbook).some(({ sheet }) => text(cell(sheet, 1, 1)) === "Движение сотрудников по всем ЮЛ") && Boolean(findSheet(workbook, "вакансии"));
}

function validateMonthHeaders(sheet, row, firstColumn, label) {
  for (let month = 1; month <= 12; month += 1) {
    if (!normalized(cell(sheet, row, firstColumn + month - 1)).startsWith(MONTH_NAMES[month - 1])) {
      throw new XlsxError("INVALID_LAYOUT", `На листе «${sheet.name}», блок «${label}»: не найден месяц ${month}`);
    }
  }
}

function addMonthlyMetric(metrics, scope, code, period, value, label, options = {}, unit = "people") {
  if (blank(value)) return;
  const result = new Set(["turnover", "turnover_plan", "staffing", "staffing_plan"]).has(code)
    ? percent(value, label)
    : number(value, label, options);
  metrics.push(metric(scope, code, "MONTH", period, result, unit));
}

function requiredValue(value, label) {
  if (blank(value)) throw new XlsxError("INCOMPLETE_SCOPE_MONTH", `${label}: значение обязательно для заполненного месяца`);
  return value;
}

function extractMovement(sheet, year) {
  if (text(cell(sheet, 1, 1)) !== "Движение сотрудников по всем ЮЛ") throw new XlsxError("INVALID_LAYOUT", `На листе «${sheet.name}» изменён заголовок A1`);
  const hiresRow = requiredRow(sheet, "ПРИЕМ");
  const dismissalsRow = requiredRow(sheet, "УВОЛЬНЕНИЕ", { start: hiresRow + 1 });
  validateMonthHeaders(sheet, 3, 2, "движение");
  const turnoverCompanyRow = requiredRow(sheet, `% текучести ${year}_факт`, { start: dismissalsRow + 1, startsWith: true });
  const turnoverCompanyPlanRow = requiredRow(sheet, `% текучести ${year}_план`, { start: turnoverCompanyRow + 1, startsWith: true });
  const headcountHeader = requiredRow(sheet, "Численность на конец месяца", { start: turnoverCompanyPlanRow + 1 });
  validateMonthHeaders(sheet, headcountHeader, 3, "численность");
  const turnoverHeader = requiredRow(sheet, "Текучесть", { start: headcountHeader + 1 });
  validateMonthHeaders(sheet, turnoverHeader, 2, "текучесть подразделений");
  const staffingHeader = requiredRow(sheet, "Укомплектованность", { start: turnoverHeader + 1 });
  validateMonthHeaders(sheet, staffingHeader, 3, "укомплектованность");
  const probationHeader = requiredRow(sheet, "Сотрудников на ИС", { start: staffingHeader + 1 });
  validateMonthHeaders(sheet, probationHeader, 2, "сотрудники на ИС");

  const hireScopes = scopeRows(sheet, hiresRow + 1, dismissalsRow - 1);
  const dismissalScopes = scopeRows(sheet, dismissalsRow + 1, turnoverCompanyRow - 1);
  const headcountScopes = scopeRows(sheet, headcountHeader + 1, turnoverHeader - 1);
  const turnoverScopes = scopeRows(sheet, turnoverHeader + 1, staffingHeader - 1);
  const staffingScopes = scopeRows(sheet, staffingHeader + 1, probationHeader - 1);
  const probationScopes = scopeRows(sheet, probationHeader + 1, sheet.rows.length);
  const allScopes = ["COMPANY", ...DASHBOARD_SCOPES.map((item) => item.code)];
  for (const [label, rows, expected] of [
    ["приёмы", hireScopes, DASHBOARD_SCOPES.map((item) => item.code)],
    ["увольнения", dismissalScopes, DASHBOARD_SCOPES.map((item) => item.code)],
    ["численность", headcountScopes, allScopes],
    ["текучесть", turnoverScopes, DASHBOARD_SCOPES.map((item) => item.code)],
    ["укомплектованность", staffingScopes, allScopes],
    ["сотрудники на ИС", probationScopes, allScopes]
  ]) {
    const missing = expected.filter((code) => !rows.has(code));
    if (missing.length) throw new XlsxError("MISSING_SCOPE_ROWS", `На листе «${sheet.name}», блок «${label}»: отсутствуют строки ${missing.join(", ")}`);
  }

  const metrics = [];
  const months = [];
  for (let month = 1; month <= 12; month += 1) {
    const period = `${year}-${String(month).padStart(2, "0")}`;
    const companyHeadcount = cell(sheet, headcountScopes.get("COMPANY"), month + 2);
    const companyTurnover = cell(sheet, turnoverCompanyRow, month + 1);
    const companyHires = cell(sheet, hiresRow, month + 1);
    const companyDismissals = cell(sheet, dismissalsRow, month + 1);
    const hasPeriod = !blank(companyHeadcount) || !blank(companyTurnover);
    if (!hasPeriod) continue;
    if ([companyHeadcount, companyTurnover, companyHires, companyDismissals].some(blank)) {
      throw new XlsxError("INCOMPLETE_MONTH", `${period}: заполните численность, приёмы, увольнения и текучесть либо очистите незавершённый месяц`);
    }
    months.push(period);
    addMonthlyMetric(metrics, "COMPANY", "hires", period, companyHires, `${period}: приёмы`, { integer: true, min: 0 });
    addMonthlyMetric(metrics, "COMPANY", "dismissals", period, companyDismissals, `${period}: увольнения`, { integer: true, min: 0 });
    addMonthlyMetric(metrics, "COMPANY", "turnover", period, companyTurnover, `${period}: текучесть`, {}, "percent");
    addMonthlyMetric(metrics, "COMPANY", "turnover_plan", period, requiredValue(cell(sheet, turnoverCompanyPlanRow, month + 1), `${period}: план текучести`), `${period}: план текучести`, {}, "percent");
    for (const scope of DASHBOARD_SCOPES) {
      const code = scope.code;
      addMonthlyMetric(metrics, code, "hires", period, requiredValue(cell(sheet, hireScopes.get(code), month + 1), `${scope.name}, ${period}: приёмы`), `${scope.name}, ${period}: приёмы`, { integer: true, min: 0 });
      addMonthlyMetric(metrics, code, "dismissals", period, requiredValue(cell(sheet, dismissalScopes.get(code), month + 1), `${scope.name}, ${period}: увольнения`), `${scope.name}, ${period}: увольнения`, { integer: true, min: 0 });
      addMonthlyMetric(metrics, code, "turnover", period, requiredValue(cell(sheet, turnoverScopes.get(code), month + 1), `${scope.name}, ${period}: текучесть`), `${scope.name}, ${period}: текучесть`, {}, "percent");
      addMonthlyMetric(metrics, code, "turnover_plan", period, requiredValue(cell(sheet, turnoverScopes.get(code), 16), `${scope.name}, ${period}: план текучести`), `${scope.name}, ${period}: план текучести`, {}, "percent");
    }
    for (const code of allScopes) {
      const headcountRow = headcountScopes.get(code);
      const staffingRow = staffingScopes.get(code);
      const probationRow = probationScopes.get(code);
      addMonthlyMetric(metrics, code, "headcount", period, requiredValue(cell(sheet, headcountRow, month + 2), `${code}, ${period}: численность`), `${code}, ${period}: численность`, { integer: true, min: 0 });
      const growthRow = headcountRow + 1;
      if (!normalized(cell(sheet, growthRow, 1)).startsWith("прирост")) throw new XlsxError("INVALID_LAYOUT", `${code}: после строки численности должна идти строка прироста`);
      addMonthlyMetric(metrics, code, "growth", period, requiredValue(cell(sheet, growthRow, month + 2), `${code}, ${period}: прирост`), `${code}, ${period}: прирост`, { integer: true });
      addMonthlyMetric(metrics, code, "staffing", period, requiredValue(cell(sheet, staffingRow, month + 2), `${code}, ${period}: укомплектованность`), `${code}, ${period}: укомплектованность`, {}, "percent");
      addMonthlyMetric(metrics, code, "staffing_plan", period, requiredValue(cell(sheet, staffingRow, 2), `${code}, ${period}: план укомплектованности`), `${code}, ${period}: план укомплектованности`, {}, "percent");
      addMonthlyMetric(metrics, code, "probation", period, requiredValue(cell(sheet, probationRow, month + 1), `${code}, ${period}: сотрудники на ИС`), `${code}, ${period}: сотрудники на ИС`, { integer: true, min: 0 });
    }
  }
  if (!months.length) throw new XlsxError("NO_MOVEMENT_DATA", `На листе «${sheet.name}» нет полностью заполненных месячных данных`);
  const sum = (scope, code) => metrics.filter((item) => item.scopeCode === scope && item.metricCode === code && item.periodType === "MONTH").reduce((total, item) => total + item.value, 0);
  const latest = months.at(-1);
  for (const scope of allScopes) {
    metrics.push(metric(scope, "hires", "YEAR", String(year), sum(scope, "hires"), "people"));
    metrics.push(metric(scope, "dismissals", "YEAR", String(year), sum(scope, "dismissals"), "people"));
    metrics.push(metric(scope, "turnover", "YEAR", String(year), sum(scope, "turnover"), "percent"));
    const latestGrowth = metrics.find((item) => item.scopeCode === scope && item.metricCode === "growth" && item.periodId === latest)?.value;
    if (latestGrowth !== undefined) metrics.push(metric(scope, "growth", "YEAR", String(year), latestGrowth, "people"));
  }
  return { metrics, months };
}

function findVacancyHeaderRow(sheet) {
  for (let row = 1; row <= Math.min(sheet.rows.length, 20); row += 1) {
    if (normalized(cell(sheet, row, 1)) === "пп" && normalized(cell(sheet, row, 2)) === "вакансия") return row;
  }
  return 0;
}

export function extractDashboardWorkbook(workbook) {
  const movements = movementSheets(workbook).filter(({ sheet }) => text(cell(sheet, 1, 1)) === "Движение сотрудников по всем ЮЛ");
  const vacancySheet = findSheet(workbook, "вакансии");
  if (!movements.length || !vacancySheet) throw new XlsxError("MISSING_SHEETS", "Нужны заполненный годовой лист движения и лист «вакансии»");
  const extracted = movements.map(({ sheet, year }) => ({ sheet, year, result: extractMovement(sheet, year) }));
  const metrics = extracted.flatMap((item) => item.result.metrics);
  const availableMonths = extracted.flatMap((item) => item.result.months).sort();
  const latestMovementMonth = availableMonths.at(-1);
  const vacancyHeader = findVacancyHeaderRow(vacancySheet);
  if (!vacancyHeader) throw new XlsxError("INVALID_VACANCY_LAYOUT", "На листе «вакансии» не найдена строка заголовков");
  const vacancyHeaders = ["пп", "вакансия", "подразделение", "дата открытия", "статус", "план по сроку закрытия"];
  for (let column = 1; column <= vacancyHeaders.length; column += 1) if (!normalized(cell(vacancySheet, vacancyHeader, column)).includes(vacancyHeaders[column - 1])) throw new XlsxError("INVALID_VACANCY_LAYOUT", `На листе «вакансии» изменён заголовок ${column} столбца`);
  const vacancies = [];
  const vacancyCounts = new Map(DASHBOARD_SCOPES.map((scope) => [scope.code, 0]));
  const vacancyKeys = new Set();
  for (let row = vacancyHeader + 1; row <= vacancySheet.rows.length; row += 1) {
    if (blank(cell(vacancySheet, row, 1)) && blank(cell(vacancySheet, row, 2))) continue;
    const vacancyId = text(cell(vacancySheet, row, 1));
    if (!vacancyId || vacancyKeys.has(vacancyId)) throw new XlsxError(vacancyId ? "DUPLICATE_VACANCY" : "VACANCY_ID_MISSING", `Лист «вакансии», строка ${row}: проверьте номер вакансии`);
    vacancyKeys.add(vacancyId);
    const departmentCode = scopeCode(cell(vacancySheet, row, 3));
    const title = text(cell(vacancySheet, row, 2));
    const status = text(cell(vacancySheet, row, 5));
    if (!departmentCode || departmentCode === "COMPANY" || !title || !status) throw new XlsxError("INVALID_VACANCY", `Лист «вакансии», строка ${row}: заполните вакансию, подразделение и статус`);
    const openedOn = isoDate(cell(vacancySheet, row, 4), `Лист «вакансии», строка ${row}: дата открытия`);
    const plannedDays = number(cell(vacancySheet, row, 6), `Лист «вакансии», строка ${row}: срок закрытия`, { integer: true, min: 0 });
    vacancies.push({ vacancyId, title, departmentCode, snapshotMonth: latestMovementMonth, openedOn, plannedCloseOn: addBusinessDays(openedOn, plannedDays), actualCloseOn: null, status });
    vacancyCounts.set(departmentCode, vacancyCounts.get(departmentCode) + 1);
  }
  for (const scope of DASHBOARD_SCOPES) metrics.push(metric(scope.code, "vacancies", "MONTH", latestMovementMonth, vacancyCounts.get(scope.code), "people"));
  metrics.push(metric("COMPANY", "vacancies", "MONTH", latestMovementMonth, vacancies.length, "people"));
  return {
    profile: "dashboard_workbook_v3", years: extracted.map((item) => item.year), latestMovementMonth,
    latestCompleteMovementMonth: latestMovementMonth, snapshotMonth: latestMovementMonth,
    periods: [...new Set([...availableMonths, ...extracted.map((item) => String(item.year))])].sort(),
    metrics, vacancies, departments: DASHBOARD_SCOPES.map(({ code, name }) => ({ code, name })),
    rows: extracted.reduce((sum, item) => sum + item.sheet.rows.length, vacancySheet.rows.length),
    sheets: [...extracted.map((item) => item.sheet.name), vacancySheet.name]
  };
}
