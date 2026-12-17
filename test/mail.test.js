import assert from "node:assert/strict";
import { test } from "node:test";
import { createRecoveryService } from "../src/auth/recovery.js";
import { openAuthDatabase } from "../src/auth/database.js";
import { createMailService } from "../src/mail/service.js";

const silentLogger = { info() {}, warning() {}, error() {} };
const config = {
  appName: "HR analytics",
  smtpEnabled: true,
  smtpHost: "smtp.example.local",
  smtpPort: 587,
  smtpSecurity: "starttls",
  smtpUser: "mailer",
  smtpPassword: "secret",
  smtpFrom: "hr@example.local",
  smtpFromName: "HR analytics",
  smtpTimeoutMs: 1000,
  smtpClientName: "hr.example.local",
  passwordResetMinutes: 30
};

test("mail service sends a reset link and a secret-free HR notice and records delivery", async () => {
  const now = () => new Date("2026-12-17T10:00:00Z");
  const database = openAuthDatabase(":memory:", { seedTestUsers: true, now });
  const sent = [];
  try {
    const recovery = createRecoveryService(database, { now, tokenLifetimeMinutes: 30 });
    const request = recovery.request("manager.a.test");
    const resetUrl = `https://hr.example.local/reset-password#token=${request.token}`;
    const mailer = createMailService({ database, config, logger: silentLogger, now, transport: async (options, message) => { sent.push({ options, message }); } });
    const result = await mailer.sendRecovery(request, resetUrl);

    assert.equal(result.userDelivery.status, "SENT");
    assert.equal(sent.length, 2);
    assert.match(sent[0].message.text, new RegExp(request.token, "u"));
    assert.doesNotMatch(sent[1].message.text, new RegExp(request.token, "u"));
    assert.doesNotMatch(sent[1].message.text, /Manager2026Pass|Temporary2026|HrSafe2026Pass/u);
    const log = mailer.listDeliveries();
    assert.equal(log.length, 2);
    assert.ok(log.every((row) => row.status === "SENT"));
    assert.ok(!JSON.stringify(log).includes(request.token));
  } finally {
    database.close();
  }
});

test("mail delivery failure is recorded without message content or token", async () => {
  const now = () => new Date("2026-12-17T10:00:00Z");
  const database = openAuthDatabase(":memory:", { seedTestUsers: true, now });
  try {
    const recovery = createRecoveryService(database, { now });
    const request = recovery.request("manager.a.test");
    const mailer = createMailService({ database, config, logger: silentLogger, now, transport: async () => { const error = new Error("secret diagnostic"); error.code = "ECONNREFUSED"; throw error; } });
    await mailer.sendRecovery(request, `https://hr.example.local/reset-password#token=${request.token}`);
    const rows = mailer.listDeliveries();
    assert.ok(rows.every((row) => row.status === "FAILED" && row.error_code === "ECONNREFUSED"));
    const stored = JSON.stringify(database.prepare("SELECT * FROM mail_delivery_log").all());
    assert.ok(!stored.includes(request.token));
    assert.ok(!stored.includes("secret diagnostic"));
  } finally {
    database.close();
  }
});

test("a new recovery request invalidates the previous link and links expire", () => {
  const clock = { value: new Date("2026-12-17T10:00:00Z") };
  const now = () => new Date(clock.value);
  const database = openAuthDatabase(":memory:", { seedTestUsers: true, now });
  try {
    const recovery = createRecoveryService(database, { now, tokenLifetimeMinutes: 30 });
    const first = recovery.request("manager.a.test");
    const second = recovery.request("manager.a.test");
    assert.equal(recovery.inspect(first.token), null);
    assert.ok(recovery.inspect(second.token));
    clock.value = new Date("2026-12-17T10:31:00Z");
    assert.equal(recovery.inspect(second.token), null);
  } finally {
    database.close();
  }
});

test("disabled SMTP records skipped delivery and never calls the transport", async () => {
  const now = () => new Date("2026-12-17T10:00:00Z");
  const database = openAuthDatabase(":memory:", { seedTestUsers: true, now });
  let called = false;
  try {
    const recovery = createRecoveryService(database, { now });
    const request = recovery.request("manager.a.test");
    const mailer = createMailService({ database, config: { ...config, smtpEnabled: false }, logger: silentLogger, now, transport: async () => { called = true; } });
    await mailer.sendRecovery(request, `https://hr.example.local/reset-password#token=${request.token}`);
    assert.equal(called, false);
    assert.ok(mailer.listDeliveries().every((row) => row.status === "SKIPPED" && row.error_code === "SMTP_DISABLED"));
  } finally {
    database.close();
  }
});
