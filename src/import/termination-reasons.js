import { parseWorkbookXlsx, XlsxError } from "./xlsx.js";

const MONTHS = new Map([
  ["январь", "01"], ["февраль", "02"], ["март", "03"], ["апрель", "04"],
  ["май", "05"], ["июнь", "06"], ["июль", "07"], ["август", "08"],
  ["сентябрь", "09"], ["октябрь", "10"], ["ноябрь", "11"], ["декабрь", "12"]
]);

const REQUIRED_HEADERS = ["Период", "Группа стажа", "Причина"];

export function normalizeTerminationReason(value) {
  return String(value || "").replace(/\s*\([^)]*\)\s*/gu, " ").replace(/\s+/gu, " ").trim();
}

export function mapTerminationDepartment(value) {
  const direction = String(value || "").trim();
  if (direction === "ЦС") return "CENTRAL_WAREHOUSE";
  if (direction === "РС") return "REGIONAL_WAREHOUSES";
  if (direction === "Продажи") return "SALES";
  return "OFFICE";
}

export function normalizeTerminationRows(headers, rows, { year = "2026" } = {}) {
  if (!/^\d{4}$/u.test(String(year))) throw new XlsxError("INVALID_YEAR", "Год отчёта должен состоять из четырёх цифр");
  const indexes = Object.fromEntries(REQUIRED_HEADERS.map((header) => [header, headers.findIndex((item) => String(item).trim() === header)]));
  indexes["Направление"] = headers.findIndex((item) => String(item).trim() === "Направление");
  if (indexes["Направление"] < 0) indexes["Направление"] = headers.map((item) => String(item).trim()).lastIndexOf("Подразделение");
  const missing = REQUIRED_HEADERS.filter((header) => indexes[header] < 0);
  if (indexes["Направление"] < 0) missing.push("Направление или второй столбец «Подразделение»");
  if (missing.length) throw new XlsxError("MISSING_COLUMNS", `На листе «Причины» отсутствуют столбцы: ${missing.join(", ")}`);
  const records = [];
  const errors = [];
  rows.forEach((row, index) => {
    if (!row.some((value) => String(value ?? "").trim())) return;
    const sourceRow = index + 2;
    const month = MONTHS.get(String(row[indexes["Период"]] || "").trim().toLocaleLowerCase("ru-RU"));
    const tenureGroup = String(row[indexes["Группа стажа"]] || "").replace(/\s+/gu, " ").trim();
    const reason = normalizeTerminationReason(row[indexes["Причина"]]);
    const direction = String(row[indexes["Направление"]] || "").trim();
    if (!month || !tenureGroup || !reason || !direction) {
      errors.push(`Строка ${sourceRow}: заполните период, группу стажа, направление и причину`);
      return;
    }
    records.push({ sourceRow, periodId: `${year}-${month}`, departmentCode: mapTerminationDepartment(direction), tenureGroup, reason });
  });
  if (errors.length) throw new XlsxError("INVALID_ROWS", errors.slice(0, 10).join("; "));
  if (!records.length) throw new XlsxError("NO_DATA", "На листе «Причины» нет строк для загрузки");
  return records;
}

export function parseTerminationReasonsWorkbook(buffer, { year = "2026" } = {}) {
  const workbook = parseWorkbookXlsx(buffer);
  return extractTerminationReasonsWorkbook(workbook, { year });
}

export function isTerminationReasonsWorkbook(workbook) {
  return workbook.sheets.some((item) => item.name.trim().toLocaleLowerCase("ru-RU") === "причины");
}

export function extractTerminationReasonsWorkbook(workbook, { year = "2026" } = {}) {
  const sheet = workbook.sheets.find((item) => item.name.trim().toLocaleLowerCase("ru-RU") === "причины");
  if (!sheet) throw new XlsxError("MISSING_SHEET", "В книге отсутствует лист «Причины»");
  const headers = sheet.rows[0]?.map((value) => String(value).trim()) || [];
  return { sheetName: sheet.name, records: normalizeTerminationRows(headers, sheet.rows.slice(1), { year }) };
}
