import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEnvFile, validateConfig } from "../src/config.js";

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
