const LEVEL_PRIORITY = { INFO: 10, WARNING: 20, ERROR: 30 };

const SAFE_DETAIL_FIELDS = new Set([
  "action", "actorId", "ageMs", "anonymizedCount", "attempt", "backupId", "cached", "checkedAuditEntries", "checkedFiles",
  "code", "correction", "count", "departmentCode", "departmentCount", "environment", "errorCode", "errorCount",
  "errorName", "eventId", "fileCount", "fileId", "hasCompanySummary", "host", "importId", "jobId", "method",
  "metrics", "migrations", "month", "periodId", "periods", "periodType", "planId", "port", "position", "previewId",
  "queued", "remainingSeconds", "removedCount", "removedDrafts", "removedJobs", "removedPreviews", "reportingYear",
  "requestId", "required", "role", "rowCount", "rows", "scopeCode", "seedEnabled", "signal", "sizeBytes", "skipped",
  "sourceHash", "sourceType", "targetId", "uploadId", "userId", "vacancies", "version", "versionId", "year"
]);

function safeDetails(details) {
  return Object.fromEntries(
    Object.entries(details).filter(([key, value]) => value !== undefined && SAFE_DETAIL_FIELDS.has(key))
  );
}

export function createLogger(minimumLevel = "INFO", output = console) {
  const minimumPriority = LEVEL_PRIORITY[minimumLevel] ?? LEVEL_PRIORITY.INFO;

  function write(level, event, message, details = {}) {
    if (LEVEL_PRIORITY[level] < minimumPriority) return;
    const record = JSON.stringify({
      timestamp: new Date().toISOString(),
      level,
      event,
      message,
      ...safeDetails(details)
    });
    const method = level === "ERROR" ? "error" : level === "WARNING" ? "warn" : "log";
    output[method](record);
  }

  return {
    info: (event, message, details) => write("INFO", event, message, details),
    warning: (event, message, details) => write("WARNING", event, message, details),
    error: (event, message, details) => write("ERROR", event, message, details)
  };
}
