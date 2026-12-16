import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openBusinessDatabase } from "../src/business/database.js";
import { createBusinessStorage } from "../src/business/storage.js";
import { createWorkforceService } from "../src/business/workforce.js";

const logger = { info() {}, warning() {}, error() {} };

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "hr-workforce-"));
  const now = () => new Date("2026-11-15T10:00:00Z");
  const database = openBusinessDatabase(":memory:", { now });
  const storage = createBusinessStorage(database, { storageRoot: directory, maxFileBytes: 10 * 1024 * 1024, logger, now });
  storage.ensureSyntheticSeed();
  storage.createUploadVersion({
    sourceType: "movement", originalFilename: "synthetic-turnover-plan.json", content: Buffer.from("{}"),
    periods: ["2026-08", "2026-09"], isSynthetic: true, unverifiedFields: [], createdBy: "test-hr",
    metrics: [
      { scopeCode: "A", metricCode: "turnover_plan", periodType: "MONTH", periodId: "2026-08", value: 5, unit: "percent" },
      { scopeCode: "A", metricCode: "turnover_plan", periodType: "MONTH", periodId: "2026-09", value: 5, unit: "percent" }
    ]
  });
  storage.createUploadVersion({
    sourceType: "movement", originalFilename: "synthetic-history-2025.json", content: Buffer.from("{}"),
    periods: ["2025-01", "2025-02"], isSynthetic: true, unverifiedFields: [], createdBy: "test-hr",
    metrics: [
      { scopeCode: "A", metricCode: "headcount", periodType: "MONTH", periodId: "2025-01", value: 40, unit: "people" },
      { scopeCode: "A", metricCode: "hires", periodType: "MONTH", periodId: "2025-01", value: 2, unit: "people" },
      { scopeCode: "A", metricCode: "dismissals", periodType: "MONTH", periodId: "2025-01", value: 1, unit: "people" },
      { scopeCode: "A", metricCode: "turnover", periodType: "MONTH", periodId: "2025-01", value: 2.5, unit: "percent" },
      { scopeCode: "A", metricCode: "headcount", periodType: "MONTH", periodId: "2025-02", value: 43, unit: "people" },
      { scopeCode: "A", metricCode: "hires", periodType: "MONTH", periodId: "2025-02", value: 4, unit: "people" },
      { scopeCode: "A", metricCode: "dismissals", periodType: "MONTH", periodId: "2025-02", value: 2, unit: "people" },
      { scopeCode: "A", metricCode: "turnover", periodType: "MONTH", periodId: "2025-02", value: 3.5, unit: "percent" }
    ]
  });
  storage.importTerminationReasons({
    filename: "termination-reasons.xlsx", content: Buffer.from("termination-reasons-test"), year: "2026", createdBy: "test-hr",
    records: [
      { sourceRow: 2, periodId: "2026-08", departmentCode: "A", tenureGroup: "до 3 мес", reason: "Не устраивает ЗП" },
      { sourceRow: 3, periodId: "2026-09", departmentCode: "A", tenureGroup: "1 - 3 года", reason: "Не устраивает ЗП" },
      { sourceRow: 4, periodId: "2026-09", departmentCode: "B", tenureGroup: "свыше 3 лет", reason: "Смена деятельности" }
    ]
  });
  return { directory, database, workforce: createWorkforceService(database, { logger, now }) };
}

