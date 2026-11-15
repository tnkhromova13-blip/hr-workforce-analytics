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
    assert.throws(() => admin.createUser("test-hr", { firstName: "Дубль", lastName: "Логина", email: "new@example.local", login: "hr.test", role: "DIRECTOR", departmentCode: "" }), (error) => error.code === "LOGIN_CONFLICT");
    assert.throws(() => admin.archiveUser("test-hr", "test-hr"), (error) => error.code === "LAST_HR");
    assert.equal(admin.getUser("test-hr").status, "ACTIVE");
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
