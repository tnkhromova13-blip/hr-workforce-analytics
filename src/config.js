import { readFileSync } from "node:fs";

const REQUIRED_KEYS = [
  "APP_NAME",
  "APP_ENV",
  "HOST",
  "PORT",
  "LOG_LEVEL",
  "DATABASE_PATH",
  "SESSION_IDLE_MINUTES",
  "SEED_TEST_USERS",
  "BUSINESS_DATABASE_PATH",
  "FILE_STORAGE_PATH",
  "MAX_ORIGINAL_FILE_BYTES",
  "SEED_BUSINESS_DATA"
];
const LOG_LEVELS = new Set(["INFO", "WARNING", "ERROR"]);
const APP_ENVIRONMENTS = new Set(["development", "test", "production"]);

export function parseEnvFile(contents) {
  const values = {};

  const lines = contents.split(/\r?\n/u);
  for (const [index, sourceLine] of lines.entries()) {
    const line = sourceLine.trim();
    if (!line || line.startsWith("#")) continue;

    const separator = line.indexOf("=");
    if (separator < 1) {
      throw new Error(`Некорректная строка конфигурации ${index + 1}. Используйте формат ИМЯ=значение`);
    }

    const key = line.slice(0, separator).trim();
    let value = line.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    values[key] = value;
  }

  return values;
}

function readPositiveInteger(values, key, fallback) {
  const rawValue = values[key] || String(fallback);
  if (!/^\d+$/u.test(rawValue) || Number(rawValue) < 1) {
    throw new Error(`Настройка ${key} должна быть целым положительным числом`);
  }
  return Number(rawValue);
}

