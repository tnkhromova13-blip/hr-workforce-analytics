import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { extractDashboardWorkbook, isDashboardWorkbook } from "../src/import/dashboard-workbook.js";
import { createWorkbookXlsx, parseWorkbookXlsx } from "../src/import/xlsx.js";

const MONTHS = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
const SCOPES = ["Региональные склады", "ЦС", "Продажи", "Офис"];

function workbookFixture(year = 2026) {
  const movement = { name: `${year} год `, rows: Array.from({ length: 70 }, () => []) };
  const vacancies = { name: "вакансии", rows: Array.from({ length: 6 }, () => []) };
  const future = { name: `${year + 1} год`, rows: [[]] };
  const set = (sheet, row, column, value) => { sheet.rows[row - 1][column - 1] = value; };
  set(movement, 1, 1, "Движение сотрудников по всем ЮЛ");
  MONTHS.forEach((value, index) => set(movement, 3, index + 2, value));
  set(movement, 10, 1, "ПРИЕМ");
  set(movement, 10, 2, 15);
  SCOPES.forEach((scope, index) => { set(movement, 11 + index, 1, scope); set(movement, 11 + index, 2, [4, 3, 5, 3][index]); });
  set(movement, 20, 1, "УВОЛЬНЕНИЕ");
  set(movement, 20, 2, 10);
  SCOPES.forEach((scope, index) => { set(movement, 21 + index, 1, scope); set(movement, 21 + index, 2, [2, 2, 3, 3][index]); });
  set(movement, 30, 1, `% текучести ${year}_факт `); set(movement, 30, 2, 0.025);
  set(movement, 31, 1, `% текучести ${year}_план`); set(movement, 31, 2, 0.03);
  set(movement, 35, 1, "Численность на конец месяца"); set(movement, 35, 2, "старт");
  MONTHS.forEach((value, index) => set(movement, 35, index + 3, value));
  const headcountRows = [["Компания", 741, 4], ["Региональные склады", 198, 2], ["ЦС", 230, 1], ["Продажи", 190, 1], ["Офис", 123, 0]];
  headcountRows.forEach(([scope, headcount, growth], index) => {
    const row = 36 + index * 2;
    set(movement, row, 1, scope); set(movement, row, 2, headcount - growth); set(movement, row, 3, headcount);
    set(movement, row + 1, 1, `Прирост по ${scope}`); set(movement, row + 1, 3, growth);
  });
  set(movement, 47, 1, "Текучесть"); MONTHS.forEach((value, index) => set(movement, 47, index + 2, value)); set(movement, 47, 16, "План в мес");
  SCOPES.forEach((scope, index) => { set(movement, 48 + index, 1, scope); set(movement, 48 + index, 2, [0.04, 0.07, 0.03, 0.01][index]); set(movement, 48 + index, 16, [0.04, 0.07, 0.03, 0.01][index]); });
  set(movement, 53, 1, "Укомплектованность"); set(movement, 53, 2, "План"); MONTHS.forEach((value, index) => set(movement, 53, index + 3, value));
  [...SCOPES, "Вся Компания"].forEach((scope, index) => { set(movement, 54 + index, 1, scope); set(movement, 54 + index, 2, 0.97); set(movement, 54 + index, 3, index === 4 ? 0.96 : 0.98); });
  set(movement, 60, 1, "Сотрудников на ИС"); MONTHS.forEach((value, index) => set(movement, 60, index + 2, value));
  [...SCOPES, "Вся Компания"].forEach((scope, index) => { set(movement, 61 + index, 1, scope); set(movement, 61 + index, 2, index === 4 ? 58 : index + 1); });

  ["пп", "Вакансия", "Подразделение", "Дата открытия", "Статус", "План по сроку закрытия", "Кол-во раб дней в работе"]
    .forEach((value, index) => set(vacancies, 2, index + 1, value));
  [[1, "Кладовщик", "Региональные склады", 46306, "Поиск", 15], [2, "Менеджер", "Продажи", 46307, "Оффер", 20]]
    .forEach((row, rowIndex) => row.forEach((value, columnIndex) => set(vacancies, rowIndex + 3, columnIndex + 1, value)));
  return { sheets: [movement, vacancies, future] };
}

