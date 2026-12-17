import assert from "node:assert/strict";
import { test } from "node:test";
import { loadConfig, parseEnvFile, validateConfig } from "../src/config.js";

const validValues = {
  APP_NAME: "HR analytics",
  APP_ENV: "test",
  HOST: "127.0.0.1",
  PORT: "4173",
  LOG_LEVEL: "INFO",
  DATABASE_PATH: "data/auth.sqlite",
  SESSION_IDLE_MINUTES: "30",
  SEED_TEST_USERS: "true",
  BUSINESS_DATABASE_PATH: "data/business.sqlite",
  FILE_STORAGE_PATH: "storage/originals",
  MAX_ORIGINAL_FILE_BYTES: "10485760",
  SEED_BUSINESS_DATA: "true"
};

test("parseEnvFile reads comments, empty values and values containing equals", () => {
  assert.deepEqual(parseEnvFile("# comment\nA=1\nEMPTY=\nURL=https://test/?a=b\n"), {
    A: "1",
    EMPTY: "",
    URL: "https://test/?a=b"
  });
});

test("parseEnvFile reports a malformed line without echoing its contents", () => {
  assert.throws(
    () => parseEnvFile("APP_NAME=HR\nSECRET very-private-value\n"),
    (error) => /строка конфигурации 2/u.test(error.message) && !error.message.includes("very-private-value")
  );
});

test("validateConfig accepts the current local configuration", () => {
  const config = validateConfig(validValues);
  assert.equal(config.port, 4173);
  assert.equal(config.dependencyUrl, null);
  assert.equal(config.logLevel, "INFO");
  assert.equal(config.databasePath, "data/auth.sqlite");
  assert.equal(config.sessionIdleMinutes, 30);
  assert.equal(config.seedTestUsers, true);
  assert.equal(config.businessDatabasePath, "data/business.sqlite");
  assert.equal(config.fileStoragePath, "storage/originals");
  assert.equal(config.maxOriginalFileBytes, 10485760);
  assert.equal(config.seedBusinessData, true);
  assert.equal(config.publicOrigin, null);
  assert.equal(config.loginSourceLimit, 30);
  assert.equal(config.recoverySourceLimit, 10);
  assert.equal(config.backupMaxAgeHours, 24);
  assert.equal(config.smtpEnabled, false);
  assert.equal(config.passwordResetMinutes, 30);
});

test("validateConfig explains a missing required setting", () => {
  assert.throws(() => validateConfig({ ...validValues, PORT: "" }), /PORT/u);
});

test("validateConfig rejects invalid port and dependency URL", () => {
  assert.throws(() => validateConfig({ ...validValues, PORT: "70000" }), /1 до 65535/u);
  assert.throws(() => validateConfig({ ...validValues, DEPENDENCY_CHECK_URL: "file:///tmp/data" }), /http/u);
});

test("validateConfig rejects invalid authentication settings", () => {
  assert.throws(() => validateConfig({ ...validValues, SESSION_IDLE_MINUTES: "0" }), /SESSION_IDLE_MINUTES/u);
  assert.throws(() => validateConfig({ ...validValues, SEED_TEST_USERS: "yes" }), /true или false/u);
  assert.throws(() => validateConfig({ ...validValues, SEED_BUSINESS_DATA: "yes" }), /true или false/u);
});

test("SMTP configuration requires TLS, sender and complete credentials", () => {
  assert.throws(() => validateConfig({ ...validValues, SMTP_ENABLED: "true" }), /SMTP_HOST/u);
  assert.throws(() => validateConfig({ ...validValues, SMTP_ENABLED: "true", SMTP_HOST: "smtp.local", SMTP_FROM: "wrong" }), /SMTP_FROM/u);
  assert.throws(() => validateConfig({ ...validValues, SMTP_SECURITY: "plain" }), /starttls/u);
  assert.throws(() => validateConfig({ ...validValues, SMTP_USER: "mailer" }), /заполнены вместе/u);
  assert.throws(() => validateConfig({ ...validValues, SMTP_PORT: "70000" }), /SMTP_PORT/u);
  assert.throws(() => validateConfig({ ...validValues, PASSWORD_RESET_MINUTES: "61" }), /1 до 60/u);
  assert.throws(() => validateConfig({ ...validValues, SMTP_CLIENT_NAME: "bad name" }), /SMTP_CLIENT_NAME/u);
  const smtp = validateConfig({ ...validValues, SMTP_ENABLED: "true", SMTP_HOST: "smtp.local", SMTP_FROM: "hr@example.local", SMTP_USER: "mailer", SMTP_PASSWORD: "secret" });
  assert.equal(smtp.smtpPort, 587);
  assert.equal(smtp.smtpSecurity, "starttls");
});

test("production requires HTTPS and disables synthetic seed data", () => {
  assert.throws(() => validateConfig({ ...validValues, APP_ENV: "production", SEED_TEST_USERS: "false", SEED_BUSINESS_DATA: "false" }), /PUBLIC_ORIGIN/u);
  assert.throws(() => validateConfig({ ...validValues, APP_ENV: "production", PUBLIC_ORIGIN: "http://hr.example.ru", SEED_TEST_USERS: "false", SEED_BUSINESS_DATA: "false" }), /HTTPS/u);
  assert.throws(() => validateConfig({ ...validValues, APP_ENV: "production", PUBLIC_ORIGIN: "https://hr.example.ru" }), /начальное заполнение/u);
  const production = validateConfig({ ...validValues, APP_ENV: "production", PUBLIC_ORIGIN: "https://hr.example.ru", SEED_TEST_USERS: "false", SEED_BUSINESS_DATA: "false", TRUST_PROXY: "true" });
  assert.equal(production.publicOrigin, "https://hr.example.ru");
  assert.equal(production.trustProxy, true);
});

test("loadConfig accepts environment-only configuration for systemd", () => {
  const config = loadConfig({ envPath: "missing-production-config.env", processEnv: validValues });
  assert.equal(config.appName, "HR analytics");
  assert.equal(config.port, 4173);
});
