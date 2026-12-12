import { createHash, randomUUID } from "node:crypto";
import { Worker } from "node:worker_threads";
import { DASHBOARD_SCOPES, extractDashboardWorkbook, isDashboardWorkbook } from "./dashboard-workbook.js";
import { extractTerminationReasonsWorkbook, isTerminationReasonsWorkbook } from "./termination-reasons.js";
import { parseXlsx, XlsxError } from "./xlsx.js";

const REQUIRED = ["Код подразделения", "Период", "Численность", "Приёмы", "Увольнения", "Текучесть", "Прирост"];
const ALIASES = new Map([["Ушли", "Увольнения"], ["Уволено", "Увольнения"], ["Принято", "Приёмы"]]);
const METRICS = new Map([["Численность", ["headcount", "people"]], ["Приёмы", ["hires", "people"]], ["Увольнения", ["dismissals", "people"]], ["Текучесть", ["turnover", "percent"]], ["Прирост", ["growth", "people"]], ["Укомплектованность", ["staffing", "percent"]]]);
const FIELDS = [...REQUIRED, "Укомплектованность"];
const DEPARTMENTS = new Set(["РС", "ЦС", "ОП", "BO"]);
const COMPANY_METRICS = new Set(["Численность", "Текучесть", "Прирост", "Укомплектованность"]);

export class ImportError extends Error {
  constructor(code, message, statusCode = 422, details = {}) {
    super(message);
    this.name = "ImportError";
    this.code = code;
    this.statusCode = statusCode;
    this.details = details;
  }
}

