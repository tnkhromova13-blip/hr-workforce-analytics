import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateRawSync } from "node:zlib";
import { openBusinessDatabase } from "../src/business/database.js";
import { createBusinessStorage } from "../src/business/storage.js";
import { createImportService } from "../src/import/service.js";
import { createMovementTemplate, parseXlsx } from "../src/import/xlsx.js";

const logger = { info() {}, warning() {}, error() {} };

async function fixture(clock = { value: new Date("2026-11-15T10:00:00Z") }, importerOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), "hr-import-"));
  const database = openBusinessDatabase(":memory:");
  const storage = createBusinessStorage(database, { storageRoot: directory, maxFileBytes: 10 * 1024 * 1024, logger, now: () => new Date(clock.value) });
  const importer = createImportService({ businessStorage: storage, logger, now: () => new Date(clock.value), ...importerOptions });
  return { directory, database, storage, importer, clock };
}

function compressedBomb(declaredExpandedSize = 1) {
  const name = Buffer.from("[Content_Types].xml");
  const packed = deflateRawSync(Buffer.alloc(1024, 65));
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 8);
  local.writeUInt32LE(packed.length, 18); local.writeUInt32LE(declaredExpandedSize, 22); local.writeUInt16LE(name.length, 26);
  const centralOffset = local.length + name.length + packed.length;
  const central = Buffer.alloc(46);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(8, 10);
  central.writeUInt32LE(packed.length, 20); central.writeUInt32LE(declaredExpandedSize, 24); central.writeUInt16LE(name.length, 28); central.writeUInt32LE(0, 42);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length + name.length, 12); end.writeUInt32LE(centralOffset, 16);
  return Buffer.concat([local, name, packed, central, name, end]);
}

