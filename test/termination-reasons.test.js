import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTerminationReasonsWorkbook, normalizeTerminationReason, normalizeTerminationRows, mapTerminationDepartment } from "../src/import/termination-reasons.js";
import { createMovementTemplate } from "../src/import/xlsx.js";

test("termination reasons remove parenthetical text and map departments", () => {
  assert.equal(normalizeTerminationReason("Личные обстоятельства (переезд, болезнь)"), "Личные обстоятельства");
  assert.equal(mapTerminationDepartment("ЦС"), "CENTRAL_WAREHOUSE");
  assert.equal(mapTerminationDepartment("РС"), "REGIONAL_WAREHOUSES");
  assert.equal(mapTerminationDepartment("Продажи"), "SALES");
  assert.equal(mapTerminationDepartment("HR"), "OFFICE");
});

test("termination workbook produces validated monthly records", () => {
  const headers = ["Должность", "Период", "Группа стажа", "Направление", "Причина"];
  const rows = [
    ["Кладовщик", "Январь", "до 3 мес", "ЦС", "Другая причина (добавляем комментарий)"],
    ["Менеджер", "Октябрь", "1 - 3 года", "Продажи", "Смена деятельности "]
  ];
  const workbook = createMovementTemplate("2026-01", rows, headers, "Причины");
  const result = parseTerminationReasonsWorkbook(workbook, { year: "2026" });
  assert.equal(result.records.length, 2);
  assert.deepEqual(result.records[0], { sourceRow: 2, periodId: "2026-01", departmentCode: "CENTRAL_WAREHOUSE", tenureGroup: "до 3 мес", reason: "Другая причина" });
  assert.equal(result.records[1].periodId, "2026-10");
});

test("the actual report header can use a second Подразделение column", () => {
  const headers = ["Подразделение", "Должность", "Период", "Группа стажа", "Подразделение", "Причина"];
  const records = normalizeTerminationRows(headers, [["Склад", "Кладовщик", "Ноябрь", "до 3 мес", "РС", "Личные обстоятельства"]], { year: "2026" });
  assert.equal(records[0].departmentCode, "REGIONAL_WAREHOUSES");
  assert.equal(records[0].periodId, "2026-11");
});
