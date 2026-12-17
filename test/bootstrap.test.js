import assert from "node:assert/strict";
import { test } from "node:test";
import { createInitialAdmin } from "../src/auth/bootstrap.js";
import { openAuthDatabase } from "../src/auth/database.js";

test("bootstrap creates exactly one initial HR with company access and temporary password", () => {
  const database = openAuthDatabase(":memory:");
  try {
    const created = createInitialAdmin(database, {
      firstName: "Анна",
      lastName: "Иванова",
      email: "anna@example.local",
      login: "anna.hr"
    }, { now: () => new Date("2026-12-17T10:00:00Z") });

    assert.equal(created.user.role, "HR");
    assert.deepEqual(created.user.department_codes, ["COMPANY"]);
    assert.equal(created.user.must_change_password, 1);
    assert.equal(created.temporaryPassword.length, 16);
    assert.equal(database.prepare("SELECT actor_id, action FROM admin_audit").get().actor_id, "system-bootstrap");
    assert.throws(() => createInitialAdmin(database, {
      firstName: "Вторая",
      lastName: "Запись",
      email: "second@example.local",
      login: "second.hr"
    }), (error) => error.code === "USERS_EXIST");
  } finally {
    database.close();
  }
});