test("integrated dashboard workbook produces every current dashboard metric", () => {
  const workbook = parseWorkbookXlsx(createWorkbookXlsx(workbookFixture().sheets));
  assert.equal(isDashboardWorkbook(workbook), true);
  const result = extractDashboardWorkbook(workbook);
  assert.equal(result.profile, "dashboard_workbook_v3");
  assert.equal(result.latestMovementMonth, "2026-01");
  assert.equal(result.vacancies.length, 2);
  assert.equal(result.metrics.find((item) => item.scopeCode === "COMPANY" && item.metricCode === "headcount" && item.periodId === "2026-01").value, 741);
  assert.equal(result.metrics.find((item) => item.scopeCode === "OFFICE" && item.metricCode === "headcount" && item.periodId === "2026-01").value, 123);
  assert.equal(result.metrics.find((item) => item.scopeCode === "OFFICE" && item.metricCode === "turnover" && item.periodId === "2026-01").value, 1);
  assert.equal(result.metrics.find((item) => item.scopeCode === "CENTRAL_WAREHOUSE" && item.metricCode === "turnover_plan" && item.periodId === "2026-01").value, 7);
  assert.equal(result.metrics.find((item) => item.scopeCode === "COMPANY" && item.metricCode === "staffing" && item.periodId === "2026-01").value, 96);
  assert.equal(result.metrics.find((item) => item.scopeCode === "COMPANY" && item.metricCode === "probation" && item.periodId === "2026-01").value, 58);
});

test("blank future year sheets are ignored and a populated next year is retained", () => {
  const workbook = workbookFixture();
  assert.deepEqual(extractDashboardWorkbook(workbook).years, [2026]);
  const next = workbookFixture(2027).sheets[0];
  workbook.sheets[2] = next;
  const result = extractDashboardWorkbook(workbook);
  assert.deepEqual(result.years, [2026, 2027]);
  assert.equal(result.latestMovementMonth, "2027-01");
});

test("partially populated month is rejected without replacing published data", () => {
  const workbook = workbookFixture();
  workbook.sheets[0].rows[35][3] = 742;
  assert.throws(() => extractDashboardWorkbook(workbook), (error) => error.code === "INCOMPLETE_MONTH");
});

test("vacancy dates accept only explicit calendar formats", () => {
  const russian = workbookFixture();
  russian.sheets[1].rows[2][3] = "02.01.2026";
  assert.equal(extractDashboardWorkbook(russian).vacancies[0].openedOn, "2026-01-02");

  const iso = workbookFixture();
  iso.sheets[1].rows[2][3] = "2026-01-03";
  assert.equal(extractDashboardWorkbook(iso).vacancies[0].openedOn, "2026-01-03");

  const ambiguous = workbookFixture();
  ambiguous.sheets[1].rows[2][3] = "02/03/2026";
  assert.throws(() => extractDashboardWorkbook(ambiguous), (error) => error.code === "INVALID_DATE");

  const impossible = workbookFixture();
  impossible.sheets[1].rows[2][3] = "31.02.2026";
  assert.throws(() => extractDashboardWorkbook(impossible), (error) => error.code === "INVALID_DATE");
});

test("the current administrator sample is recognized and reconciles control values", () => {
  const source = process.env.HR_SAMPLE_MOVEMENT;
  if (!source) return;
  const result = extractDashboardWorkbook(parseWorkbookXlsx(readFileSync(source)));
  assert.equal(result.latestMovementMonth, "2026-11");
  assert.equal(result.vacancies.length, 11);
  assert.equal(result.metrics.find((item) => item.scopeCode === "COMPANY" && item.metricCode === "headcount" && item.periodId === "2026-01").value, 658);
  assert.equal(result.metrics.find((item) => item.scopeCode === "COMPANY" && item.metricCode === "headcount" && item.periodId === "2026-11").value, 749);
});