test("real xlsx structure is parsed, previewed and published", async () => {
  const context = await fixture();
  try {
    const content = createMovementTemplate("2026-08");
    const parsed = parseXlsx(content);
    assert.equal(parsed.headers[0], "Код подразделения");
    const preview = context.importer.preview({ content, filename: "movement.xlsx", period: "2026-08", userId: "test-hr" });
    assert.equal(preview.metrics, 5);
    const aliasHeaders = ["Код подразделения", "Период", "Численность", "Приёмы", "Ушли", "Текучесть", "Прирост"];
    const aliasPreview = context.importer.preview({ content: createMovementTemplate("2026-08", [["B", "2026-08", 20, 2, 1, 5, 1]], aliasHeaders), filename: "mapped.xlsx", period: "2026-08", userId: "test-hr" });
    assert.equal(aliasPreview.mapping["Ушли"], "Увольнения");
    const published = context.importer.publish({ previewId: preview.id, userId: "test-hr" });
    assert.ok(published.versionId);
    assert.equal(context.storage.getSummary({ role: "HR", userId: "test-hr" }).counts.metric_values, 5);
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("fake format, size, row conflict and stale preview are rejected", async () => {
  const context = await fixture();
  try {
    assert.throws(() => context.importer.preview({ content: Buffer.from("not xlsx"), filename: "fake.xlsx", period: "2026-08", userId: "test-hr" }), (error) => error.code === "FAKE_FORMAT");
    assert.throws(() => context.importer.preview({ content: Buffer.alloc(10 * 1024 * 1024 + 1), filename: "large.xlsx", period: "2026-08", userId: "test-hr" }), (error) => error.code === "FILE_TOO_LARGE");
    assert.throws(() => parseXlsx(compressedBomb()), (error) => error.code === "EXPANDED_TOO_LARGE");
    const duplicateRows = [["A", "2026-08", 48, 5, 3, 12, 2], ["A", "2026-08", 49, 4, 2, 11, 1]];
    assert.throws(() => context.importer.preview({ content: createMovementTemplate("2026-08", duplicateRows), filename: "conflict.xlsx", period: "2026-08", userId: "test-hr" }), (error) => error.code === "ROW_ERRORS" && error.details.rowErrors.some((item) => item.includes("конфликт")));
    const missingHeaders = ["Код подразделения", "Период", "Численность", "Приёмы", "Увольнения", "Текучесть"];
    assert.throws(() => context.importer.preview({ content: createMovementTemplate("2026-08", [["A", "2026-08", 48, 5, 3, 12]], missingHeaders), filename: "missing.xlsx", period: "2026-08", userId: "test-hr" }), (error) => error.code === "MISSING_COLUMNS");
    const legacyVacancyHeaders = [...missingHeaders, "Прирост", "Вакансии"];
    assert.throws(() => context.importer.preview({ content: createMovementTemplate("2026-08", [["A", "2026-08", 48, 5, 3, 12, 2, 4]], legacyVacancyHeaders), filename: "legacy-vacancies.xlsx", period: "2026-08", userId: "test-hr" }), (error) => error.code === "LEGACY_VACANCIES_UNSUPPORTED");
    const preview = context.importer.preview({ content: createMovementTemplate(), filename: "movement.xlsx", period: "2026-08", userId: "test-hr" });
    context.clock.value = new Date("2026-11-15T10:16:00Z");
    assert.throws(() => context.importer.publish({ previewId: preview.id, userId: "test-hr" }), (error) => error.code === "STALE_PREVIEW");
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("correction creates the next immutable version and requires a reason", async () => {
  const context = await fixture();
  try {
    const firstPreview = context.importer.preview({ content: createMovementTemplate(), filename: "v1.xlsx", period: "2026-08", userId: "test-hr" });
    const first = context.importer.publish({ previewId: firstPreview.id, userId: "test-hr" });
    const correctionPreview = context.importer.preview({ content: createMovementTemplate("2026-08", [["A", "2026-08", 49, 5, 3, 12, 2]]), filename: "v2.xlsx", period: "2026-08", userId: "test-hr" });
    assert.throws(() => context.importer.publish({ previewId: correctionPreview.id, userId: "test-hr", uploadId: first.uploadId }), (error) => error.code === "CORRECTION_REASON_REQUIRED");
    const corrected = context.importer.publish({ previewId: correctionPreview.id, userId: "test-hr", uploadId: first.uploadId, correctionReason: "Исправлен источник" });
    const versions = context.storage.getSummary({ role: "HR", userId: "test-hr" }).versions.filter((item) => item.upload_id === corrected.uploadId);
    assert.deepEqual(versions.map((item) => item.version_number).sort(), [1, 2]);
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("confirmed mapping is suggested again and an identical repeat creates no version", async () => {
  const context = await fixture();
  try {
    const headers = ["Код подразделения", "Период", "Численность", "Приёмы", "Ушли", "Текучесть", "Прирост"];
    const content = createMovementTemplate("2026-08", [["B", "2026-08", 20, 2, 1, 5, 1]], headers);
    const draft = context.importer.inspect({ content, filename: "mapped.xlsx", period: "2026-08", userId: "test-hr" });
    assert.equal(draft.suggestions["Ушли"], "Увольнения");
    const preview = context.importer.previewDraft({ draftId: draft.id, userId: "test-hr", mapping: draft.suggestions });
    context.importer.publish({ previewId: preview.id, userId: "test-hr" });
    const secondDraft = context.importer.inspect({ content, filename: "mapped-again.xlsx", period: "2026-08", userId: "test-hr" });
    assert.equal(secondDraft.suggestions["Ушли"], "Увольнения");
    const repeated = context.importer.previewDraft({ draftId: secondDraft.id, userId: "test-hr", mapping: secondDraft.suggestions });
    assert.deepEqual(repeated.totals, { added: 0, updated: 0, skipped: 5 });
    const result = context.importer.publish({ previewId: repeated.id, userId: "test-hr" });
    assert.equal(result.skipped, true);
    assert.equal(context.storage.getSummary({ role: "HR", userId: "test-hr" }).counts.upload_versions, 1);
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("preview is rejected when published data changed after checking", async () => {
  const context = await fixture();
  try {
    const content = createMovementTemplate("2026-09");
    const first = context.importer.preview({ content, filename: "first.xlsx", period: "2026-09", userId: "test-hr" });
    const concurrent = context.importer.preview({ content, filename: "concurrent.xlsx", period: "2026-09", userId: "another-hr" });
    context.importer.publish({ previewId: concurrent.id, userId: "another-hr" });
    assert.throws(() => context.importer.publish({ previewId: first.id, userId: "test-hr" }), (error) => error.code === "STALE_PREVIEW");
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("Excel checks use a bounded worker queue and expose waiting state", async () => {
  const context = await fixture();
  try {
    const jobs = [1, 2, 3].map((index) => context.importer.enqueueInspect({ content: createMovementTemplate("2026-08"), filename: `queued-${index}.xlsx`, period: "2026-08", userId: "test-hr" }));
    assert.deepEqual(jobs.map((job) => job.status), ["QUEUED", "QUEUED", "QUEUED"]);
    assert.deepEqual(jobs.map((job) => job.position), [1, 2, 3]);
    assert.throws(() => context.importer.getJob(jobs[0].id, "another-hr"), (error) => error.code === "JOB_NOT_FOUND");
    const completed = new Set();
    for (let attempt = 0; attempt < 100 && completed.size < jobs.length; attempt += 1) {
      for (const job of jobs) {
        const state = context.importer.getJob(job.id, "test-hr");
        if (state.status === "READY") completed.add(job.id);
        assert.notEqual(state.status, "ERROR");
      }
      if (completed.size < jobs.length) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(completed.size, 3);
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("Excel queue rejects overflow and completed jobs expire", async () => {
  const clock = { value: new Date("2026-11-15T10:00:00Z") };
  const context = await fixture(clock, { maxQueuedJobs: 2, jobTtlMs: 1_000, cleanupIntervalMs: 60_000 });
  try {
    const content = createMovementTemplate("2026-08");
    const first = context.importer.enqueueInspect({ content, filename: "queued-1.xlsx", period: "2026-08", userId: "test-hr" });
    context.importer.enqueueInspect({ content, filename: "queued-2.xlsx", period: "2026-08", userId: "test-hr" });
    assert.throws(() => context.importer.enqueueInspect({ content, filename: "queued-3.xlsx", period: "2026-08", userId: "test-hr" }), (error) => error.code === "QUEUE_FULL" && error.statusCode === 429);
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const state = context.importer.getJob(first.id, "test-hr");
      if (state.status === "READY") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    clock.value = new Date("2026-11-15T10:00:02Z");
    context.importer.cleanupExpired();
    assert.throws(() => context.importer.getJob(first.id, "test-hr"), (error) => error.code === "JOB_NOT_FOUND");
  } finally { context.importer.close(); context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("the admin upload detects and publishes a termination-reasons workbook", async () => {
  const context = await fixture();
  try {
    const headers = ["Период", "Группа стажа", "Причина", "Подразделение"];
    const content = createMovementTemplate("2026-11", [["Ноябрь", "до 3 мес", "По собственному (личное)", "Продажи"]], headers, "Причины");
    const queued = context.importer.enqueueInspect({ content, filename: "Причины увольнения 2026.xlsx", userId: "test-hr" });
    let job;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      job = context.importer.getJob(queued.id, "test-hr");
      if (job.status === "READY" || job.status === "ERROR") break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.equal(job?.status, "READY");
    assert.equal(job.result.kind, "termination");
    assert.equal(job.result.preview.rows, 1);
    const published = context.importer.publish({ previewId: job.result.preview.id, userId: "test-hr" });
    assert.equal(published.rowCount, 1);
    const original = context.storage.readTerminationOriginal(published.importId, { userId: "test-hr", role: "HR" });
    assert.deepEqual(original.content, content);
    assert.equal(original.original_filename, "Причины увольнения 2026.xlsx");
    assert.equal(context.storage.getSummary({ userId: "test-hr", role: "HR" }).terminationImports[0].original_available, 1);
    assert.equal(context.storage.verifyIntegrity().checkedFiles, 1);
    assert.throws(() => context.storage.readTerminationOriginal(published.importId, { userId: "test-manager", role: "MANAGER" }), (error) => error.code === "ACCESS_DENIED");
    assert.deepEqual({ ...context.database.prepare("SELECT period_id, department_code, tenure_group, reason FROM termination_reasons").get() }, {
      period_id: "2026-11", department_code: "SALES", tenure_group: "до 3 мес", reason: "По собственному"
    });
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});

test("reloading changed termination reasons for the same year requires confirmed replacement", async () => {
  const context = await fixture();
  try {
    const headers = ["Период", "Группа стажа", "Причина", "Подразделение"];
    const firstContent = createMovementTemplate("2026-11", [["Ноябрь", "до 3 мес", "Личные обстоятельства", "Продажи"]], headers, "Причины");
    const firstJob = context.importer.enqueueInspect({ content: firstContent, filename: "Причины увольнения 2026.xlsx", userId: "test-hr" });
    let first;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      first = context.importer.getJob(firstJob.id, "test-hr");
      if (first.status === "READY") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const published = context.importer.publish({ previewId: first.result.preview.id, userId: "test-hr" });
    const changedContent = createMovementTemplate("2026-11", [["Ноябрь", "до 3 мес", "Смена деятельности", "Продажи"]], headers, "Причины");
    const changedJob = context.importer.enqueueInspect({ content: changedContent, filename: "Причины увольнения 2026 исправлено.xlsx", userId: "test-hr" });
    let changed;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      changed = context.importer.getJob(changedJob.id, "test-hr");
      if (changed.status === "READY") break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(changed.result.preview.totals.updated, 1);
    assert.equal(changed.result.preview.suggestedUploadId, published.importId);
    assert.throws(() => context.importer.publish({ previewId: changed.result.preview.id, userId: "test-hr" }), (error) => error.code === "CORRECTION_REQUIRED");
    const replaced = context.importer.publish({ previewId: changed.result.preview.id, userId: "test-hr", uploadId: published.importId, correctionReason: "Исправлена причина" });
    assert.notEqual(replaced.importId, published.importId);
    assert.equal(context.database.prepare("SELECT COUNT(*) AS count FROM termination_reason_imports").get().count, 2);
    assert.equal(context.database.prepare("SELECT reason FROM termination_reasons WHERE import_id = ?").get(replaced.importId).reason, "Смена деятельности");
  } finally { context.database.close(); await rm(context.directory, { recursive: true, force: true }); }
});
