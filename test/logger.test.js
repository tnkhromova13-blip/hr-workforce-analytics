import assert from "node:assert/strict";
import { test } from "node:test";
import { createLogger } from "../src/logger.js";

test("logger writes agreed levels and excludes sensitive detail fields", () => {
  const records = [];
  const output = {
    log: (value) => records.push(value),
    warn: (value) => records.push(value),
    error: (value) => records.push(value)
  };
  const logger = createLogger("INFO", output);

  logger.info("ready", "Готово", { requestId: "req-1" });
  logger.warning("retry", "Повтор", { token: "secret-token", attempt: 2, email: "person@example.local", filename: "employees.xlsx" });
  logger.error("failed", "Ошибка", { password: "secret-password", eventId: "evt-1", path: "C:/private/data", reason: "личная причина" });

  const parsed = records.map((record) => JSON.parse(record));
  assert.deepEqual(parsed.map((record) => record.level), ["INFO", "WARNING", "ERROR"]);
  assert.equal(parsed[1].token, undefined);
  assert.equal(parsed[1].attempt, 2);
  assert.equal(parsed[1].email, undefined);
  assert.equal(parsed[1].filename, undefined);
  assert.equal(parsed[2].password, undefined);
  assert.equal(parsed[2].eventId, "evt-1");
  assert.equal(parsed[2].path, undefined);
  assert.equal(parsed[2].reason, undefined);
});
