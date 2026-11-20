import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";

const SOURCE_TYPES = new Set(["movement", "vacancy_count", "staffing", "vacancy_registry", "workforce_plan"]);
const MONTH_ONLY_SOURCES = new Set(["vacancy_count", "vacancy_registry", "workforce_plan"]);

export class BusinessStorageError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = "BusinessStorageError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function sha256(content) {
  return createHash("sha256").update(content).digest("hex");
}

function validatePeriod(periodType, periodId) {
  if (periodType === "MONTH" && /^\d{4}-(0[1-9]|1[0-2])$/u.test(periodId)) return;
  if (periodType === "YEAR" && /^\d{4}$/u.test(periodId)) return;
  throw new BusinessStorageError("INVALID_PERIOD", "Период имеет несовместимый формат");
}

function validateInput(input, maxFileBytes) {
  if (!SOURCE_TYPES.has(input.sourceType)) throw new BusinessStorageError("INVALID_SOURCE", "Неизвестный тип источника");
  if (!Buffer.isBuffer(input.content) || input.content.length === 0) throw new BusinessStorageError("EMPTY_FILE", "Исходный файл пуст");
  if (input.content.length > maxFileBytes) throw new BusinessStorageError("FILE_TOO_LARGE", "Исходный файл превышает допустимый размер");
  if (!input.originalFilename?.trim()) throw new BusinessStorageError("MISSING_FILENAME", "Не указано имя исходного файла");
  if (!input.createdBy) throw new BusinessStorageError("MISSING_AUTHOR", "Не указан автор версии");

  const keys = new Set();
  for (const metric of input.metrics || []) {
    validatePeriod(metric.periodType, metric.periodId);
    if (MONTH_ONLY_SOURCES.has(input.sourceType) && metric.periodType !== "MONTH") {
      throw new BusinessStorageError("INCOMPATIBLE_PERIOD", "Для выбранного источника доступен только месячный период");
    }
    if (!metric.scopeCode || !metric.metricCode || !metric.unit || !Number.isFinite(metric.value)) {
      throw new BusinessStorageError("INVALID_METRIC", "Показатель содержит неполные или неверные данные");
    }
    const key = `${metric.scopeCode}|${metric.metricCode}|${metric.periodType}|${metric.periodId}`;
    if (keys.has(key)) throw new BusinessStorageError("DUPLICATE_KEY", "В версии обнаружен повтор ключа показателя", 409);
    keys.add(key);
  }
  for (const vacancy of input.vacancies || []) {
    validatePeriod("MONTH", vacancy.snapshotMonth);
    if (!vacancy.vacancyId || !vacancy.departmentCode || !vacancy.openedOn || !vacancy.plannedCloseOn || !vacancy.status) {
      throw new BusinessStorageError("INVALID_VACANCY", "Запись вакансии содержит неполные данные");
    }
    const key = `vacancy|${vacancy.vacancyId}|${vacancy.snapshotMonth}`;
    if (keys.has(key)) throw new BusinessStorageError("DUPLICATE_KEY", "В версии обнаружен повтор вакансии", 409);
    keys.add(key);
  }
}