export function validateConfig(values) {
  const missing = REQUIRED_KEYS.filter((key) => !values[key]?.trim());
  if (missing.length > 0) {
    throw new Error(`Не заполнены обязательные настройки: ${missing.join(", ")}`);
  }

  if (!LOG_LEVELS.has(values.LOG_LEVEL.toUpperCase())) {
    throw new Error("Настройка LOG_LEVEL должна быть INFO, WARNING или ERROR");
  }
  const appEnv = values.APP_ENV.trim().toLowerCase();
  if (!APP_ENVIRONMENTS.has(appEnv)) {
    throw new Error("Настройка APP_ENV должна быть development, test или production");
  }

  const port = readPositiveInteger(values, "PORT", 4173);
  if (port > 65535) {
    throw new Error("Настройка PORT должна быть в диапазоне от 1 до 65535");
  }

  const dependencyUrl = values.DEPENDENCY_CHECK_URL?.trim() || null;
  if (dependencyUrl) {
    try {
      const url = new URL(dependencyUrl);
      if (!new Set(["http:", "https:"]).has(url.protocol)) throw new Error();
    } catch {
      throw new Error("Настройка DEPENDENCY_CHECK_URL должна содержать адрес http:// или https://");
    }
  }

  const seedTestUsers = values.SEED_TEST_USERS.toLowerCase();
  if (!new Set(["true", "false"]).has(seedTestUsers)) {
    throw new Error("Настройка SEED_TEST_USERS должна быть true или false");
  }
  const seedBusinessData = values.SEED_BUSINESS_DATA.toLowerCase();
  if (!new Set(["true", "false"]).has(seedBusinessData)) {
    throw new Error("Настройка SEED_BUSINESS_DATA должна быть true или false");
  }
  const trustProxy = (values.TRUST_PROXY || "false").toLowerCase();
  if (!new Set(["true", "false"]).has(trustProxy)) throw new Error("Настройка TRUST_PROXY должна быть true или false");
  const publicOrigin = values.PUBLIC_ORIGIN?.trim() || null;
  if (publicOrigin) {
    let origin;
    try { origin = new URL(publicOrigin); } catch { throw new Error("Настройка PUBLIC_ORIGIN должна содержать корректный адрес"); }
    if (origin.origin !== publicOrigin || !new Set(["http:", "https:"]).has(origin.protocol)) throw new Error("Настройка PUBLIC_ORIGIN должна содержать только origin без пути");
    if (appEnv === "production" && origin.protocol !== "https:") throw new Error("В production настройка PUBLIC_ORIGIN должна использовать HTTPS");
  }
  if (appEnv === "production" && !publicOrigin) throw new Error("В production необходимо заполнить PUBLIC_ORIGIN");
  if (appEnv === "production" && (seedTestUsers === "true" || seedBusinessData === "true")) throw new Error("Тестовое начальное заполнение запрещено в production");
  const sessionIdleMinutes = readPositiveInteger(values, "SESSION_IDLE_MINUTES", 30);
  if (appEnv === "production" && sessionIdleMinutes > 30) throw new Error("В production SESSION_IDLE_MINUTES не может превышать 30");
  const smtpEnabled = (values.SMTP_ENABLED || "false").toLowerCase();
  if (!new Set(["true", "false"]).has(smtpEnabled)) throw new Error("Настройка SMTP_ENABLED должна быть true или false");
  const smtpSecurity = (values.SMTP_SECURITY || "starttls").toLowerCase();
  if (!new Set(["starttls", "tls"]).has(smtpSecurity)) throw new Error("Настройка SMTP_SECURITY должна быть starttls или tls");
  const smtpPort = readPositiveInteger(values, "SMTP_PORT", smtpSecurity === "tls" ? 465 : 587);
  if (smtpPort > 65535) throw new Error("Настройка SMTP_PORT должна быть в диапазоне от 1 до 65535");
  const smtpUser = values.SMTP_USER?.trim() || "";
  const smtpPassword = values.SMTP_PASSWORD || "";
  if (Boolean(smtpUser) !== Boolean(smtpPassword)) throw new Error("SMTP_USER и SMTP_PASSWORD должны быть заполнены вместе");
  const smtpHost = values.SMTP_HOST?.trim() || "";
  const smtpFrom = values.SMTP_FROM?.trim() || "";
  const smtpClientName = values.SMTP_CLIENT_NAME?.trim() || "localhost";
  if (!/^[a-zA-Z0-9.-]+$/u.test(smtpClientName)) throw new Error("SMTP_CLIENT_NAME должен содержать только буквы, цифры, точки и дефисы");
  if (smtpEnabled === "true") {
    if (!smtpHost) throw new Error("При включённой почте заполните SMTP_HOST");
    if (!/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/u.test(smtpFrom)) throw new Error("При включённой почте SMTP_FROM должен содержать корректный адрес");
  }
  const passwordResetMinutes = readPositiveInteger(values, "PASSWORD_RESET_MINUTES", 30);
  if (passwordResetMinutes > 60) throw new Error("PASSWORD_RESET_MINUTES должен быть в диапазоне от 1 до 60");

  return Object.freeze({
    appName: values.APP_NAME.trim(),
    appEnv,
    host: values.HOST.trim(),
    port,
    logLevel: values.LOG_LEVEL.toUpperCase(),
    databasePath: values.DATABASE_PATH.trim(),
    sessionIdleMinutes,
    seedTestUsers: seedTestUsers === "true",
    businessDatabasePath: values.BUSINESS_DATABASE_PATH.trim(),
    fileStoragePath: values.FILE_STORAGE_PATH.trim(),
    maxOriginalFileBytes: readPositiveInteger(values, "MAX_ORIGINAL_FILE_BYTES", 10 * 1024 * 1024),
    seedBusinessData: seedBusinessData === "true",
    publicOrigin,
    trustProxy: trustProxy === "true",
    loginSourceLimit: readPositiveInteger(values, "LOGIN_SOURCE_LIMIT", 30),
    recoverySourceLimit: readPositiveInteger(values, "RECOVERY_SOURCE_LIMIT", 10),
    rateLimitWindowSeconds: readPositiveInteger(values, "RATE_LIMIT_WINDOW_SECONDS", 60),
    backupStatusPath: values.BACKUP_STATUS_PATH?.trim() || null,
    backupMaxAgeHours: readPositiveInteger(values, "BACKUP_MAX_AGE_HOURS", 24),
    dependencyUrl,
    dependencyTimeoutMs: readPositiveInteger(values, "DEPENDENCY_CHECK_TIMEOUT_MS", 1000),
    dependencyAttempts: readPositiveInteger(values, "DEPENDENCY_CHECK_ATTEMPTS", 3),
    dependencyRetryMs: readPositiveInteger(values, "DEPENDENCY_CHECK_RETRY_MS", 500),
    brandingLogoPath: values.BRANDING_LOGO_PATH?.trim() || "data/branding-logo.bin",
    smtpEnabled: smtpEnabled === "true",
    smtpHost,
    smtpPort,
    smtpSecurity,
    smtpUser,
    smtpPassword,
    smtpFrom,
    smtpFromName: values.SMTP_FROM_NAME?.trim() || values.APP_NAME.trim(),
    smtpClientName,
    smtpTimeoutMs: readPositiveInteger(values, "SMTP_TIMEOUT_MS", 10000),
    passwordResetMinutes
  });
}

export function loadConfig({ envPath = ".env", processEnv = process.env } = {}) {
  let fileValues;
  try {
    fileValues = parseEnvFile(readFileSync(envPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      fileValues = {};
      const hasEnvironmentConfig = REQUIRED_KEYS.every((key) => processEnv[key]?.trim());
      if (!hasEnvironmentConfig) throw new Error(`Файл конфигурации ${envPath} не найден. Создайте его по образцу .env.example или задайте обязательные переменные среды`);
    } else {
      throw error;
    }
  }
  return validateConfig({ ...fileValues, ...processEnv });
}
