import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openBusinessDatabase } from "../src/business/database.js";
import { BusinessStorageError, createBusinessStorage } from "../src/business/storage.js";

const silentLogger = { info() {}, warning() {}, error() {} };

async function fixture(clock = { value: new Date("2026-11-14T09:00:00Z") }) {
  const directory = await mkdtemp(join(tmpdir(), "hr-business-"));
  const databasePath = join(directory, "business.sqlite");
  const storageRoot = join(directory, "originals");
  const database = openBusinessDatabase(databasePath, { now: () => new Date(clock.value) });
  const storage = createBusinessStorage(database, { storageRoot, maxFileBytes: 1024 * 1024, logger: silentLogger, now: () => new Date(clock.value) });
  return { directory, databasePath, storageRoot, database, storage };
}

function validVersion(overrides = {}) {
  return {
    sourceType: "movement",
    originalFilename: "synthetic.json",
    content: Buffer.from('{"synthetic":true}', "utf8"),
    periods: ["2026-08"],
    isSynthetic: true,
    unverifiedFields: ["real_headers"],
    createdBy: "test-hr",
    metrics: [{ scopeCode: "A", metricCode: "headcount", periodType: "MONTH", periodId: "2026-08", value: 48, unit: "people" }],
    ...overrides
  };
}

test("version metadata and original file persist after restart", async () => {
  const context = await fixture();
  try {
    const created = context.storage.createUploadVersion(validVersion());
    context.database.close();
    const reopened = openBusinessDatabase(context.databasePath);
    try {
      const storage = createBusinessStorage(reopened, { storageRoot: context.storageRoot, maxFileBytes: 1024 * 1024, logger: silentLogger });
      const original = storage.readOriginal(created.versionId, { userId: "test-hr", role: "HR" });
      assert.equal(original.original_filename, "synthetic.json");
      assert.equal(original.content.toString("utf8"), '{"synthetic":true}');
      assert.equal(storage.getSummary({ userId: "test-hr", role: "HR" }).counts.metric_values, 1);
      assert.equal(storage.verifyIntegrity().checkedFiles, 1);
    } finally {
      reopened.close();
    }
  } finally {
    await rm(context.directory, { recursive: true, force: true });
  }
});

test("duplicate keys and incompatible periods are rejected before writing", async () => {
  const context = await fixture();
  try {
    const duplicate = validVersion({ metrics: [validVersion().metrics[0], validVersion().metrics[0]] });
    assert.throws(() => context.storage.createUploadVersion(duplicate), (error) => error instanceof BusinessStorageError && error.code === "DUPLICATE_KEY");
    assert.throws(() => context.storage.createUploadVersion(validVersion({ sourceType: "vacancy_count", metrics: [{ scopeCode: "A", metricCode: "vacancies", periodType: "YEAR", periodId: "2026", value: 5, unit: "count" }] })), (error) => error.code === "INCOMPATIBLE_PERIOD");
    assert.equal(context.storage.getSummary({ userId: "test-hr", role: "HR" }).counts.upload_versions, 0);
  } finally {
    context.database.close();
    await rm(context.directory, { recursive: true, force: true });
  }
});

test("role checks, missing files and storage boundary are enforced", async () => {
  const context = await fixture();
  try {
    const created = context.storage.createUploadVersion(validVersion());
    assert.throws(() => context.storage.readOriginal(created.versionId, { userId: "test-manager-a", role: "MANAGER" }), (error) => error.code === "ACCESS_DENIED");
    const record = context.database.prepare("SELECT storage_key FROM original_files WHERE version_id = ?").get(created.versionId);
    await rm(context.storage.storagePath(record.storage_key), { force: true });
    assert.throws(() => context.storage.readOriginal(created.versionId, { userId: "test-hr", role: "HR" }), (error) => error.code === "FILE_MISSING" && !error.message.includes(context.directory));
    context.database.prepare("UPDATE original_files SET storage_key = '../outside.txt' WHERE version_id = ?").run(created.versionId);
    assert.throws(() => context.storage.readOriginal(created.versionId, { userId: "test-hr", role: "HR" }), (error) => error.code === "STORAGE_BOUNDARY");
  } finally {
    context.database.close();
    await rm(context.directory, { recursive: true, force: true });
  }
});

