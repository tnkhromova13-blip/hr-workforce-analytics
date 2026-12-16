import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { extname, isAbsolute, relative, resolve, sep } from "node:path";
import { createBusinessAudit } from "./audit.js";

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
  const businessAudit = createBusinessAudit(database, { now });

  function storagePath(storageKey) {
    const candidate = resolve(root, storageKey);
    const difference = relative(root, candidate);
    if (!difference || difference.startsWith(`..${sep}`) || difference === ".." || isAbsolute(difference)) {
      throw new BusinessStorageError("STORAGE_BOUNDARY", "Файл находится за пределами хранилища", 403);
    }
    return candidate;
  }

  function requireHr(requester) {
    if (requester.role !== "HR") throw new BusinessStorageError("ACCESS_DENIED", "Управление сроками хранения доступно только HR", 403);
  }

  function publishedRetentionMonths() {
    return Number(database.prepare("SELECT value FROM business_settings WHERE key = 'published_retention_months'").get()?.value || 36);
  }

  function retentionCutoff(months) {
    const cutoff = new Date(now());
    cutoff.setUTCMonth(cutoff.getUTCMonth() - months);
    return cutoff;
  }

  function periodExpired(period, cutoff) {
    if (/^\d{4}-\d{2}$/u.test(period)) {
      const [year, month] = period.split("-").map(Number);
      return new Date(Date.UTC(year, month, 0, 23, 59, 59, 999)) < cutoff;
    }
    if (/^\d{4}$/u.test(period)) return new Date(Date.UTC(Number(period), 11, 31, 23, 59, 59, 999)) < cutoff;
    return false;
  }

  function retentionOverview() {
    const months = publishedRetentionMonths();
    const cutoff = retentionCutoff(months);
    const latestMonth = database.prepare("SELECT MAX(period_id) AS value FROM metric_values WHERE period_type = 'MONTH'").get().value;
    const latestYear = database.prepare("SELECT MAX(period_id) AS value FROM metric_values WHERE period_type = 'YEAR'").get().value;
    const uploadRows = database.prepare(`SELECT v.id, v.upload_id, v.version_number, v.created_at, u.source_type, u.periods_json,
        f.storage_key, f.original_filename, f.size_bytes,
        (SELECT COUNT(*) FROM metric_values m WHERE m.version_id = v.id) AS metric_count,
        (SELECT COUNT(*) FROM vacancy_snapshots s WHERE s.version_id = v.id) AS vacancy_count
      FROM upload_versions v JOIN uploads u ON u.id = v.upload_id JOIN original_files f ON f.version_id = v.id
      ORDER BY v.upload_id, v.version_number, v.created_at, v.id`).all();
    const uploadsById = new Map();
    for (const row of uploadRows) {
      const periods = JSON.parse(row.periods_json);
      const current = uploadsById.get(row.upload_id) || {
        kind: "UPLOAD", id: row.upload_id, uploadId: row.upload_id, sourceType: row.source_type,
        originalFilename: row.original_filename, originalFilenames: [], versions: [], periods,
        sizeBytes: 0, metricCount: 0, vacancyCount: 0, rowCount: 0, createdAt: row.created_at
      };
      current.originalFilenames.push(row.original_filename);
      current.versions.push({ id: row.id, versionNumber: row.version_number, originalFilename: row.original_filename, createdAt: row.created_at });
      current.sizeBytes += row.size_bytes;
      current.metricCount += row.metric_count;
      current.vacancyCount += row.vacancy_count;
      current.rowCount += row.metric_count + row.vacancy_count;
      uploadsById.set(row.upload_id, current);
    }
    const uploadCandidates = [...uploadsById.values()].filter((item) => {
      const protectedLatest = item.periods.includes(latestMonth) || item.periods.includes(latestYear);
      return item.periods.length && !protectedLatest && item.periods.every((period) => periodExpired(period, cutoff));
    });
    const latestTerminationYear = database.prepare("SELECT MAX(reporting_year) AS value FROM termination_reason_imports").get().value;
    const terminationCandidates = database.prepare(`SELECT id, original_filename, size_bytes, reporting_year, row_count, created_at
      FROM termination_reason_imports ORDER BY created_at, id`).all().flatMap((row) => {
        if (row.reporting_year === latestTerminationYear || !periodExpired(row.reporting_year, cutoff)) return [];
        return [{
          kind: "TERMINATION_IMPORT", id: row.id, sourceType: "termination_reasons",
          originalFilename: row.original_filename, sizeBytes: row.size_bytes, periods: [row.reporting_year],
          metricCount: 0, vacancyCount: 0, rowCount: row.row_count, createdAt: row.created_at
        }];
      });
    return { months, cutoff: cutoff.toISOString(), candidates: [...uploadCandidates, ...terminationCandidates] };
  }

  function getRetentionOverview(requester) {
    requireHr(requester);
    return retentionOverview();
  }

  function setPublishedRetentionMonths(months, requester) {
    requireHr(requester);
    if (!Number.isInteger(months) || months < 12 || months > 120) throw new BusinessStorageError("INVALID_RETENTION", "Укажите срок от 12 до 120 месяцев");
    const oldValue = publishedRetentionMonths();
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("UPDATE business_settings SET value = ?, updated_by = ?, updated_at = ? WHERE key = 'published_retention_months'")
        .run(String(months), requester.userId, now().toISOString());
      businessAudit.appendInTransaction({
        actorId: requester.userId,
        action: "RETENTION_SETTING_UPDATED",
        targetType: "BUSINESS_SETTING",
        targetId: "published_retention_months",
        details: { setting: "published_retention_months", oldValue, newValue: months }
      });
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    return getRetentionOverview(requester);
  }

  function finishPendingFileDeletion(id) {
    const pending = database.prepare("SELECT storage_key FROM pending_file_deletions WHERE id = ?").get(id);
    if (!pending) return true;
    const pendingPath = storagePath(pending.storage_key);
    try {
      rmSync(pendingPath, { force: true });
      database.prepare("DELETE FROM pending_file_deletions WHERE id = ?").run(id);
      return true;
    } catch (error) {
      logger?.error("retention_file_cleanup_failed", "Не удалось завершить удаление исходного файла", { errorName: error.name, errorCode: error.code });
      return false;
    }
  }

  function cleanupPendingFileDeletions() {
    const pending = database.prepare("SELECT id FROM pending_file_deletions ORDER BY created_at, id").all();
    let removedCount = 0;
    for (const item of pending) if (finishPendingFileDeletion(item.id)) removedCount += 1;
    return { removedCount, pendingCount: pending.length - removedCount };
  }

  function deleteRetentionCandidate({ kind, id, confirmation }, requester) {
    requireHr(requester);
    if (confirmation !== "DELETE") throw new BusinessStorageError("CONFIRMATION_REQUIRED", "Подтвердите удаление опубликованных данных", 409);
    const candidate = retentionOverview().candidates.find((item) => item.kind === kind && item.id === id);
    if (!candidate) throw new BusinessStorageError("NOT_RETENTION_CANDIDATE", "Эти данные нельзя удалить: срок ещё не истёк либо это последний опубликованный период", 409);
    const fileRecords = kind === "UPLOAD"
      ? database.prepare(`SELECT f.storage_key FROM original_files f
          JOIN upload_versions v ON v.id = f.version_id WHERE v.upload_id = ? ORDER BY v.version_number, v.id`).all(id)
      : [database.prepare("SELECT storage_key FROM termination_reason_imports WHERE id = ?").get(id)].filter(Boolean);
    if (!fileRecords.length || (kind === "UPLOAD" && fileRecords.length !== candidate.versions.length) || fileRecords.some((item) => !item.storage_key)) {
      throw new BusinessStorageError("FILE_MISSING", "Не все исходные файлы набора найдены. Удаление отменено", 404);
    }
    const pendingFiles = fileRecords.map((fileRecord) => {
      const originalPath = storagePath(fileRecord.storage_key);
      const deletionId = randomUUID();
      const deletionKey = `pending-delete/${deletionId}${extname(originalPath) || ".bin"}`;
      return { deletionId, deletionKey, deletionPath: storagePath(deletionKey), originalPath };
    });
    if (pendingFiles.some((item) => !existsSync(item.originalPath))) {
      throw new BusinessStorageError("FILE_MISSING", "Не все исходные файлы набора найдены. Удаление отменено", 404);
    }
    const movedFiles = [];
    try {
      for (const file of pendingFiles) {
        mkdirSync(resolve(file.deletionPath, ".."), { recursive: true });
        renameSync(file.originalPath, file.deletionPath);
        movedFiles.push(file);
      }
    } catch (error) {
      for (const file of movedFiles.reverse()) if (existsSync(file.deletionPath)) renameSync(file.deletionPath, file.originalPath);
      throw error;
    }
    let transactionStarted = false;
    try {
      database.exec("BEGIN IMMEDIATE");
      transactionStarted = true;
      if (kind === "UPLOAD") {
        database.prepare("DELETE FROM metric_values WHERE version_id IN (SELECT id FROM upload_versions WHERE upload_id = ?)").run(id);
        database.prepare("DELETE FROM vacancy_snapshots WHERE version_id IN (SELECT id FROM upload_versions WHERE upload_id = ?)").run(id);
        database.prepare("DELETE FROM original_files WHERE version_id IN (SELECT id FROM upload_versions WHERE upload_id = ?)").run(id);
        database.prepare("DELETE FROM upload_versions WHERE upload_id = ?").run(id);
        database.prepare("DELETE FROM uploads WHERE id = ?").run(id);
      } else {
        database.prepare("DELETE FROM termination_reasons WHERE import_id = ?").run(id);
        database.prepare("DELETE FROM termination_reason_imports WHERE id = ?").run(id);
      }
      const insertPending = database.prepare("INSERT INTO pending_file_deletions (id, storage_key, created_at) VALUES (?, ?, ?)");
      for (const file of pendingFiles) insertPending.run(file.deletionId, file.deletionKey, now().toISOString());
      businessAudit.appendInTransaction({
        actorId: requester.userId,
        action: "PUBLISHED_DATA_DELETED",
        targetType: kind,
        targetId: id,
        details: { sourceType: candidate.sourceType, rowCount: candidate.rowCount, sizeBytes: candidate.sizeBytes, versionCount: candidate.versions?.length || 1 }
      });
      database.exec("COMMIT");
      transactionStarted = false;
    } catch (error) {
      if (transactionStarted) {
        try { database.exec("ROLLBACK"); } catch {}
      }
      for (const file of [...pendingFiles].reverse()) if (existsSync(file.deletionPath)) renameSync(file.deletionPath, file.originalPath);
      throw error;
    }
    const fileRemoved = pendingFiles.map((file) => finishPendingFileDeletion(file.deletionId)).every(Boolean);
    return { ...candidate, fileRemoved };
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

      if ((input.departments || []).length) database.prepare("UPDATE departments SET active = 0 WHERE code <> 'COMPANY'").run();
      const saveDepartment = database.prepare(`INSERT INTO departments (code, name, active)
        VALUES (?, ?, 1) ON CONFLICT(code) DO UPDATE SET name = excluded.name, active = 1`);
      for (const department of input.departments || []) {
        saveDepartment.run(department.code, department.name);
      }

      const insertMetric = database.prepare(`
        INSERT INTO metric_values (id, version_id, scope_code, metric_code, period_type, period_id, value, unit, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const metric of input.metrics || []) {
        insertMetric.run(randomUUID(), versionId, metric.scopeCode, metric.metricCode, metric.periodType, metric.periodId, metric.value, metric.unit, createdAt);
      }
      const insertVacancy = database.prepare(`
        INSERT INTO vacancy_snapshots (id, version_id, vacancy_id, title, department_code, snapshot_month, opened_on, planned_close_on, actual_close_on, status, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const vacancy of input.vacancies || []) {
        insertVacancy.run(randomUUID(), versionId, vacancy.vacancyId, vacancy.title || null, vacancy.departmentCode, vacancy.snapshotMonth, vacancy.openedOn, vacancy.plannedCloseOn, vacancy.actualCloseOn || null, vacancy.status, createdAt);
      }
      businessAudit.appendInTransaction({
        actorId: input.createdBy,
        action: "DATA_PUBLISHED",
        targetType: "UPLOAD_VERSION",
        targetId: versionId,
        details: { sourceType: input.sourceType, uploadId, sizeBytes: input.content.length, correction: Boolean(existingUpload) }
      });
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
    businessAudit.record({ actorId: requester.userId, action: "ORIGINAL_DOWNLOADED", targetType: "UPLOAD_VERSION", targetId: versionId, details: { sourceType: record.source_type, sizeBytes: content.length } });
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
    const terminationImports = database.prepare(`
      SELECT id, original_filename, size_bytes, reporting_year, row_count, created_at,
             CASE WHEN storage_key IS NULL THEN 0 ELSE 1 END AS original_available
      FROM termination_reason_imports
      ORDER BY created_at DESC, id
    `).all();
    const audit = businessAudit.list(requester);
    const retention = getRetentionOverview(requester);
    return { counts, versions, terminationImports, audit, retention };
  }

  function verifyIntegrity() {
    const files = database.prepare("SELECT version_id, storage_key, checksum_sha256 FROM original_files").all();
    for (const file of files) {
      const filePath = storagePath(file.storage_key);
      if (!existsSync(filePath) || sha256(readFileSync(filePath)) !== file.checksum_sha256) {
        throw new BusinessStorageError("INTEGRITY_FAILED", "Проверка целостности файлов не пройдена", 500);
      }
    }
    const terminationFiles = database.prepare("SELECT id, storage_key, checksum_sha256 FROM termination_reason_imports WHERE storage_key IS NOT NULL").all();
    for (const file of terminationFiles) {
      const filePath = storagePath(file.storage_key);
      if (!existsSync(filePath) || sha256(readFileSync(filePath)) !== file.checksum_sha256) {
        throw new BusinessStorageError("INTEGRITY_FAILED", "Проверка целостности файлов не пройдена", 500);
      }
    }
    const auditIntegrity = businessAudit.verify();
    return { checkedFiles: files.length + terminationFiles.length, checkedAuditEntries: auditIntegrity.checkedEntries };
  }

  function readTerminationOriginal(importId, requester) {
    if (requester.role !== "HR") {
      logger?.warning("termination_original_access_denied", "Отказ в выдаче файла причин увольнений", { importId, userId: requester.userId, role: requester.role });
      throw new BusinessStorageError("ACCESS_DENIED", "Исходный файл доступен только HR", 403);
    }
    const record = database.prepare("SELECT * FROM termination_reason_imports WHERE id = ?").get(importId);
    if (!record) throw new BusinessStorageError("IMPORT_NOT_FOUND", "Загрузка причин увольнений не найдена", 404);
    if (!record.storage_key) throw new BusinessStorageError("ORIGINAL_NOT_STORED", "Для этой старой загрузки исходный файл не был сохранён", 404);
    const filePath = storagePath(record.storage_key);
    if (!existsSync(filePath)) {
      logger?.error("termination_original_missing", "Исходный файл причин увольнений отсутствует", { importId });
      throw new BusinessStorageError("FILE_MISSING", "Исходный файл причин увольнений не найден", 404);
    }
    const content = readFileSync(filePath);
    if (sha256(content) !== record.checksum_sha256) {
      logger?.error("termination_original_integrity_failed", "Контрольная сумма файла причин увольнений не совпала", { importId });
      throw new BusinessStorageError("INTEGRITY_FAILED", "Не удалось подтвердить целостность исходного файла", 500);
    }
    businessAudit.record({ actorId: requester.userId, action: "TERMINATION_ORIGINAL_DOWNLOADED", targetType: "TERMINATION_IMPORT", targetId: importId, details: { reportingYear: record.reporting_year, sizeBytes: content.length } });
    logger?.info("termination_original_read", "Исходный файл причин увольнений выдан", { importId, userId: requester.userId });
    return { ...record, content };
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
    const lookup = database.prepare(`SELECT m.value, m.unit, v.upload_id, v.version_number FROM metric_values m
      JOIN upload_versions v ON v.id = m.version_id JOIN uploads u ON u.id = v.upload_id
      WHERE m.scope_code = ? AND m.metric_code = ? AND m.period_type = ? AND m.period_id = ? AND u.is_synthetic = 0
      ORDER BY v.created_at DESC, v.version_number DESC LIMIT 1`);
    const details = metrics.map((metric) => {
      const current = lookup.get(metric.scopeCode, metric.metricCode, metric.periodType, metric.periodId);
      const state = !current ? "ADDED" : current.value === metric.value && current.unit === metric.unit ? "SKIPPED" : "UPDATED";
      return { ...metric, state, previousValue: current?.value ?? null, previousUploadId: current?.upload_id ?? null };
    });
    return { details, added: details.filter((item) => item.state === "ADDED").length, updated: details.filter((item) => item.state === "UPDATED").length, skipped: details.filter((item) => item.state === "SKIPPED").length };
  }

  function classifyVacancies(vacancies, snapshotMonths = []) {
    const details = [];
    let removed = 0;
    let suggestedUploadId = null;
    const months = [...new Set([...snapshotMonths, ...vacancies.map((item) => item.snapshotMonth)])];
    for (const month of months) {
      const latest = database.prepare(`SELECT s.version_id, v.upload_id FROM vacancy_snapshots s
        JOIN upload_versions v ON v.id = s.version_id JOIN uploads u ON u.id = v.upload_id WHERE s.snapshot_month = ? AND u.is_synthetic = 0
        ORDER BY v.created_at DESC, v.version_number DESC LIMIT 1`).get(month);
      const existing = latest ? database.prepare(`SELECT vacancy_id, title, department_code, opened_on, planned_close_on, actual_close_on, status
        FROM vacancy_snapshots WHERE version_id = ? AND snapshot_month = ?`).all(latest.version_id, month) : [];
      const current = new Map(existing.map((item) => [item.vacancy_id, item]));
      const incoming = vacancies.filter((item) => item.snapshotMonth === month);
      const incomingKeys = new Set(incoming.map((item) => item.vacancyId));
      for (const item of incoming) {
        const previous = current.get(item.vacancyId);
        const same = previous && (previous.title || null) === (item.title || null) && previous.department_code === item.departmentCode && previous.opened_on === item.openedOn
          && previous.planned_close_on === item.plannedCloseOn && (previous.actual_close_on || null) === (item.actualCloseOn || null) && previous.status === item.status;
        const state = !previous ? "ADDED" : same ? "SKIPPED" : "UPDATED";
        details.push({ ...item, state, previousUploadId: previous ? latest.upload_id : null });
        if (state === "UPDATED" && !suggestedUploadId) suggestedUploadId = latest.upload_id;
      }
      const removedForMonth = existing.filter((item) => !incomingKeys.has(item.vacancy_id)).length;
      removed += removedForMonth;
      if (removedForMonth && !suggestedUploadId) suggestedUploadId = latest.upload_id;
    }
    return {
      details,
      added: details.filter((item) => item.state === "ADDED").length,
      updated: details.filter((item) => item.state === "UPDATED").length + removed,
      skipped: details.filter((item) => item.state === "SKIPPED").length,
      removed,
      suggestedUploadId
    };
  }

  function classifyTerminationReasons({ content, year, rowCount }) {
    const checksum = sha256(content);
    const identical = database.prepare("SELECT id, row_count FROM termination_reason_imports WHERE checksum_sha256 = ?").get(checksum);
    if (identical) return { state: "SKIPPED", importId: identical.id, rowCount: identical.row_count, checksum };
    const current = database.prepare("SELECT id, row_count FROM termination_reason_imports WHERE reporting_year = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(String(year));
    return current
      ? { state: "UPDATED", importId: current.id, rowCount: Number(rowCount), previousRowCount: current.row_count, checksum }
      : { state: "ADDED", importId: null, rowCount: Number(rowCount), checksum };
  }

  function importTerminationReasons({ filename, content, year, records, createdBy, replacesImportId = null, correctionReason = "" }) {
    if (!Buffer.isBuffer(content) || content.length === 0) throw new BusinessStorageError("EMPTY_FILE", "Файл причин увольнений пуст");
    if (content.length > maxFileBytes) throw new BusinessStorageError("FILE_TOO_LARGE", "Файл причин увольнений превышает допустимый размер", 413);
    if (!Array.isArray(records) || !records.length) throw new BusinessStorageError("NO_DATA", "В файле нет причин увольнений");
    const checksum = sha256(content);
    const existing = database.prepare("SELECT id, row_count FROM termination_reason_imports WHERE checksum_sha256 = ?").get(checksum);
    if (existing) {
      logger?.info("termination_reasons_import_skipped", "Файл причин увольнений уже загружен", { importId: existing.id, rowCount: existing.row_count });
      return { importId: existing.id, rowCount: existing.row_count, checksum, skipped: true };
    }
    const current = database.prepare("SELECT id FROM termination_reason_imports WHERE reporting_year = ? ORDER BY created_at DESC, id DESC LIMIT 1").get(String(year));
    if (current && replacesImportId !== current.id) throw new BusinessStorageError("CORRECTION_REQUIRED", "Подтвердите замену данных причин увольнений за существующий год", 409);
    if (current && !String(correctionReason).trim()) throw new BusinessStorageError("CORRECTION_REASON_REQUIRED", "Для замены укажите причину", 409);
    const importId = randomUUID();
    const createdAt = now().toISOString();
    const originalFilename = String(filename || "Причины увольнения.xlsx");
    const extension = /^\.[a-z0-9]{1,10}$/u.test(extname(originalFilename).toLowerCase())
      ? extname(originalFilename).toLowerCase()
      : ".bin";
    const storageKey = `termination/${importId}${extension}`;
    const finalPath = storagePath(storageKey);
    const temporaryPath = `${finalPath}.tmp-${randomUUID()}`;
    mkdirSync(resolve(finalPath, ".."), { recursive: true });
    writeFileSync(temporaryPath, content, { flag: "wx" });
    const insert = database.prepare(`INSERT INTO termination_reasons
      (id, import_id, source_row, period_id, department_code, tenure_group, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
    let transactionStarted = false;
    let finalCreated = false;
    try {
      database.exec("BEGIN IMMEDIATE");
      transactionStarted = true;
      const departmentNames = new Map([
        ["CENTRAL_WAREHOUSE", "ЦС"], ["REGIONAL_WAREHOUSES", "Региональные склады"],
        ["SALES", "Продажи"], ["OFFICE", "Офис"]
      ]);
      const upsertDepartment = database.prepare("INSERT INTO departments (code, name, active) VALUES (?, ?, 1) ON CONFLICT(code) DO UPDATE SET name = excluded.name, active = 1");
      for (const code of new Set(records.map((item) => item.departmentCode))) {
        if (departmentNames.has(code)) upsertDepartment.run(code, departmentNames.get(code));
      }
      database.prepare(`INSERT INTO termination_reason_imports
        (id, checksum_sha256, storage_key, original_filename, size_bytes, reporting_year, row_count, created_by, created_at, replaces_import_id, correction_reason)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(importId, checksum, storageKey, originalFilename, content.length, String(year), records.length, createdBy, createdAt, current?.id || null, current ? String(correctionReason).trim() : null);
      for (const record of records) insert.run(randomUUID(), importId, record.sourceRow, record.periodId, record.departmentCode, record.tenureGroup, record.reason, createdAt);
      businessAudit.appendInTransaction({
        actorId: createdBy,
        action: "TERMINATION_DATA_PUBLISHED",
        targetType: "TERMINATION_IMPORT",
        targetId: importId,
        details: { reportingYear: String(year), rowCount: records.length, sizeBytes: content.length, correction: Boolean(current) }
      });
      renameSync(temporaryPath, finalPath);
      finalCreated = true;
      database.exec("COMMIT");
      transactionStarted = false;
    } catch (error) {
      if (transactionStarted) {
        try { database.exec("ROLLBACK"); } catch {}
      }
      rmSync(temporaryPath, { force: true });
      if (finalCreated) rmSync(finalPath, { force: true });
      logger?.error("termination_reasons_import_failed", "Не удалось сохранить причины увольнений", { importId, errorName: error.name, errorCode: error.code });
      throw error;
    }
    logger?.info("termination_reasons_imported", "Причины увольнений сохранены", { importId, rowCount: records.length, reportingYear: String(year) });
    return { importId, rowCount: records.length, checksum, skipped: false };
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
        vacancies: [{ vacancyId: "SYN-001", title: "Синтетическая вакансия", departmentCode: "A", snapshotMonth: "2026-08", openedOn: "2026-08-01", plannedCloseOn: "2026-08-31", status: "synthetic-open" }]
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
        vacancies: [{ vacancyId: "SYN-001", title: "Синтетическая вакансия", departmentCode: "A", snapshotMonth: "2026-09", openedOn: "2026-08-01", plannedCloseOn: "2026-08-31", actualCloseOn: "2026-09-05", status: "synthetic-closed" }]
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

  function cleanupBusinessAudit() {
    return businessAudit.cleanupExpired();
  }

  function recordBusinessAudit(event) {
    return businessAudit.record(event);
  }

  return { createUploadVersion, readOriginal, readTerminationOriginal, getSummary, verifyIntegrity, cleanupBusinessAudit, recordBusinessAudit, getRetentionOverview, setPublishedRetentionMonths, deleteRetentionCandidate, cleanupPendingFileDeletions, ensureSyntheticSeed, storagePath, getImportMapping, saveImportMapping, classifyMetrics, classifyVacancies, classifyTerminationReasons, importTerminationReasons };
}