test("dashboard returns published values, comparison and vacancy snapshots", async () => {
  const context = await fixture();
  try {
    const result = context.workforce.getDashboard({ userId: "test-manager-a", role: "MANAGER", departmentCode: "A" }, { scopeCode: "A", periodType: "MONTH", periodId: "2026-09", compareId: "2026-08" });
    assert.equal(result.metrics.find((item) => item.code === "headcount").value, 50);
    assert.equal(result.metrics.find((item) => item.code === "turnover").delta, 3);
    assert.equal(result.metrics.find((item) => item.code === "growth").value, 4);
    assert.deepEqual(result.metrics.find((item) => item.code === "headcount").trend.map((item) => item.period_id), ["2026-08", "2026-09"]);
    assert.equal(result.vacancies[0].status, "synthetic-closed");
    assert.equal(result.vacancies[0].title, "Синтетическая вакансия");
    assert.equal(result.vacancies[0].department_name, "Подразделение A");
    assert.equal(result.vacancySnapshot.periodId, "2026-09");
    assert.equal(result.vacancySnapshot.count, 4);
    assert.equal(result.yearToDateMetrics.find((item) => item.code === "hires").value, 9);
    assert.equal(result.yearToDateMetrics.find((item) => item.code === "dismissals").value, 5);
    assert.equal(result.yearToDateMetrics.find((item) => item.code === "turnover").value, 27);
    assert.equal(result.metrics.find((item) => item.code === "turnover_plan").value, 5);
    assert.equal(result.turnoverPlanYtd, 10);
    assert.ok(result.availablePeriods.includes("2026-09"));
    assert.ok(result.availablePeriods.includes("2025-09"));
    assert.equal(result.terminationReasons.total, 2);
    assert.equal(result.terminationReasons.reasons[0].reason, "Не устраивает ЗП");
    assert.equal(result.terminationReasons.reasons[0].total, 2);
    assert.ok(result.updatedAt);
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("historical year keeps its monthly charts and year-to-date totals after a newer year is loaded", async () => {
  const context = await fixture();
  try {
    const result = context.workforce.getDashboard({ userId: "test-manager-a", role: "MANAGER", departmentCode: "A" }, { scopeCode: "A", periodType: "MONTH", periodId: "2025-02" });
    assert.deepEqual(result.metrics.find((item) => item.code === "headcount").trend.map((item) => item.period_id), ["2025-01", "2025-02", "2025-09"]);
    assert.equal(result.yearToDateMetrics.find((item) => item.code === "hires").value, 6);
    assert.equal(result.yearToDateMetrics.find((item) => item.code === "dismissals").value, 3);
    assert.equal(result.yearToDateMetrics.find((item) => item.code === "turnover").value, 6);
    assert.deepEqual(result.metrics.find((item) => item.code === "hires").trend.filter((item) => item.period_id <= "2025-02").map((item) => item.value), [2, 4]);
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("year values, zero and missing vacancy snapshot remain distinct", async () => {
  const context = await fixture();
  const manager = { userId: "test-manager-a", role: "MANAGER", departmentCode: "A" };
  try {
    assert.equal(context.workforce.getLatestPeriod(manager, { scopeCode: "A", periodType: "MONTH" }), "2026-09");
    const year = context.workforce.getDashboard(manager, { scopeCode: "A", periodType: "YEAR", periodId: "2026", compareId: "2025" });
    assert.equal(year.metrics.find((item) => item.code === "staffing").value, 97);
    assert.equal(year.metrics.find((item) => item.code === "vacancies").value, null);
    assert.deepEqual(year.vacancies, []);
    const partial = context.workforce.getDashboard(manager, { scopeCode: "A", periodType: "MONTH", periodId: "2026-07" });
    assert.equal(partial.metrics.find((item) => item.code === "growth").value, 0);
    assert.equal(partial.metrics.find((item) => item.code === "headcount").value, null);
    assert.equal(partial.metrics.find((item) => item.code === "vacancies").value, 5);
    assert.deepEqual(partial.vacancies, []);
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("manager cannot read another department while director can", async () => {
  const context = await fixture();
  try {
    assert.throws(() => context.workforce.getDashboard({ userId: "manager", role: "MANAGER", departmentCode: "A" }, { scopeCode: "B", periodType: "MONTH", periodId: "2026-09" }), (error) => error.code === "ACCESS_DENIED");
    const company = context.workforce.getDashboard({ userId: "director", role: "DIRECTOR", departmentCode: null }, { scopeCode: "COMPANY", periodType: "MONTH", periodId: "2026-09" });
    assert.equal(company.metrics.find((item) => item.code === "headcount").value, 80);
    assert.equal(company.yearToDateMetrics.find((item) => item.code === "hires").value, 13);
    assert.equal(company.yearToDateMetrics.find((item) => item.code === "dismissals").value, 9);
    assert.equal(company.yearToDateMetrics.find((item) => item.code === "turnover").value, 22);
    assert.equal(company.terminationReasons.total, 3);
    assert.deepEqual(company.terminationReasons.reasons.map((item) => item.reason), ["Не устраивает ЗП", "Смена деятельности"]);
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("the assigned data scope applies to every role", async () => {
  const context = await fixture();
  try {
    const restrictedHr = { userId: "restricted-hr", role: "HR", departmentCode: "A" };
    assert.deepEqual(context.workforce.listDepartments(restrictedHr).map((item) => item.code), ["A"]);
    assert.throws(() => context.workforce.getDashboard(restrictedHr, { scopeCode: "COMPANY", periodType: "MONTH", periodId: "2026-09" }), (error) => error.code === "ACCESS_DENIED");
    assert.throws(() => context.workforce.getDashboard(restrictedHr, { scopeCode: "B", periodType: "MONTH", periodId: "2026-09" }), (error) => error.code === "ACCESS_DENIED");
    assert.equal(context.workforce.getDashboard(restrictedHr, { scopeCode: "A", periodType: "MONTH", periodId: "2026-09" }).metrics.find((item) => item.code === "headcount").value, 50);

    const companyDirector = { userId: "company-director", role: "DIRECTOR", departmentCode: "COMPANY" };
    assert.deepEqual(context.workforce.listDepartments(companyDirector).map((item) => item.code), ["COMPANY", "A", "B"]);
    assert.equal(context.workforce.getDashboard(companyDirector, { scopeCode: "B", periodType: "MONTH", periodId: "2026-09" }).metrics.find((item) => item.code === "headcount").value, 30);
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("a user can switch between several assigned departments but cannot open a third scope", async () => {
  const context = await fixture();
  try {
    const requester = { userId: "multi-scope", role: "MANAGER", departmentCodes: ["A", "B"], departmentCode: "A" };
    assert.deepEqual(context.workforce.listDepartments(requester).map((item) => item.code), ["A", "B"]);
    assert.equal(context.workforce.getDashboard(requester, { scopeCode: "A", periodType: "MONTH", periodId: "2026-09" }).scopeCode, "A");
    assert.equal(context.workforce.getDashboard(requester, { scopeCode: "B", periodType: "MONTH", periodId: "2026-09" }).scopeCode, "B");
    assert.throws(() => context.workforce.getDashboard(requester, { scopeCode: "COMPANY", periodType: "MONTH", periodId: "2026-09" }), (error) => error.code === "ACCESS_DENIED");
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("director receives ready company summary and department breakdown", async () => {
  const context = await fixture();
  const director = { userId: "director", role: "DIRECTOR", departmentCode: null };
  try {
    const overview = context.workforce.getDirectorOverview(director, { periodType: "MONTH", periodId: "2026-09", compareId: "2025-09" });
    assert.equal(overview.hasCompanySummary, true);
    assert.equal(overview.company.metrics.find((item) => item.code === "headcount").value, 80);
    assert.equal(overview.company.metrics.find((item) => item.code === "growth").delta, 8);
    assert.deepEqual(overview.departments.map((item) => item.code), ["A", "B"]);
    assert.equal(overview.departments.find((item) => item.code === "B").dashboard.metrics.find((item) => item.code === "staffing").value, 95);
    const missingComparison = context.workforce.getDirectorOverview(director, { periodType: "MONTH", periodId: "2026-09", compareId: "2024-09" });
    assert.equal(missingComparison.company.metrics.find((item) => item.code === "headcount").compareValue, null);
    assert.equal(missingComparison.company.metrics.find((item) => item.code === "headcount").delta, null);
    const missing = context.workforce.getDirectorOverview(director, { periodType: "MONTH", periodId: "2026-07" });
    assert.equal(missing.hasCompanySummary, false);
    assert.deepEqual([...new Set(context.workforce.listPlans(director).map((item) => item.department_code))], ["A", "B"]);
    assert.throws(() => context.workforce.getDirectorOverview({ userId: "manager", role: "MANAGER", departmentCode: "A" }, { periodType: "MONTH", periodId: "2026-09" }), (error) => error.code === "ACCESS_DENIED");
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("manager saves, confirms and reopens a future plan", async () => {
  const context = await fixture();
  const manager = { userId: "test-manager-a", role: "MANAGER", departmentCode: "A" };
  try {
    const existing = context.workforce.listPlans(manager).find((item) => item.month === "2026-12");
    const historical = context.workforce.listPlans(manager).find((item) => item.month === "2026-09");
    assert.equal(historical.actual_headcount, 50);
    assert.equal(historical.vacancies, 4);
    assert.equal(historical.staffing, 97);
    assert.equal(historical.dismissals, 2);
    const saved = context.workforce.savePlan(manager, { departmentCode: "A", month: "2026-12", plannedHeadcount: "54", expectedVersion: existing.version });
    assert.equal(saved.state, "PENDING_CONFIRMATION");
    const confirmed = context.workforce.confirmPlan(manager, { planId: saved.id, expectedVersion: saved.version });
    assert.equal(confirmed.state, "CONFIRMED");
    assert.ok(confirmed.confirmed_at);
    const changed = context.workforce.savePlan(manager, { departmentCode: "A", month: "2026-12", plannedHeadcount: "55", expectedVersion: confirmed.version });
    assert.equal(changed.state, "PENDING_CONFIRMATION");
    assert.equal(changed.confirmed_at, null);
    assert.throws(() => context.workforce.savePlan(manager, { departmentCode: "A", month: "2026-12", plannedHeadcount: "56", expectedVersion: confirmed.version }), (error) => error.code === "VERSION_CONFLICT");
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("director cannot mutate plans and invalid input preserves the saved value", async () => {
  const context = await fixture();
  try {
    assert.throws(() => context.workforce.savePlan({ userId: "director", role: "DIRECTOR", departmentCode: null }, { departmentCode: "A", month: "2026-12", plannedHeadcount: "60", expectedVersion: 1 }), (error) => error.code === "ACCESS_DENIED");
    assert.throws(() => context.workforce.savePlan({ userId: "test-manager-a", role: "MANAGER", departmentCode: "A" }, { departmentCode: "A", month: "2026-12", plannedHeadcount: "", expectedVersion: 1 }), (error) => error.code === "INVALID_HEADCOUNT");
    assert.equal(context.workforce.listPlans({ role: "MANAGER", departmentCode: "A" }).find((item) => item.month === "2026-12").planned_headcount, 52);
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});