test("database failure leaves neither metadata nor original file", async () => {
  const context = await fixture();
  try {
    context.database.exec("CREATE TRIGGER reject_metric BEFORE INSERT ON metric_values BEGIN SELECT RAISE(ABORT, 'test failure'); END;");
    assert.throws(() => context.storage.createUploadVersion(validVersion()), /test failure/u);
    const summary = context.storage.getSummary({ userId: "test-hr", role: "HR" });
    assert.equal(summary.counts.upload_versions, 0);
    const entries = await readdir(context.storageRoot, { recursive: true });
    assert.equal(entries.some((entry) => entry.endsWith(".json")), false);
  } finally {
    context.database.close();
    await rm(context.directory, { recursive: true, force: true });
  }
});

test("business audit records publications and downloads and detects changes", async () => {
  const context = await fixture();
  try {
    const created = context.storage.createUploadVersion(validVersion());
    context.storage.readOriginal(created.versionId, { userId: "test-hr", role: "HR" });
    const summary = context.storage.getSummary({ userId: "test-hr", role: "HR" });
    assert.deepEqual(summary.audit.map((entry) => entry.action), ["ORIGINAL_DOWNLOADED", "DATA_PUBLISHED"]);
    assert.equal(context.storage.verifyIntegrity().checkedAuditEntries, 2);
    assert.throws(() => context.storage.getSummary({ userId: "test-director", role: "DIRECTOR" }), (error) => error.code === "ACCESS_DENIED");
    context.database.prepare("UPDATE business_audit SET details_json = '{\"changed\":true}' WHERE action = 'DATA_PUBLISHED'").run();
    assert.throws(() => context.storage.verifyIntegrity(), (error) => error.code === "AUDIT_INTEGRITY_FAILED");
  } finally {
    context.database.close();
    await rm(context.directory, { recursive: true, force: true });
  }
});

test("business audit removes entries older than 36 months and keeps a rotation record", async () => {
  const clock = { value: new Date("2026-11-14T09:00:00Z") };
  const context = await fixture(clock);
  try {
    context.storage.createUploadVersion(validVersion());
    clock.value = new Date("2030-01-01T09:00:00Z");
    const cleanup = context.storage.cleanupBusinessAudit();
    assert.equal(cleanup.removedCount, 1);
    const audit = context.storage.getSummary({ userId: "test-hr", role: "HR" }).audit;
    assert.deepEqual(audit.map((entry) => entry.action), ["AUDIT_ROTATED"]);
    assert.equal(context.storage.verifyIntegrity().checkedAuditEntries, 1);
  } finally {
    context.database.close();
    await rm(context.directory, { recursive: true, force: true });
  }
});

