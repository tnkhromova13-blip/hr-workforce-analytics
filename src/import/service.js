import { createHash, randomUUID } from "node:crypto";
import { parseXlsx, XlsxError } from "./xlsx.js";

const REQUIRED = ["Код подразделения", "Период", "Численность", "Приёмы", "Увольнения", "Текучесть", "Прирост"];
const ALIASES = new Map([["Ушли", "Увольнения"], ["Уволено", "Увольнения"], ["Принято", "Приёмы"]]);
const METRICS = new Map([["Численность", ["headcount", "people"]], ["Приёмы", ["hires", "people"]], ["Увольнения", ["dismissals", "people"]], ["Текучесть", ["turnover", "percent"]], ["Прирост", ["growth", "people"]], ["Укомплектованность", ["staffing", "percent"]], ["Вакансии", ["vacancy_count", "people"]]]);
const FIELDS = [...REQUIRED, "Укомплектованность", "Вакансии"];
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

export function createImportService({ businessStorage, logger, now = () => new Date(), previewTtlMs = 15 * 60 * 1000 }) {
  const previews = new Map();
  const drafts = new Map();

  function parseUpload({ content, filename }) {
    if (!Buffer.isBuffer(content) || content.length === 0) throw new ImportError("EMPTY_FILE", "Выберите файл Excel");
    if (content.length > 10 * 1024 * 1024) throw new ImportError("FILE_TOO_LARGE", "Файл превышает 10 МиБ", 413);
    if (!filename.toLowerCase().endsWith(".xlsx")) throw new ImportError("WRONG_EXTENSION", "Выберите файл с расширением .xlsx");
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

  function inspect({ content, filename, period, userId }) {
    const parsed = parseUpload({ content, filename });
    if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(period)) throw new ImportError("INVALID_PERIOD", "Укажите период в формате ГГГГ-ММ");
    const saved = businessStorage.getImportMapping("movement");
    const suggestions = Object.fromEntries(parsed.headers.map((header) => [header, saved[header] || ALIASES.get(header) || (FIELDS.includes(header) ? header : "")]));
    const id = randomUUID();
    drafts.set(id, { id, content, filename, period, userId, parsed, createdAt: now() });
    return { id, filename, period, sheetName: parsed.sheetName, headers: parsed.headers, suggestions, required: REQUIRED, fields: FIELDS, examples: Object.fromEntries(parsed.headers.map((header, index) => [header, parsed.rows[0]?.[index] ?? ""])) };
  }

  function buildPreview({ content, filename, period, userId, parsed, mapping = {} }) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/u.test(period)) throw new ImportError("INVALID_PERIOD", "Укажите период в формате ГГГГ-ММ");
    const resolved = parsed.headers.map((header) => mapping[header] || ALIASES.get(header) || header);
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
    const classification = businessStorage.classifyMetrics(metrics);
    const suggestedUploadId = classification.details.find((item) => item.state === "UPDATED" && item.previousUploadId)?.previousUploadId || null;
    const record = { id, userId, content, filename, period, metrics, headers: parsed.headers, mapping: Object.fromEntries(parsed.headers.map((header, index) => [header, resolved[index]])), digest, createdAt, classification, suggestedUploadId };
    previews.set(id, record);
    logger?.info("import_preview_ready", "Предпросмотр Excel подготовлен", { previewId: id, rows: parsed.rows.length, metrics: metrics.length });
    return { id, filename, period, sheetName: parsed.sheetName, rows: parsed.rows.length, metrics: metrics.length, headers: parsed.headers, mapping: record.mapping, sample: classification.details.slice(0, 10), totals: { added: classification.added, updated: classification.updated, skipped: classification.skipped }, suggestedUploadId, createdAt: createdAt.toISOString() };
  }

  function preview({ content, filename, period, userId, mapping = {} }) {
    const parsed = parseUpload({ content, filename });
    return buildPreview({ content, filename, period, userId, parsed, mapping });
  }

  function previewDraft({ draftId, userId, mapping }) {
    const draft = drafts.get(draftId);
    if (!draft || draft.userId !== userId || now().getTime() - draft.createdAt.getTime() > previewTtlMs) throw new ImportError("STALE_DRAFT", "Файл нужно выбрать ещё раз", 409);
    const result = buildPreview({ ...draft, mapping });
    drafts.delete(draftId);
    return result;
  }

  function publish({ previewId, userId, uploadId = null, correctionReason = "" }) {
    const record = previews.get(previewId);
    if (!record || record.userId !== userId || now().getTime() - record.createdAt.getTime() > previewTtlMs) {
      previews.delete(previewId);
      logger?.warning("stale_import_preview", "Отклонена публикация устаревшего предпросмотра", { previewId, userId });
      throw new ImportError("STALE_PREVIEW", "Предпросмотр устарел. Нажмите «Проверить ещё раз» и повторите публикацию", 409);
    }
    const currentClassification = businessStorage.classifyMetrics(record.metrics);
    const previewSignature = record.classification.details.map((item) => `${item.scopeCode}|${item.metricCode}|${item.state}|${item.previousValue}`).join(";");
    const currentSignature = currentClassification.details.map((item) => `${item.scopeCode}|${item.metricCode}|${item.state}|${item.previousValue}`).join(";");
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
        periods: [record.period],
        createdBy: userId,
        correctionReason: correctionReason.trim() || null,
        metrics: record.metrics
      });
      previews.delete(previewId);
      businessStorage.saveImportMapping("movement", record.mapping, userId);
      logger?.info("import_published", "Excel опубликован", { previewId, uploadId: result.uploadId, versionId: result.versionId, correction: Boolean(uploadId) });
      return result;
    } catch (error) {
      logger?.error("import_publish_failed", "Не удалось опубликовать Excel", { previewId, errorName: error.name, errorCode: error.code });
      throw error;
    }
  }

  return { inspect, preview, previewDraft, publish };
}