export function createBusinessStorage(database, { storageRoot, maxFileBytes, logger, now = () => new Date() }) {
  const root = resolve(storageRoot);
  mkdirSync(root, { recursive: true });

  function storagePath(storageKey) {
    const candidate = resolve(root, storageKey);
    const difference = relative(root, candidate);
    if (!difference || difference.startsWith(`..${sep}`) || difference === ".." || isAbsolute(difference)) {
      throw new BusinessStorageError("STORAGE_BOUNDARY", "Файл находится за пределами хранилища", 403);
    }
    return candidate;
  }

  function createUploadVersion(input) {
    validateInput(input, maxFileBytes);
    const createdAt = now().toISOString();
    const uploadId = input.uploadId || randomUUID();
    const existingUpload = database.prepare("SELECT id, source_type FROM uploads WHERE id = ?").get(uploadId);
    if (input.correctionReason && input.uploadId && !existingUpload) throw new BusinessStorageError("UPLOAD_NOT_FOUND", "Исходная загрузка для исправления не найдена", 404);
    if (existingUpload && existingUpload.source_type !== input.sourceType) throw new BusinessStorageError("SOURCE_CONFLICT", "Тип источника исправления не совпадает", 409);
    const nextVersion = existingUpload
      ? database.prepare("SELECT COALESCE(MAX(version_number), 0) + 1 AS number FROM upload_versions WHERE upload_id = ?").get(uploadId).number
      : 1;
    const versionId = input.versionId || randomUUID();
    const fileId = input.fileId || randomUUID();
    const extension = /^\.[a-z0-9]{1,10}$/u.test(extname(input.originalFilename).toLowerCase())
      ? extname(input.originalFilename).toLowerCase()
      : ".bin";
    const storageKey = `${versionId}/${fileId}${extension}`;
    const finalPath = storagePath(storageKey);
    const temporaryPath = `${finalPath}.tmp-${randomUUID()}`;
    const checksum = sha256(input.content);
    mkdirSync(resolve(finalPath, ".."), { recursive: true });
    writeFileSync(temporaryPath, input.content, { flag: "wx" });

    let transactionStarted = false;
    let finalCreated = false;
    try {
      database.exec("BEGIN IMMEDIATE");
      transactionStarted = true;
      if (!existingUpload) database.prepare(`
          INSERT INTO uploads (id, source_type, status, periods_json, is_synthetic, unverified_fields_json, created_by, created_at)
          VALUES (?, ?, 'ACCEPTED', ?, ?, ?, ?, ?)
        `).run(uploadId, input.sourceType, JSON.stringify(input.periods || []), input.isSynthetic ? 1 : 0, JSON.stringify(input.unverifiedFields || []), input.createdBy, createdAt);
      database.prepare(`
        INSERT INTO upload_versions (id, upload_id, version_number, correction_reason, created_by, created_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(versionId, uploadId, input.versionNumber || nextVersion, input.correctionReason || null, input.createdBy, createdAt);
      database.prepare(`
        INSERT INTO original_files (id, version_id, storage_key, original_filename, size_bytes, checksum_sha256, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(fileId, versionId, storageKey, input.originalFilename, input.content.length, checksum, createdAt);

      const insertMetric = database.prepare(`
        INSERT INTO metric_values (id, version_id, scope_code, metric_code, period_type, period_id, value, unit, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const metric of input.metrics || []) {
        insertMetric.run(randomUUID(), versionId, metric.scopeCode, metric.metricCode, metric.periodType, metric.periodId, metric.value, metric.unit, createdAt);
      }
      const insertVacancy = database.prepare(`
        INSERT INTO vacancy_snapshots (id, version_id, vacancy_id, department_code, snapshot_month, opened_on, planned_close_on, actual_close_on, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const vacancy of input.vacancies || []) {
        insertVacancy.run(randomUUID(), versionId, vacancy.vacancyId, vacancy.departmentCode, vacancy.snapshotMonth, vacancy.openedOn, vacancy.plannedCloseOn, vacancy.actualCloseOn || null, vacancy.status, createdAt);
      }
      renameSync(temporaryPath, finalPath);
      finalCreated = true;
      database.exec("COMMIT");
      transactionStarted = false;
      logger?.info("business_version_written", "Версия и исходный файл сохранены", { versionId, uploadId, sourceType: input.sourceType, sizeBytes: input.content.length });
      return { uploadId, versionId, fileId, checksum, sizeBytes: input.content.length };
    } catch (error) {
      if (transactionStarted) {
        try { database.exec("ROLLBACK"); } catch {}
      }
      rmSync(temporaryPath, { force: true });
      if (finalCreated) rmSync(finalPath, { force: true });
      logger?.error("business_write_failed", "Не удалось согласованно сохранить версию и файл", { versionId, errorName: error.name, errorCode: error.code });
      throw error;
    }
  }

  function readOriginal(versionId, requester) {
    if (requester.role !== "HR") {
      logger?.warning("original_file_access_denied", "Отказ в выдаче исходного файла", { versionId, userId: requester.userId, role: requester.role });
      throw new BusinessStorageError("ACCESS_DENIED", "Исходный файл доступен только HR", 403);
    }
    const record = database.prepare(`
      SELECT f.*, u.source_type, u.is_synthetic, u.unverified_fields_json
      FROM original_files f
      JOIN upload_versions v ON v.id = f.version_id
      JOIN uploads u ON u.id = v.upload_id
      WHERE f.version_id = ?
    `).get(versionId);
    if (!record) throw new BusinessStorageError("VERSION_NOT_FOUND", "Версия не найдена", 404);
    const filePath = storagePath(record.storage_key);
    if (!existsSync(filePath)) {
      logger?.error("original_file_missing", "Исходный файл отсутствует в хранилище", { versionId, fileId: record.id });
      throw new BusinessStorageError("FILE_MISSING", "Исходный файл версии не найден", 404);
    }
    const content = readFileSync(filePath);
    if (sha256(content) !== record.checksum_sha256) {
      logger?.error("original_file_integrity_failed", "Контрольная сумма исходного файла не совпала", { versionId, fileId: record.id });
      throw new BusinessStorageError("INTEGRITY_FAILED", "Не удалось подтвердить целостность исходного файла", 500);
    }
    logger?.info("original_file_read", "Исходный файл выдан", { versionId, fileId: record.id, userId: requester.userId });
    return { ...record, content, unverifiedFields: JSON.parse(record.unverified_fields_json) };
  }

  function getSummary(requester) {
    if (requester.role !== "HR") throw new BusinessStorageError("ACCESS_DENIED", "Хранилище доступно только HR", 403);
    const counts = Object.fromEntries(["uploads", "upload_versions", "original_files", "metric_values", "vacancy_snapshots", "plans"].map((table) => [table, database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count]));
    const versions = database.prepare(`
      SELECT v.id, v.upload_id, v.version_number, v.correction_reason, v.created_at, u.source_type, u.is_synthetic,
             u.periods_json, u.unverified_fields_json, f.original_filename, f.size_bytes
      FROM upload_versions v JOIN uploads u ON u.id = v.upload_id
      JOIN original_files f ON f.version_id = v.id
      ORDER BY v.created_at DESC, v.id
    `).all().map((row) => ({ ...row, periods: JSON.parse(row.periods_json), unverifiedFields: JSON.parse(row.unverified_fields_json) }));
    return { counts, versions };
  }

  function verifyIntegrity() {
    const files = database.prepare("SELECT version_id, storage_key, checksum_sha256 FROM original_files").all();
    for (const file of files) {
      const filePath = storagePath(file.storage_key);
      if (!existsSync(filePath) || sha256(readFileSync(filePath)) !== file.checksum_sha256) {
        throw new BusinessStorageError("INTEGRITY_FAILED", "Проверка целостности файлов не пройдена", 500);
      }
    }
    return { checkedFiles: files.length };
  }

  function getImportMapping(sourceType) {
    return Object.fromEntries(database.prepare("SELECT source_header, target_field FROM import_mappings WHERE source_type = ?").all(sourceType).map((row) => [row.source_header, row.target_field]));
  }

  function saveImportMapping(sourceType, mapping, userId) {
    const statement = database.prepare(`INSERT INTO import_mappings (source_type, source_header, target_field, updated_by, updated_at)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(source_type, source_header) DO UPDATE SET target_field = excluded.target_field, updated_by = excluded.updated_by, updated_at = excluded.updated_at`);
    database.exec("BEGIN IMMEDIATE");
    try { for (const [source, target] of Object.entries(mapping)) statement.run(sourceType, source, target, userId, now().toISOString()); database.exec("COMMIT"); }
    catch (error) { database.exec("ROLLBACK"); throw error; }
  }

  function classifyMetrics(metrics) {
    const lookup = database.prepare(`SELECT m.value, m.unit, v.upload_id, v.version_number FROM metric_values m JOIN upload_versions v ON v.id = m.version_id
      WHERE m.scope_code = ? AND m.metric_code = ? AND m.period_type = ? AND m.period_id = ? ORDER BY v.created_at DESC, v.version_number DESC LIMIT 1`);
    const details = metrics.map((metric) => {
      const current = lookup.get(metric.scopeCode, metric.metricCode, metric.periodType, metric.periodId);
      const state = !current ? "ADDED" : current.value === metric.value && current.unit === metric.unit ? "SKIPPED" : "UPDATED";
      return { ...metric, state, previousValue: current?.value ?? null, previousUploadId: current?.upload_id ?? null };
    });
    return { details, added: details.filter((item) => item.state === "ADDED").length, updated: details.filter((item) => item.state === "UPDATED").length, skipped: details.filter((item) => item.state === "SKIPPED").length };
  }

  function ensureSyntheticSeed() {
    const unverifiedFields = ["real_headers", "company_scope_code", "growth_unit", "percent_representation", "staffing_periodicity", "vacancy_statuses"];
    if (!database.prepare("SELECT 1 FROM upload_versions WHERE id = ?").get("seed-movement-2026-08-v1")) {
      const payload = { synthetic: true, source: "movement", period: "2026-08", department: "A", note: "Структура полей требует сверки с обезличенным Excel" };
      createUploadVersion({
        uploadId: "seed-movement-2026-08",
        versionId: "seed-movement-2026-08-v1",
        fileId: "seed-movement-file-v1",
        sourceType: "movement",
        originalFilename: "synthetic-movement-2026-08.json",
        content: Buffer.from(JSON.stringify(payload, null, 2), "utf8"),
        periods: ["2026-08"],
        isSynthetic: true,
        unverifiedFields,
        createdBy: "test-hr",
        metrics: [
          { scopeCode: "A", metricCode: "headcount", periodType: "MONTH", periodId: "2026-08", value: 48, unit: "people" },
          { scopeCode: "A", metricCode: "hires", periodType: "MONTH", periodId: "2026-08", value: 5, unit: "people" },
          { scopeCode: "A", metricCode: "dismissals", periodType: "MONTH", periodId: "2026-08", value: 3, unit: "people" },
          { scopeCode: "A", metricCode: "turnover", periodType: "MONTH", periodId: "2026-08", value: 12, unit: "percent" },
          { scopeCode: "A", metricCode: "growth", periodType: "MONTH", periodId: "2026-08", value: 2, unit: "unverified" }
        ]
      });
    }
    if (!database.prepare("SELECT 1 FROM upload_versions WHERE id = ?").get("seed-vacancies-2026-08-v1")) {
      const payload = { synthetic: true, source: "vacancy_registry", period: "2026-08", vacancies: 1 };
      createUploadVersion({
        uploadId: "seed-vacancies-2026-08",
        versionId: "seed-vacancies-2026-08-v1",
        fileId: "seed-vacancies-file-v1",
        sourceType: "vacancy_registry",
        originalFilename: "synthetic-vacancies-2026-08.json",
        content: Buffer.from(JSON.stringify(payload, null, 2), "utf8"),
        periods: ["2026-08"],
        isSynthetic: true,
        unverifiedFields,
        createdBy: "test-hr",
        vacancies: [{ vacancyId: "SYN-001", departmentCode: "A", snapshotMonth: "2026-08", openedOn: "2026-08-01", plannedCloseOn: "2026-08-31", status: "synthetic-open" }]
      });
    }
    if (!database.prepare("SELECT 1 FROM upload_versions WHERE id = ?").get("seed-cross-role-2026-v1")) {
      const metrics = [];
      const rows = [
        ["A", "2026-08", 48, 5, 3, 12, 2, 96, 5], ["A", "2026-09", 50, 4, 2, 15, 4, 97, 4],
        ["B", "2026-08", 29, 1, 2, 6.8, -1, 94, 3], ["B", "2026-09", 30, 3, 2, 6.5, 0, 95, 2],
        ["COMPANY", "2026-08", 77, 6, 5, 10, 1, 95, 8], ["COMPANY", "2026-09", 80, 7, 4, 12, 4, 96, 6]
      ];
      const definitions = [["headcount", 2, "people"], ["hires", 3, "people"], ["dismissals", 4, "people"], ["turnover", 5, "percent"], ["growth", 6, "people"], ["staffing", 7, "percent"], ["vacancies", 8, "count"]];
      for (const row of rows) for (const [metricCode, index, unit] of definitions) metrics.push({ scopeCode: row[0], metricCode, periodType: "MONTH", periodId: row[1], value: row[index], unit });
      createUploadVersion({
        uploadId: "seed-cross-role-2026", versionId: "seed-cross-role-2026-v1", fileId: "seed-cross-role-file-v1",
        sourceType: "movement", originalFilename: "synthetic-cross-role-2026.json",
        content: Buffer.from(JSON.stringify({ synthetic: true, rows, growthMeaning: "change_from_year_start" }, null, 2)),
        periods: ["2026-08", "2026-09"], isSynthetic: true, unverifiedFields, createdBy: "test-hr", metrics
      });
    }
    if (!database.prepare("SELECT 1 FROM upload_versions WHERE id = ?").get("seed-vacancies-2026-09-v1")) {
      createUploadVersion({
        uploadId: "seed-vacancies-2026-09", versionId: "seed-vacancies-2026-09-v1", fileId: "seed-vacancies-file-2026-09",
        sourceType: "vacancy_registry", originalFilename: "synthetic-vacancies-2026-09.json",
        content: Buffer.from(JSON.stringify({ synthetic: true, period: "2026-09", vacancy: "SYN-001", status: "closed" })),
        periods: ["2026-09"], isSynthetic: true, unverifiedFields, createdBy: "test-hr",
        vacancies: [{ vacancyId: "SYN-001", departmentCode: "A", snapshotMonth: "2026-09", openedOn: "2026-08-01", plannedCloseOn: "2026-08-31", actualCloseOn: "2026-09-05", status: "synthetic-closed" }]
      });
    }
    if (!database.prepare("SELECT 1 FROM upload_versions WHERE id = ?").get("seed-manager-history-v1")) {
      const metrics = [];
      const definitions = [["headcount", 2, "people"], ["hires", 3, "people"], ["dismissals", 4, "people"], ["turnover", 5, "percent"], ["growth", 6, "people"], ["staffing", 7, "percent"]];
      const monthlyRows = [["A", "2025-09", 46, 3, 4, 14, -2, 95]];
      const yearlyRows = [["A", "2025", 46, 38, 40, 48, -2, 95], ["A", "2026", 50, 42, 36, 45, 4, 97]];
      for (const row of monthlyRows) for (const [metricCode, index, unit] of definitions) metrics.push({ scopeCode: row[0], metricCode, periodType: "MONTH", periodId: row[1], value: row[index], unit });
      metrics.push({ scopeCode: "A", metricCode: "vacancies", periodType: "MONTH", periodId: "2025-09", value: 6, unit: "count" });
      metrics.push({ scopeCode: "A", metricCode: "growth", periodType: "MONTH", periodId: "2026-07", value: 0, unit: "people" });
      metrics.push({ scopeCode: "A", metricCode: "vacancies", periodType: "MONTH", periodId: "2026-07", value: 5, unit: "count" });
      for (const row of yearlyRows) for (const [metricCode, index, unit] of definitions) metrics.push({ scopeCode: row[0], metricCode, periodType: "YEAR", periodId: row[1], value: row[index], unit });
      createUploadVersion({
        uploadId: "seed-manager-history", versionId: "seed-manager-history-v1", fileId: "seed-manager-history-file-v1",
        sourceType: "movement", originalFilename: "synthetic-manager-history.json",
        content: Buffer.from(JSON.stringify({ synthetic: true, monthlyRows, yearlyRows, zeroAndMissingPeriod: "2026-07" }, null, 2)),
        periods: ["2025-09", "2026-07", "2025", "2026"], isSynthetic: true, unverifiedFields, createdBy: "test-hr", metrics
      });
    }
    if (!database.prepare("SELECT 1 FROM upload_versions WHERE id = ?").get("seed-director-history-v1")) {
      const metrics = [];
      const definitions = [["headcount", 2, "people"], ["hires", 3, "people"], ["dismissals", 4, "people"], ["turnover", 5, "percent"], ["growth", 6, "people"], ["staffing", 7, "percent"]];
      const monthlyRows = [
        ["B", "2025-09", 28, 2, 3, 7.2, -2, 93, 3],
        ["COMPANY", "2025-09", 74, 5, 7, 11, -4, 94, 9]
      ];
      const yearlyRows = [
        ["B", "2025", 28, 18, 20, 49, -2, 93], ["B", "2026", 30, 22, 19, 46, 2, 95],
        ["COMPANY", "2025", 74, 56, 60, 49, -4, 94], ["COMPANY", "2026", 80, 64, 55, 45, 6, 96]
      ];
      for (const row of monthlyRows) {
        for (const [metricCode, index, unit] of definitions) metrics.push({ scopeCode: row[0], metricCode, periodType: "MONTH", periodId: row[1], value: row[index], unit });
        metrics.push({ scopeCode: row[0], metricCode: "vacancies", periodType: "MONTH", periodId: row[1], value: row[8], unit: "count" });
      }
      for (const row of yearlyRows) for (const [metricCode, index, unit] of definitions) metrics.push({ scopeCode: row[0], metricCode, periodType: "YEAR", periodId: row[1], value: row[index], unit });
      createUploadVersion({
        uploadId: "seed-director-history", versionId: "seed-director-history-v1", fileId: "seed-director-history-file-v1",
        sourceType: "movement", originalFilename: "synthetic-director-history.json",
        content: Buffer.from(JSON.stringify({ synthetic: true, readyCompanySummary: true, monthlyRows, yearlyRows }, null, 2)),
        periods: ["2025-09", "2025", "2026"], isSynthetic: true, unverifiedFields, createdBy: "test-hr", metrics
      });
    }
    database.prepare(`
      INSERT OR IGNORE INTO plans (id, department_code, month, planned_headcount, state, version, author_id, updated_at)
      VALUES ('seed-plan-a-2026-09', 'A', '2026-09', 50, 'PENDING_CONFIRMATION', 1, 'test-manager-a', ?)
    `).run(now().toISOString());
    database.prepare(`INSERT OR IGNORE INTO plans (id, department_code, month, planned_headcount, state, version, author_id, updated_at)
      VALUES ('seed-plan-a-2026-12', 'A', '2026-12', 52, 'PENDING_CONFIRMATION', 1, 'test-manager-a', ?)`)
      .run(now().toISOString());
    database.prepare(`INSERT OR IGNORE INTO plans (id, department_code, month, planned_headcount, state, version, author_id, updated_at)
      VALUES ('seed-plan-b-2026-12', 'B', '2026-12', 32, 'PENDING_CONFIRMATION', 1, 'test-manager-b', ?)`)
      .run(now().toISOString());
  }

  return { createUploadVersion, readOriginal, getSummary, verifyIntegrity, ensureSyntheticSeed, storagePath, getImportMapping, saveImportMapping, classifyMetrics };
}