test("published retention deletes an old logical upload with every correction after explicit HR confirmation", async () => {
  const context = await fixture();
  try {
    const old = context.storage.createUploadVersion(validVersion({
      originalFilename: "synthetic-old.json",
      periods: ["2024-01"],
      metrics: [{ scopeCode: "A", metricCode: "headcount", periodType: "MONTH", periodId: "2024-01", value: 40, unit: "people" }]
    }));
    const correction = context.storage.createUploadVersion(validVersion({
      uploadId: old.uploadId,
      correctionReason: "Исправление синтетического значения",
      originalFilename: "synthetic-old-correction.json",
      periods: ["2024-01"],
      metrics: [{ scopeCode: "A", metricCode: "headcount", periodType: "MONTH", periodId: "2024-01", value: 41, unit: "people" }]
    }));
    const current = context.storage.createUploadVersion(validVersion());
    const oldFiles = context.database.prepare("SELECT storage_key FROM original_files WHERE version_id IN (?, ?) ORDER BY version_id").all(old.versionId, correction.versionId);
    const oldPaths = oldFiles.map((file) => context.storage.storagePath(file.storage_key));
    assert.equal(oldPaths.every((path) => existsSync(path)), true);

    const afterSetting = context.storage.setPublishedRetentionMonths(12, { userId: "test-hr", role: "HR" });
    assert.equal(context.database.prepare("SELECT COUNT(*) AS count FROM upload_versions").get().count, 3);
    assert.deepEqual(afterSetting.candidates.map((item) => item.id), [old.uploadId]);
    assert.equal(afterSetting.candidates[0].kind, "UPLOAD");
    assert.equal(afterSetting.candidates[0].versions.length, 2);
    assert.equal(afterSetting.candidates.some((item) => item.id === current.versionId), false);
    assert.throws(() => context.storage.deleteRetentionCandidate({ kind: "UPLOAD", id: old.uploadId }, { userId: "test-hr", role: "HR" }), (error) => error.code === "CONFIRMATION_REQUIRED");

    const deleted = context.storage.deleteRetentionCandidate({ kind: "UPLOAD", id: old.uploadId, confirmation: "DELETE" }, { userId: "test-hr", role: "HR" });
    assert.equal(deleted.fileRemoved, true);
    assert.equal(oldPaths.every((path) => !existsSync(path)), true);
    assert.equal(context.database.prepare("SELECT COUNT(*) AS count FROM upload_versions").get().count, 1);
    assert.equal(context.database.prepare("SELECT COUNT(*) AS count FROM metric_values WHERE period_id = '2024-01'").get().count, 0);
    assert.throws(() => context.storage.deleteRetentionCandidate({ kind: "UPLOAD", id: current.uploadId, confirmation: "DELETE" }, { userId: "test-hr", role: "HR" }), (error) => error.code === "NOT_RETENTION_CANDIDATE");
    assert.ok(context.storage.getSummary({ userId: "test-hr", role: "HR" }).audit.some((entry) => entry.action === "PUBLISHED_DATA_DELETED"));

    context.database.close();
    context.database = openBusinessDatabase(context.databasePath, { now: () => new Date("2026-11-14T09:00:00Z") });
    context.storage = createBusinessStorage(context.database, { storageRoot: context.storageRoot, maxFileBytes: 1024 * 1024, logger: silentLogger, now: () => new Date("2026-11-14T09:00:00Z") });
    assert.equal(context.database.prepare("SELECT COUNT(*) AS count FROM upload_versions WHERE id = ?").get(old.versionId).count, 0);
    assert.equal(context.database.prepare("SELECT COUNT(*) AS count FROM upload_versions WHERE id = ?").get(correction.versionId).count, 0);
    assert.equal(context.database.prepare("SELECT COUNT(*) AS count FROM upload_versions WHERE id = ?").get(current.versionId).count, 1);
    assert.equal(context.storage.verifyIntegrity().checkedFiles, 1);
  } finally {
    context.database.close();
    await rm(context.directory, { recursive: true, force: true });
  }
});

test("termination source remains downloadable after database restart", async () => {
  const context = await fixture();
  try {
    const content = Buffer.from("synthetic termination source", "utf8");
    const published = context.storage.importTerminationReasons({
      filename: "synthetic-termination.xlsx",
      content,
      year: "2026",
      createdBy: "test-hr",
      records: [{ sourceRow: 2, periodId: "2026-01", departmentCode: "SALES", tenureGroup: "до 3 мес", reason: "Синтетическая причина" }]
    });
    context.database.close();
    context.database = openBusinessDatabase(context.databasePath, { now: () => new Date("2026-11-14T09:00:00Z") });
    context.storage = createBusinessStorage(context.database, { storageRoot: context.storageRoot, maxFileBytes: 1024 * 1024, logger: silentLogger, now: () => new Date("2026-11-14T09:00:00Z") });
    const original = context.storage.readTerminationOriginal(published.importId, { userId: "test-hr", role: "HR" });
    assert.deepEqual(original.content, content);
    assert.throws(() => context.storage.readTerminationOriginal(published.importId, { userId: "test-director", role: "DIRECTOR" }), (error) => error.code === "ACCESS_DENIED");
  } finally {
    context.database.close();
    await rm(context.directory, { recursive: true, force: true });
  }
});

test("synthetic seed is idempotent and marks unverified fields", async () => {
  const context = await fixture();
  try {
    context.storage.ensureSyntheticSeed();
    context.storage.ensureSyntheticSeed();
    const summary = context.storage.getSummary({ userId: "test-hr", role: "HR" });
    assert.equal(summary.counts.upload_versions, 6);
    assert.equal(summary.counts.metric_values, 106);
    assert.equal(summary.counts.vacancy_snapshots, 2);
    assert.equal(summary.counts.plans, 3);
    assert.ok(summary.versions.every((version) => version.is_synthetic === 1 && version.unverifiedFields.includes("real_headers")));
  } finally {
    context.database.close();
    await rm(context.directory, { recursive: true, force: true });
  }
});
