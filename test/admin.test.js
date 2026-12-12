import assert from "node:assert/strict";
import { test } from "node:test";
import { createAdminService } from "../src/auth/admin.js";
import { openAuthDatabase } from "../src/auth/database.js";
import { createAuthService } from "../src/auth/service.js";

test("HR creates, resets, archives and restores a user with audit", () => {
  const database = openAuthDatabase(":memory:", { seedTestUsers: true });
  const admin = createAdminService(database);
  const auth = createAuthService(database);
  try {
    const created = admin.createUser("test-hr", { firstName: "Олег", lastName: "Ильин", email: "oleg@example.local", login: "oleg.manager", role: "MANAGER", departmentCode: "B" });
    assert.equal(created.user.status, "ACTIVE");
    assert.equal(created.temporaryPassword.length, 16);
    assert.equal(auth.login("oleg.manager", created.temporaryPassword).status, "success");
    const reset = admin.resetPassword("test-hr", created.user.id);
    assert.notEqual(reset.temporaryPassword, created.temporaryPassword);
    admin.archiveUser("test-hr", created.user.id, "Тест");
    assert.equal(auth.login("oleg.manager", reset.temporaryPassword).status, "invalid");
    const restored = admin.restoreUser("test-hr", created.user.id);
    assert.equal(restored.user.status, "ACTIVE");
    assert.equal(admin.getAudit().length, 4);
  } finally { database.close(); }
});

test("duplicates and the last active HR are protected", () => {
  const database = openAuthDatabase(":memory:", { seedTestUsers: true });
  const admin = createAdminService(database);
  try {
    assert.throws(() => admin.createUser("test-hr", { firstName: "Дубль", lastName: "Логина", email: "new@example.local", login: "hr.test", role: "DIRECTOR", departmentCode: "COMPANY" }), (error) => error.code === "LOGIN_CONFLICT");
    assert.throws(() => admin.archiveUser("test-hr", "test-hr"), (error) => error.code === "LAST_HR");
    assert.equal(admin.getUser("test-hr").status, "ACTIVE");
  } finally { database.close(); }
});

test("data access is stored for every role", () => {
  const database = openAuthDatabase(":memory:", { seedTestUsers: true });
  const admin = createAdminService(database);
  try {
    const company = admin.createUser("test-hr", { firstName: "Анна", lastName: "Вся", email: "all@example.local", login: "all.director", role: "DIRECTOR", departmentCode: "COMPANY" });
    const restricted = admin.createUser("test-hr", { firstName: "Ирина", lastName: "Офис", email: "office@example.local", login: "office.hr", role: "HR", departmentCode: "A" });
    assert.equal(company.user.department_code, "COMPANY");
    assert.equal(restricted.user.department_code, "A");
  } finally { database.close(); }
});

test("HR assigns several departments and changing access ends active sessions", () => {
  const database = openAuthDatabase(":memory:", { seedTestUsers: true });
  const admin = createAdminService(database);
  const auth = createAuthService(database);
  try {
    const created = admin.createUser("test-hr", { firstName: "Ольга", lastName: "Два", email: "two@example.local", login: "two.manager", role: "MANAGER", departmentCodes: ["B", "A"] });
    assert.deepEqual(created.user.department_codes, ["A", "B"]);
    const signedIn = auth.login("two.manager", created.temporaryPassword);
    assert.equal(signedIn.status, "success");
    assert.deepEqual(signedIn.user.department_codes, ["A", "B"]);
    assert.ok(auth.getSession(signedIn.session.token));

    admin.updateUser("test-hr", created.user.id, { firstName: "Ольга", lastName: "Два", email: "two@example.local", login: "two.manager", role: "MANAGER", departmentCodes: ["B"] });
    assert.deepEqual(admin.getUser(created.user.id).department_codes, ["B"]);
    assert.equal(auth.getSession(signedIn.session.token), null);
  } finally { database.close(); }
});

test("company access supersedes individual department checkboxes", () => {
  const database = openAuthDatabase(":memory:", { seedTestUsers: true });
  const admin = createAdminService(database);
  try {
    const created = admin.createUser("test-hr", { firstName: "Вера", lastName: "Компания", email: "company@example.local", login: "company.viewer", role: "DIRECTOR", departmentCodes: ["A", "COMPANY", "B"] });
    assert.deepEqual(created.user.department_codes, ["COMPANY"]);
    assert.equal(created.user.department_code, "COMPANY");
  } finally { database.close(); }
});

test("recovery response is non-disclosing and creates one notification", () => {
  const database = openAuthDatabase(":memory:", { seedTestUsers: true });
  const admin = createAdminService(database);
  try {
    assert.equal(admin.requestRecovery("hr.test"), undefined);
    assert.equal(admin.requestRecovery("hr.test"), undefined);
    assert.equal(admin.requestRecovery("unknown"), undefined);
    assert.equal(admin.getNotifications().requests.length, 1);
  } finally { database.close(); }
});

test("archived users are anonymized after 12 months without losing stable history", () => {
  const clock = { value: new Date("2026-01-10T09:00:00Z") };
  const database = openAuthDatabase(":memory:", { seedTestUsers: true, now: () => new Date(clock.value) });
  const admin = createAdminService(database, { now: () => new Date(clock.value) });
  try {
    const created = admin.createUser("test-hr", { firstName: "Олег", lastName: "Архивный", email: "archive@example.local", login: "archive.manager", role: "MANAGER", departmentCode: "B" });
    admin.archiveUser("test-hr", created.user.id, "Синтетический тест");
    clock.value = new Date("2027-01-11T09:00:00Z");
    assert.equal(admin.anonymizeExpiredArchivedUsers().anonymizedCount, 1);
    const anonymized = admin.getUser(created.user.id);
    assert.equal(anonymized.id, created.user.id);
    assert.equal(anonymized.first_name, "Архивный");
    assert.equal(anonymized.last_name, "пользователь");
    assert.equal(anonymized.email.includes("archive@example.local"), false);
    assert.equal(anonymized.department_codes.length, 0);
    assert.ok(anonymized.anonymized_at);
    assert.throws(() => admin.restoreUser("test-hr", created.user.id), (error) => error.code === "ANONYMIZED");
    assert.ok(admin.getAudit().some((entry) => entry.action === "USER_ANONYMIZED" && entry.target_id === created.user.id));
  } finally { database.close(); }
});

test("administrative audit keeps 36 months and records its own rotation", () => {
  const clock = { value: new Date("2022-01-10T09:00:00Z") };
  const database = openAuthDatabase(":memory:", { seedTestUsers: true, now: () => new Date(clock.value) });
  const admin = createAdminService(database, { now: () => new Date(clock.value) });
  try {
    admin.updateIdleMinutes("test-hr", 45);
    clock.value = new Date("2024-12-31T09:00:00Z");
    assert.equal(admin.cleanupExpiredAudit().removedCount, 0);
    clock.value = new Date("2025-02-11T09:00:00Z");
    assert.equal(admin.cleanupExpiredAudit().removedCount, 1);
    const audit = admin.getAudit();
    assert.deepEqual(audit.map((entry) => entry.action), ["AUDIT_ROTATED"]);
    assert.equal(audit[0].details.retentionMonths, 36);
  } finally { database.close(); }
});