export function createImportService({
  businessStorage,
  logger,
  now = () => new Date(),
  previewTtlMs = 15 * 60 * 1000,
  jobTtlMs = 60 * 60 * 1000,
  parseTimeoutMs = 90 * 1000,
  maxQueuedJobs = 10,
  cleanupIntervalMs = 60 * 1000
}) {
  const previews = new Map();
  const drafts = new Map();
  const jobs = new Map();
  const pendingJobs = [];
  let activeJobs = 0;

  function cleanupExpired() {
    const currentTime = now().getTime();
    let removedPreviews = 0;
    let removedDrafts = 0;
    let removedJobs = 0;
    for (const [id, record] of previews) {
      if (currentTime - record.createdAt.getTime() > previewTtlMs) { previews.delete(id); removedPreviews += 1; }
    }
    for (const [id, record] of drafts) {
      if (currentTime - record.createdAt.getTime() > previewTtlMs) { drafts.delete(id); removedDrafts += 1; }
    }
    for (const [id, job] of jobs) {
      const finishedAt = job.completedAt?.getTime();
      if (finishedAt && currentTime - finishedAt > jobTtlMs) { jobs.delete(id); removedJobs += 1; }
    }
    if (removedPreviews || removedDrafts || removedJobs) {
      logger?.info("import_temporary_data_cleaned", "Просроченные данные проверки Excel удалены", { removedPreviews, removedDrafts, removedJobs });
    }
    return { removedPreviews, removedDrafts, removedJobs };
  }

  const cleanupTimer = setInterval(cleanupExpired, Math.max(1_000, cleanupIntervalMs));
  cleanupTimer.unref?.();

  function validateUpload({ content, filename }) {
    if (!Buffer.isBuffer(content) || content.length === 0) throw new ImportError("EMPTY_FILE", "Выберите файл Excel");
    if (content.length > 10 * 1024 * 1024) throw new ImportError("FILE_TOO_LARGE", "Файл превышает 10 МиБ", 413);
    if (!filename.toLowerCase().endsWith(".xlsx")) throw new ImportError("WRONG_EXTENSION", "Выберите файл с расширением .xlsx");
  }

  function parseUpload({ content, filename }) {
    validateUpload({ content, filename });
    let parsed;
    try { parsed = parseXlsx(content); } catch (error) {
      logger?.warning("import_parse_rejected", "Файл Excel отклонён", { code: error.code });
      if (error instanceof XlsxError) throw new ImportError(error.code, error.message, error.statusCode);
      if (error instanceof RangeError || error.code === "Z_DATA_ERROR" || error.code === "ERR_OUT_OF_RANGE") throw new ImportError("FAKE_FORMAT", "Структура книги Excel повреждена");
      logger?.error("import_parse_failed", "Системный сбой разбора Excel", { errorName: error.name });
      throw error;
    }
    return parsed;
  }

  function createDraft({ content, filename, period, userId, parsed }) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(period)) throw new ImportError("INVALID_PERIOD", "Укажите период в формате ГГГГ-ММ");
    if (parsed.headers.includes("Вакансии")) {
      throw new ImportError("LEGACY_VACANCIES_UNSUPPORTED", "Данные о вакансиях загрузите через лист «вакансии» утверждённой книги");
    }
    const saved = businessStorage.getImportMapping("movement");
    const suggestions = Object.fromEntries(parsed.headers.map((header) => [header, saved[header] || ALIASES.get(header) || (FIELDS.includes(header) ? header : "")]));
    const id = randomUUID();
    drafts.set(id, { id, content, filename, period, userId, parsed, createdAt: now() });
    return { id, filename, period, sheetName: parsed.sheetName, headers: parsed.headers, suggestions, required: REQUIRED, fields: FIELDS, examples: Object.fromEntries(parsed.headers.map((header, index) => [header, parsed.rows[0]?.[index] ?? ""])) };
  }

  function combinedClassification(metrics, vacancies) {
    const metricResult = businessStorage.classifyMetrics(metrics);
    const vacancyMonths = [...new Set(metrics
      .filter((item) => item.metricCode === "vacancies" && item.periodType === "MONTH")
      .map((item) => item.periodId))];
    const vacancyResult = businessStorage.classifyVacancies(vacancies, vacancyMonths);
    return {
      details: metricResult.details,
      vacancyDetails: vacancyResult.details,
      added: metricResult.added + vacancyResult.added,
      updated: metricResult.updated + vacancyResult.updated,
      skipped: metricResult.skipped + vacancyResult.skipped,
      removedVacancies: vacancyResult.removed,
      suggestedUploadId: metricResult.details.find((item) => item.state === "UPDATED" && item.previousUploadId)?.previousUploadId || vacancyResult.suggestedUploadId || null
    };
  }

  function buildDashboardPreview({ content, filename, userId, workbook }) {
    const extracted = extractDashboardWorkbook(workbook, { snapshotDate: now() });
    const classification = combinedClassification(extracted.metrics, extracted.vacancies);
    const id = randomUUID();
    const createdAt = now();
    const record = {
      id, userId, content, filename, profile: extracted.profile, period: extracted.latestMovementMonth,
      periods: extracted.periods, metrics: extracted.metrics, vacancies: extracted.vacancies,
      departments: extracted.departments,
      digest: createHash("sha256").update(content).digest("hex"), createdAt, classification,
      suggestedUploadId: classification.suggestedUploadId
    };
    previews.set(id, record);
    logger?.info("import_preview_ready", "Предпросмотр единой книги подготовлен", { previewId: id, periods: extracted.periods.length, metrics: extracted.metrics.length, vacancies: extracted.vacancies.length });
    return {
      kind: "dashboard", preview: {
        id, profile: extracted.profile, filename, period: extracted.latestMovementMonth, periods: extracted.periods,
        snapshotMonth: extracted.snapshotMonth, sheetName: extracted.sheets.join(", "), rows: extracted.rows,
        metrics: extracted.metrics.length, vacancies: extracted.vacancies.length,
        mapping: { "Годовые листы": "Движение, численность, текучесть, укомплектованность и сотрудники на ИС", "вакансии": "Реестр и количество вакансий" },
        sample: classification.details.slice(0, 10).map((item) => ({ ...item, scopeName: item.scopeCode === "COMPANY" ? "Компания" : DASHBOARD_SCOPES.find((scope) => scope.code === item.scopeCode)?.name || item.scopeCode })),
        totals: { added: classification.added, updated: classification.updated, skipped: classification.skipped },
        suggestedUploadId: classification.suggestedUploadId, createdAt: createdAt.toISOString()
      }
    };
  }

  function buildTerminationPreview({ content, filename, userId, workbook }) {
    const year = filename.match(/(?:^|\D)(20\d{2})(?:\D|$)/u)?.[1];
    if (!year) throw new ImportError("INVALID_YEAR", "Укажите год в названии файла причин увольнений, например «Причины увольнения 2027.xlsx»");
    const extracted = extractTerminationReasonsWorkbook(workbook, { year });
    const classification = businessStorage.classifyTerminationReasons({ content, year, rowCount: extracted.records.length });
    const periods = [...new Set(extracted.records.map((item) => item.periodId))].sort();
    const id = randomUUID();
    const createdAt = now();
    previews.set(id, { id, userId, content, filename, profile: "termination_reasons_v1", year, periods, records: extracted.records, createdAt, classification });
    logger?.info("termination_preview_ready", "Предпросмотр причин увольнений подготовлен", { previewId: id, year, rows: extracted.records.length });
    return { kind: "termination", preview: {
      id, profile: "termination_reasons_v1", filename, period: year, periods, sheetName: extracted.sheetName,
      rows: extracted.records.length, metrics: extracted.records.length,
      mapping: { "Причины": "Причины увольнений, группы стажа и подразделения" },
      sample: extracted.records.slice(0, 10).map((item) => ({ scopeCode: item.departmentCode, periodId: item.periodId, metricCode: item.reason, value: item.tenureGroup, unit: "" })),
      totals: {
        added: classification.state === "ADDED" ? extracted.records.length : 0,
        updated: classification.state === "UPDATED" ? extracted.records.length : 0,
        skipped: classification.state === "SKIPPED" ? extracted.records.length : 0
      }, suggestedUploadId: classification.importId, createdAt: createdAt.toISOString()
    } };
  }

  function createJobResult(input) {
    if (isDashboardWorkbook(input.parsed)) return buildDashboardPreview({ ...input, workbook: input.parsed });
    if (isTerminationReasonsWorkbook(input.parsed)) return buildTerminationPreview({ ...input, workbook: input.parsed });
    const first = input.parsed.sheets[0];
    return { kind: "legacy", draft: createDraft({ ...input, parsed: { sheetName: first.name, headers: (first.rows[0] || []).map((value) => String(value).trim()), rows: first.rows.slice(1) } }) };
  }

  function inspect({ content, filename, period, userId }) {
    cleanupExpired();
    const parsed = parseUpload({ content, filename });
    return createDraft({ content, filename, period, userId, parsed });
  }

  function parseInWorker(content) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(new URL("./worker.js", import.meta.url), { workerData: content, execArgv: [] });
      const timeout = setTimeout(() => {
        void worker.terminate();
        reject(new ImportError("PARSE_TIMEOUT", "Проверка Excel превысила 90 секунд. Уменьшите файл или проверьте его структуру", 422));
      }, parseTimeoutMs);
      worker.once("message", (message) => {
        clearTimeout(timeout);
        if (message.ok) resolve(message.parsed);
        else reject(new ImportError(message.error.code || "PARSE_FAILED", message.error.message || "Не удалось прочитать Excel", message.error.statusCode || 422));
      });
      worker.once("error", (error) => { clearTimeout(timeout); reject(error); });
      worker.once("exit", (code) => { if (code !== 0) { clearTimeout(timeout); reject(new ImportError("WORKER_EXIT", "Проверка Excel была прервана")); } });
    });
  }

  function processQueue() {
    while (activeJobs < 1 && pendingJobs.length > 0) {
      const job = pendingJobs.shift();
      activeJobs += 1;
      job.status = "PROCESSING";
      job.startedAt = now();
      logger?.info("import_check_started", "Начата проверка Excel из очереди", { jobId: job.id, queued: pendingJobs.length });
      void parseInWorker(job.content).then((parsed) => {
        job.result = createJobResult({ ...job, parsed });
        job.status = "READY";
        job.completedAt = now();
        delete job.content;
        logger?.info("import_check_ready", "Проверка Excel из очереди завершена", { jobId: job.id });
      }).catch((error) => {
        job.status = "ERROR";
        job.completedAt = now();
        job.error = { code: error.code || "PARSE_FAILED", message: error.message, statusCode: error.statusCode || 422 };
        delete job.content;
        if (error instanceof ImportError) logger?.warning("import_check_rejected", "Excel из очереди отклонён", { jobId: job.id, code: error.code });
        else logger?.error("import_check_failed", "Сбой worker проверки Excel", { jobId: job.id, errorName: error.name });
      }).finally(() => {
        activeJobs -= 1;
        processQueue();
      });
    }
  }

  function enqueueInspect({ content, filename, period, userId }) {
    cleanupExpired();
    validateUpload({ content, filename });
    if (pendingJobs.length + activeJobs >= maxQueuedJobs) {
      throw new ImportError("QUEUE_FULL", "Сейчас проверяется слишком много файлов. Повторите загрузку позже", 429);
    }
    const id = randomUUID();
    const job = { id, content, filename, period: period || "", userId, status: "QUEUED", createdAt: now() };
    jobs.set(id, job);
    pendingJobs.push(job);
    logger?.info("import_check_queued", "Excel поставлен в очередь проверки", { jobId: id, position: pendingJobs.length });
    setImmediate(processQueue);
    return { id, status: job.status, position: pendingJobs.length };
  }

  function getJob(jobId, userId) {
    cleanupExpired();
    const job = jobs.get(jobId);
    if (!job || job.userId !== userId) throw new ImportError("JOB_NOT_FOUND", "Задача проверки не найдена", 404);
    return { id: job.id, status: job.status, filename: job.filename, period: job.period, result: job.result, error: job.error, position: job.status === "QUEUED" ? pendingJobs.findIndex((item) => item.id === job.id) + 1 : 0 };
  }

  function buildPreview({ content, filename, period, userId, parsed, mapping = {} }) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(period)) throw new ImportError("INVALID_PERIOD", "Укажите период в формате ГГГГ-ММ");
    const resolved = parsed.headers.map((header) => mapping[header] || ALIASES.get(header) || header);
    if (resolved.includes("Вакансии")) {
      throw new ImportError("LEGACY_VACANCIES_UNSUPPORTED", "Данные о вакансиях загрузите через лист «вакансии» утверждённой книги");
    }
    const missing = REQUIRED.filter((header) => !resolved.includes(header));
    if (missing.length) throw new ImportError("MISSING_COLUMNS", `Не найдены обязательные столбцы: ${missing.join(", ")}`, 422, { headers: parsed.headers, missing });
    const indexes = Object.fromEntries(FIELDS.map((header) => [header, resolved.indexOf(header)]));
    const metrics = [];
    const rowErrors = [];
    const keys = new Map();
    parsed.rows.forEach((row, rowIndex) => {
      if (row.every((value) => String(value).trim() === "")) return;
      const department = String(row[indexes["Код подразделения"]] ?? "").trim();
      const rowPeriod = String(row[indexes["Период"]] ?? "").trim();
      if (!department) rowErrors.push(`Строка ${rowIndex + 2}: не указан код подразделения`);
      if (rowPeriod !== period) rowErrors.push(`Строка ${rowIndex + 2}: период ${rowPeriod || "не указан"} не совпадает с ${period}`);
      for (const [header, [metricCode, unit]] of METRICS) {
        if (indexes[header] < 0) continue;
        const raw = String(row[indexes[header]] ?? "").trim().replace(",", ".");
        if (COMPANY_METRICS.has(header) && (DEPARTMENTS.has(department) || (header === "Укомплектованность" && department !== "ТМ"))) {
          if (raw !== "") rowErrors.push(`Строка ${rowIndex + 2}: «${header}» заполняется только для ТМ`);
          continue;
        }
        if (raw === "" && !REQUIRED.includes(header)) continue;
        const value = raw === "" ? Number.NaN : Number(raw);
        if (!Number.isFinite(value)) { rowErrors.push(`Строка ${rowIndex + 2}: «${header}» должно быть числом`); continue; }
        const key = `${department}|${metricCode}|${period}`;
        if (keys.has(key)) {
          if (keys.get(key) !== value) rowErrors.push(`Строка ${rowIndex + 2}: конфликт показателя ${header} для ${department}; значения ${keys.get(key)} и ${value}`);
          continue;
        }
        keys.set(key, value);
        metrics.push({ scopeCode: department, metricCode, periodType: "MONTH", periodId: period, value, unit });
      }
    });
    if (rowErrors.length) {
      logger?.warning("import_data_rejected", "Данные Excel не прошли проверку", { errorCount: rowErrors.length });
      throw new ImportError("ROW_ERRORS", "Исправьте ошибки в строках и проверьте файл ещё раз", 422, { rowErrors: rowErrors.slice(0, 30) });
    }
    const id = randomUUID();
    const createdAt = now();
    const digest = createHash("sha256").update(content).digest("hex");
    const classification = combinedClassification(metrics, []);
    const suggestedUploadId = classification.suggestedUploadId;
    const record = { id, userId, content, filename, period, periods: [period], metrics, vacancies: [], headers: parsed.headers, mapping: Object.fromEntries(parsed.headers.map((header, index) => [header, resolved[index]])), digest, createdAt, classification, suggestedUploadId };
    previews.set(id, record);
    logger?.info("import_preview_ready", "Предпросмотр Excel подготовлен", { previewId: id, rows: parsed.rows.length, metrics: metrics.length });
    return { id, filename, period, sheetName: parsed.sheetName, rows: parsed.rows.length, metrics: metrics.length, headers: parsed.headers, mapping: record.mapping, sample: classification.details.slice(0, 10), totals: { added: classification.added, updated: classification.updated, skipped: classification.skipped }, suggestedUploadId, createdAt: createdAt.toISOString() };
  }

  function preview({ content, filename, period, userId, mapping = {} }) {
    cleanupExpired();
    const parsed = parseUpload({ content, filename });
    return buildPreview({ content, filename, period, userId, parsed, mapping });
  }

  function previewDraft({ draftId, userId, mapping }) {
    cleanupExpired();
    const draft = drafts.get(draftId);
    if (!draft || draft.userId !== userId || now().getTime() - draft.createdAt.getTime() > previewTtlMs) throw new ImportError("STALE_DRAFT", "Файл нужно выбрать ещё раз", 409);
    const result = buildPreview({ ...draft, mapping });
    drafts.delete(draftId);
    return result;
  }

  function publish({ previewId, userId, uploadId = null, correctionReason = "" }) {
    cleanupExpired();
    const record = previews.get(previewId);
    if (!record || record.userId !== userId || now().getTime() - record.createdAt.getTime() > previewTtlMs) {
      previews.delete(previewId);
      logger?.warning("stale_import_preview", "Отклонена публикация устаревшего предпросмотра", { previewId, userId });
      throw new ImportError("STALE_PREVIEW", "Предпросмотр устарел. Нажмите «Проверить ещё раз» и повторите публикацию", 409);
    }
    if (record.profile === "termination_reasons_v1") {
      try {
        const current = businessStorage.classifyTerminationReasons({ content: record.content, year: record.year, rowCount: record.records.length });
        if (current.state !== record.classification.state || current.importId !== record.classification.importId) {
          previews.delete(previewId);
          throw new ImportError("STALE_PREVIEW", "Данные причин увольнений изменились после проверки. Нажмите «Проверить ещё раз»", 409);
        }
        if (current.state === "UPDATED" && uploadId !== current.importId) throw new ImportError("CORRECTION_REQUIRED", "Подтвердите замену данных за существующий год", 409);
        if (current.state === "UPDATED" && !correctionReason.trim()) throw new ImportError("CORRECTION_REASON_REQUIRED", "Для замены укажите причину", 409);
        const result = businessStorage.importTerminationReasons({ filename: record.filename, content: record.content, year: record.year, records: record.records, createdBy: userId, replacesImportId: uploadId, correctionReason });
        previews.delete(previewId);
        logger?.info("termination_import_published", "Причины увольнений опубликованы", { previewId, importId: result.importId, rows: result.rowCount, skipped: result.skipped });
        return result;
      } catch (error) {
        logger?.error("termination_import_failed", "Не удалось опубликовать причины увольнений", { previewId, errorName: error.name, errorCode: error.code });
        throw error;
      }
    }
    const currentClassification = combinedClassification(record.metrics, record.vacancies || []);
    const signature = (classification) => `${classification.details.map((item) => `${item.scopeCode}|${item.metricCode}|${item.periodType}|${item.periodId}|${item.state}|${item.previousValue}`).join(";")}#${classification.vacancyDetails.map((item) => `${item.vacancyId}|${item.snapshotMonth}|${item.state}`).join(";")}#${classification.removedVacancies}`;
    const previewSignature = signature(record.classification);
    const currentSignature = signature(currentClassification);
    if (previewSignature !== currentSignature) {
      previews.delete(previewId);
      logger?.warning("stale_import_preview", "Данные изменились после предпросмотра", { previewId, userId });
      throw new ImportError("STALE_PREVIEW", "Данные изменились после проверки. Нажмите «Проверить ещё раз»", 409);
    }
    if (uploadId && !correctionReason.trim()) throw new ImportError("CORRECTION_REASON_REQUIRED", "Для исправления укажите причину");
    if (record.classification.updated > 0 && !uploadId) throw new ImportError("CORRECTION_REQUIRED", "Есть изменённые значения. Подтвердите исправление и укажите причину", 409);
    if (record.classification.added === 0 && record.classification.updated === 0) {
      previews.delete(previewId);
      logger?.info("import_skipped", "Идентичный Excel пропущен без новой версии", { previewId, skipped: record.classification.skipped });
      return { skipped: true, versionId: null, uploadId: record.suggestedUploadId };
    }
    try {
      const result = businessStorage.createUploadVersion({
        uploadId: uploadId || undefined,
        sourceType: "movement",
        originalFilename: record.filename,
        content: record.content,
        periods: record.periods || [record.period],
        createdBy: userId,
        correctionReason: correctionReason.trim() || null,
        metrics: record.metrics,
        vacancies: record.vacancies || [],
        departments: record.departments || []
      });
      previews.delete(previewId);
      if (record.mapping) businessStorage.saveImportMapping("movement", record.mapping, userId);
      logger?.info("import_published", "Excel опубликован", { previewId, uploadId: result.uploadId, versionId: result.versionId, correction: Boolean(uploadId) });
      return result;
    } catch (error) {
      logger?.error("import_publish_failed", "Не удалось опубликовать Excel", { previewId, errorName: error.name, errorCode: error.code });
      throw error;
    }
  }

  function close() {
    clearInterval(cleanupTimer);
    previews.clear();
    drafts.clear();
    jobs.clear();
    pendingJobs.length = 0;
  }

  return { inspect, enqueueInspect, getJob, preview, previewDraft, publish, cleanupExpired, close };
}
