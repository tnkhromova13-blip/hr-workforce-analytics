import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEnvFile, validateConfig } from "../src/config.js";

const validValues = {
  APP_NAME: "HR analytics",
  APP_ENV: "test",
  HOST: "127.0.0.1",
  PORT: "4173",
  LOG_LEVEL: "INFO"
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

test("validateConfig accepts the stage-one configuration", () => {
  const config = validateConfig(validValues);
  assert.equal(config.port, 4173);
  assert.equal(config.dependencyUrl, null);
  assert.equal(config.logLevel, "INFO");
});

test("validateConfig explains a missing required setting", () => {
  assert.throws(() => validateConfig({ ...validValues, PORT: "" }), /PORT/u);
});

test("validateConfig rejects invalid port and dependency URL", () => {
  assert.throws(() => validateConfig({ ...validValues, PORT: "70000" }), /1 до 65535/u);
  assert.throws(() => validateConfig({ ...validValues, DEPENDENCY_CHECK_URL: "file:///tmp/data" }), /http/u);
});
