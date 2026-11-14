import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openAuthDatabase } from "../src/auth/database.js";
import { createAuthService } from "../src/auth/service.js";

test("sessions and a changed password persist after database restart", async () => {
  const directory = await mkdtemp(join(tmpdir(), "hr-auth-"));
  const databasePath = join(directory, "auth.sqlite");
  const clock = { value: new Date("2026-11-14T10:00:00Z") };
  const now = () => new Date(clock.value);
  let database = openAuthDatabase(databasePath, { seedTestUsers: true, now });
  let auth = createAuthService(database, { now });

  try {
    const loggedIn = auth.login("manager.a.test", "Manager2026Pass");
    assert.equal(loggedIn.status, "success");
    assert.ok(auth.getSession(loggedIn.session.token));
    database.close();

    database = openAuthDatabase(databasePath, { now });
    auth = createAuthService(database, { now });
    const restoredSession = auth.getSession(loggedIn.session.token);
    assert.equal(restoredSession.user_id, "test-manager-a");
    const changed = auth.changePassword({
      session: restoredSession,
      currentPassword: "Manager2026Pass",
      newPassword: "NewManager2026Pass",
      repeatedPassword: "NewManager2026Pass"
    });
    assert.equal(changed.status, "success");
    database.close();

    database = openAuthDatabase(databasePath, { now });
    auth = createAuthService(database, { now });
    assert.equal(auth.login("manager.a.test", "Manager2026Pass").status, "invalid");
    assert.equal(auth.login("manager.a.test", "NewManager2026Pass").status, "success");
  } finally {
    database.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("five failed attempts block both wrong and correct passwords", () => {
  const database = openAuthDatabase(":memory:", { seedTestUsers: true });
  const auth = createAuthService(database);
  try {
    for (let attempt = 1; attempt < 5; attempt += 1) {
      assert.equal(auth.login("director.test", "wrong-password").status, "invalid");
    }
    assert.equal(auth.login("director.test", "wrong-password").status, "blocked");
    assert.equal(auth.login("director.test", "Director2026Pass").status, "blocked");
  } finally {
    database.close();
  }
});

test("expired temporary password is rejected and active temporary password requires change", () => {
  const clock = { value: new Date("2026-11-14T10:00:00Z") };
  const now = () => new Date(clock.value);
  const database = openAuthDatabase(":memory:", { seedTestUsers: true, now });
  const auth = createAuthService(database, { now });
  try {
    const active = auth.login("first.login.test", "Temporary2026");
    assert.equal(active.status, "success");
    assert.equal(active.user.must_change_password, 1);
    auth.logout(active.session.token);

    clock.value = new Date("2026-11-18T10:00:01Z");
    assert.equal(auth.login("first.login.test", "Temporary2026").status, "temporary_expired");
  } finally {
    database.close();
  }
});

test("idle session expires after the configured interval", () => {
  const clock = { value: new Date("2026-11-14T10:00:00Z") };
  const now = () => new Date(clock.value);
  const database = openAuthDatabase(":memory:", { seedTestUsers: true, now });
  const auth = createAuthService(database, { sessionIdleMinutes: 30, now });
  try {
    const loggedIn = auth.login("hr.test", "HrSafe2026Pass");
    clock.value = new Date("2026-11-14T10:31:00Z");
    assert.equal(auth.getSession(loggedIn.session.token), null);
  } finally {
    database.close();
  }
});
