const LEVEL_PRIORITY = { INFO: 10, WARNING: 20, ERROR: 30 };

function safeDetails(details) {
  return Object.fromEntries(
    Object.entries(details).filter(([key, value]) =>
      value !== undefined && !/(password|token|secret|content)/iu.test(key)
    )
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
