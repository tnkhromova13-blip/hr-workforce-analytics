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

  return Object.freeze({
    appName: values.APP_NAME.trim(),
    appEnv: values.APP_ENV.trim(),
    host: values.HOST.trim(),
    port,
    logLevel: values.LOG_LEVEL.toUpperCase(),
    databasePath: values.DATABASE_PATH.trim(),
    sessionIdleMinutes: readPositiveInteger(values, "SESSION_IDLE_MINUTES", 30),
    seedTestUsers: seedTestUsers === "true",
    businessDatabasePath: values.BUSINESS_DATABASE_PATH.trim(),
    fileStoragePath: values.FILE_STORAGE_PATH.trim(),
    maxOriginalFileBytes: readPositiveInteger(values, "MAX_ORIGINAL_FILE_BYTES", 10 * 1024 * 1024),
    seedBusinessData: seedBusinessData === "true",
    dependencyUrl,
    dependencyTimeoutMs: readPositiveInteger(values, "DEPENDENCY_CHECK_TIMEOUT_MS", 1000),
    dependencyAttempts: readPositiveInteger(values, "DEPENDENCY_CHECK_ATTEMPTS", 3),
    dependencyRetryMs: readPositiveInteger(values, "DEPENDENCY_CHECK_RETRY_MS", 500)
  });
}

export function loadConfig({ envPath = ".env", processEnv = process.env } = {}) {
  let fileValues;
  try {
    fileValues = parseEnvFile(readFileSync(envPath, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error(`Файл конфигурации ${envPath} не найден. Создайте его по образцу .env.example`);
    }
    throw error;
  }

  const processOverrides = Object.fromEntries(
    Object.keys(fileValues).filter((key) => processEnv[key] !== undefined).map((key) => [key, processEnv[key]])
  );
  return validateConfig({ ...fileValues, ...processOverrides });
}
