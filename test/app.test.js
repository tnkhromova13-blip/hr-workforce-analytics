import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { openAuthDatabase } from "../src/auth/database.js";
import { createAuthService } from "../src/auth/service.js";
import { createAdminService } from "../src/auth/admin.js";
import { createRecoveryService } from "../src/auth/recovery.js";
import { openBusinessDatabase } from "../src/business/database.js";
import { createBusinessStorage } from "../src/business/storage.js";
import { createWorkforceService } from "../src/business/workforce.js";
import { createImportService } from "../src/import/service.js";
import { createMovementTemplate } from "../src/import/xlsx.js";
import { createLogger } from "../src/logger.js";
import { createBrandingService } from "../src/branding.js";
import { vacancyStatusClass } from "../src/auth/views.js";

const config = { appName: "HR analytics", appEnv: "test" };
const silentOutput = { log() {}, warn() {}, error() {} };

test("vacancy publication colors are selected by normalized status", () => {
  assert.equal(vacancyStatusClass("Оффер"), "vacancy-status-offer");
  assert.equal(vacancyStatusClass(" СБ "), "vacancy-status-security");
  assert.equal(vacancyStatusClass("поиск"), "vacancy-status-search");
  assert.equal(vacancyStatusClass("Иное"), "vacancy-status-other");
});

async function withServer(run, configOverrides = {}) {
  const storageDirectory = await mkdtemp(join(tmpdir(), "hr-app-storage-"));
  const database = openAuthDatabase(":memory:", { seedTestUsers: true, now: () => new Date("2026-11-14T09:00:00Z") });
  const businessDatabase = openBusinessDatabase(":memory:", { now: () => new Date("2026-11-14T09:00:00Z") });
  const businessStorage = createBusinessStorage(businessDatabase, { storageRoot: storageDirectory, maxFileBytes: 10 * 1024 * 1024 });
  businessStorage.ensureSyntheticSeed();
  const auth = createAuthService(database, { now: () => new Date("2026-11-14T09:00:00Z") });
  const logger = createLogger("INFO", silentOutput);
  const branding = createBrandingService({ logoPath: join(storageDirectory, "branding-logo.bin"), logger });
  const admin = createAdminService(database);
  const recovery = createRecoveryService(database, { now: () => new Date("2026-11-14T09:00:00Z"), tokenLifetimeMinutes: 30 });
  const sentMail = [];
  const mailer = { async sendRecovery(request, resetUrl) { sentMail.push({ request, resetUrl }); }, listDeliveries() { return []; } };
  const importer = createImportService({ businessStorage, logger });
  const workforce = createWorkforceService(businessDatabase, { logger, now: () => new Date("2026-11-14T09:00:00Z") });
  const server = createApp({ config: { ...config, ...configOverrides }, logger, auth, admin, recovery, mailer, businessStorage, importer, workforce, branding, startedAt: new Date("2026-11-14T09:00:00Z") });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`, { database, auth, sentMail });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    businessDatabase.close();
    database.close();
    await rm(storageDirectory, { recursive: true, force: true });
  }
}

test("readiness page and health endpoints respond", async () => {
  await withServer(async (baseUrl) => {
    const page = await fetch(`${baseUrl}/ready`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Локальная версия запущена/u);
    assert.match(page.headers.get("content-security-policy"), /default-src 'self'/u);

    const ready = await fetch(`${baseUrl}/health/ready`);
    assert.equal(ready.status, 200);
    assert.deepEqual(await ready.json(), {
      status: "ready",
      service: "HR analytics",
      environment: "test",
      startedAt: "2026-11-14T09:00:00.000Z"
    });
  });
});

test("unknown route and unsupported method return safe error states", async () => {
  await withServer(async (baseUrl) => {
    const missing = await fetch(`${baseUrl}/missing`, { redirect: "manual" });
    assert.equal(missing.status, 303);
    assert.equal(missing.headers.get("location"), "/login");

    const rejected = await fetch(`${baseUrl}/health/ready`, { method: "POST" });
    assert.equal(rejected.status, 405);
    assert.equal(rejected.headers.get("allow"), "GET, HEAD");

    const sanitized = await fetch(`${baseUrl}/health/live`, { headers: { "x-request-id": "../../private" } });
    assert.notEqual(sanitized.headers.get("x-request-id"), "../../private");
  });
});

test("production rejects foreign origins and limits automated authentication requests", async () => {
  await withServer(async (baseUrl) => {
    const foreign = await fetch(`${baseUrl}/login`, { method: "POST", headers: { origin: "https://foreign.example", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "hr.test", password: "HrSafe2026Pass" }) });
    assert.equal(foreign.status, 403);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const invalid = await fetch(`${baseUrl}/login`, { method: "POST", headers: { origin: "https://hr.example.ru", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "unknown", password: "wrong" }) });
      assert.equal(invalid.status, 401);
    }
    const limited = await fetch(`${baseUrl}/login`, { method: "POST", headers: { origin: "https://hr.example.ru", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "hr.test", password: "HrSafe2026Pass" }) });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "60");

    const firstRecovery = await fetch(`${baseUrl}/forgot-password`, { method: "POST", redirect: "manual", headers: { origin: "https://hr.example.ru", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ identifier: "unknown" }) });
    assert.equal(firstRecovery.status, 303);
    const limitedRecovery = await fetch(`${baseUrl}/forgot-password`, { method: "POST", headers: { origin: "https://hr.example.ru", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ identifier: "unknown" }) });
    assert.equal(limitedRecovery.status, 429);
  }, { appEnv: "production", publicOrigin: "https://hr.example.ru", loginSourceLimit: 2, recoverySourceLimit: 1, rateLimitWindowSeconds: 60 });
});

test("production accepts corporate-browser null origin only for a verified same-origin proxy request", async () => {
  await withServer(async (baseUrl) => {
    const corporateBrowserHeaders = {
      origin: "null",
      "sec-fetch-site": "same-origin",
      "x-forwarded-host": "hr.example.ru",
      "x-forwarded-proto": "https",
      "content-type": "application/x-www-form-urlencoded"
    };
    const accepted = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: corporateBrowserHeaders,
      body: new URLSearchParams({ login: "unknown", password: "wrong" })
    });
    assert.equal(accepted.status, 401);

    const crossSite = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { ...corporateBrowserHeaders, "sec-fetch-site": "cross-site" },
      body: new URLSearchParams({ login: "unknown", password: "wrong" })
    });
    assert.equal(crossSite.status, 403);

    const wrongDestination = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { ...corporateBrowserHeaders, "x-forwarded-host": "other.example.ru" },
      body: new URLSearchParams({ login: "unknown", password: "wrong" })
    });
    assert.equal(wrongDestination.status, 403);

    const missingOrigin = await fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: Object.fromEntries(Object.entries(corporateBrowserHeaders).filter(([name]) => name !== "origin")),
      body: new URLSearchParams({ login: "unknown", password: "wrong" })
    });
    assert.equal(missingOrigin.status, 403);
  }, { appEnv: "production", publicOrigin: "https://hr.example.ru", trustProxy: true });
});

test("email recovery link changes the password once without exposing the account", async () => {
  await withServer(async (baseUrl, { database, auth, sentMail }) => {
    const activeSession = auth.login("manager.a.test", "Manager2026Pass");
    assert.equal(activeSession.status, "success");
    const requested = await fetch(`${baseUrl}/forgot-password`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ identifier: "manager.a.test@example.local" })
    });
    assert.equal(requested.status, 303);
    assert.equal(requested.headers.get("location"), "/forgot-password?sent=1");
    assert.equal(sentMail.length, 1);
    const unknown = await fetch(`${baseUrl}/forgot-password`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ identifier: "missing@example.local" })
    });
    assert.equal(unknown.status, requested.status);
    assert.equal(unknown.headers.get("location"), requested.headers.get("location"));
    assert.equal(sentMail.length, 1);
    const resetUrl = new URL(sentMail[0].resetUrl);
    const token = new URLSearchParams(resetUrl.hash.slice(1)).get("token");
    assert.ok(token);
    assert.notEqual(database.prepare("SELECT token_hash FROM password_reset_tokens").get().token_hash, token);

    const claim = await fetch(`${baseUrl}/reset-password/claim`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }) });
    assert.equal(claim.status, 204);
    const recoveryCookie = claim.headers.get("set-cookie").split(";")[0];
    const form = await fetch(`${baseUrl}/reset-password`, { headers: { cookie: recoveryCookie } });
    assert.equal(form.status, 200);
    const formHtml = await form.text();
    assert.match(formHtml, /Сохранить новый пароль/u);
    assert.ok(!formHtml.includes(token));

    const mismatch = await fetch(`${baseUrl}/reset-password`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: recoveryCookie },
      body: new URLSearchParams({ newPassword: "NewPassword2026", repeatedPassword: "OtherPassword2026" })
    });
    assert.equal(mismatch.status, 422);
    assert.match(await mismatch.text(), /Пароли не совпадают/u);

    const reset = await fetch(`${baseUrl}/reset-password`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: recoveryCookie },
      body: new URLSearchParams({ newPassword: "NewPassword2026", repeatedPassword: "NewPassword2026" })
    });
    assert.equal(reset.status, 200);
    assert.match(await reset.text(), /Новый пароль сохранён/u);
    assert.equal(auth.getSession(activeSession.session.token), null);

    const reused = await fetch(`${baseUrl}/reset-password`, { headers: { cookie: recoveryCookie } });
    assert.match(await reused.text(), /Ссылка недействительна/u);
    assert.equal((await fetch(`${baseUrl}/login`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "manager.a.test", password: "Manager2026Pass" }) })).status, 401);
    assert.equal((await fetch(`${baseUrl}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "manager.a.test", password: "NewPassword2026" }) })).status, 303);
  });
});

test("production recovery uses the public HTTPS origin and a Secure token cookie", async () => {
  await withServer(async (baseUrl, { sentMail }) => {
    const response = await fetch(`${baseUrl}/forgot-password`, {
      method: "POST",
      redirect: "manual",
      headers: { origin: "https://hr.example.ru", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ identifier: "manager.a.test" })
    });
    assert.equal(response.status, 303);
    assert.equal(sentMail.length, 1);
    assert.match(sentMail[0].resetUrl, /^https:\/\/hr\.example\.ru\/reset-password#token=/u);
    const token = new URLSearchParams(new URL(sentMail[0].resetUrl).hash.slice(1)).get("token");
    const claim = await fetch(`${baseUrl}/reset-password/claim`, { method: "POST", headers: { origin: "https://hr.example.ru", "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ token }) });
    assert.match(claim.headers.get("set-cookie"), /HttpOnly; SameSite=Strict; Max-Age=1800; Secure/u);
  }, { appEnv: "production", publicOrigin: "https://hr.example.ru", passwordResetMinutes: 30 });
});

test("readiness reports a missing or stale backup without exposing paths", async () => {
  await withServer(async (baseUrl) => {
    const response = await fetch(`${baseUrl}/health/ready`);
    assert.equal(response.status, 503);
    assert.deepEqual((await response.json()).reason, "backup_stale");
  }, { backupStatusPath: join(tmpdir(), "missing-hr-backup-status.json"), backupMaxAgeHours: 24 });
});

test("roles receive their start page and direct links are checked on the server", async () => {
  await withServer(async (baseUrl) => {
    const login = await fetch(`${baseUrl}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ login: "manager.a.test", password: "Manager2026Pass" })
    });
    assert.equal(login.status, 303);
    assert.equal(login.headers.get("location"), "/dashboard?department=A");
    const cookie = login.headers.get("set-cookie").split(";")[0];

    const own = await fetch(`${baseUrl}/dashboard?department=A`, { headers: { cookie } });
    assert.equal(own.status, 200);
    assert.match(await own.text(), /Подразделение A/u);

    const foreign = await fetch(`${baseUrl}/dashboard?department=B`, { headers: { cookie } });
    assert.equal(foreign.status, 403);
    assert.match(await foreign.text(), /Нет доступа/u);

    const users = await fetch(`${baseUrl}/users`, { headers: { cookie } });
    assert.equal(users.status, 403);
  });
});

test("HR grants several department scopes with checkboxes and the server enforces the selection", async () => {
  await withServer(async (baseUrl) => {
    const hrLogin = await fetch(`${baseUrl}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "hr.test", password: "HrSafe2026Pass" }) });
    const hrCookie = hrLogin.headers.get("set-cookie").split(";")[0];
    const editPage = await fetch(`${baseUrl}/users/test-manager-a`, { headers: { cookie: hrCookie } });
    const editHtml = await editPage.text();
    assert.match(editHtml, /type="checkbox" name="departmentCodes"/u);
    const csrf = editHtml.match(/name="csrf" value="([^"]+)"/u)?.[1];
    const form = new URLSearchParams({ csrf, firstName: "Анна", lastName: "Волкова", email: "manager.a.test@example.local", login: "manager.a.test", role: "MANAGER" });
    form.append("departmentCodes", "A");
    form.append("departmentCodes", "B");
    const saved = await fetch(`${baseUrl}/users/test-manager-a`, { method: "POST", redirect: "manual", headers: { cookie: hrCookie, "content-type": "application/x-www-form-urlencoded" }, body: form });
    assert.equal(saved.status, 303);

    const managerLogin = await fetch(`${baseUrl}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "manager.a.test", password: "Manager2026Pass" }) });
    const managerCookie = managerLogin.headers.get("set-cookie").split(";")[0];
    assert.equal((await fetch(`${baseUrl}/dashboard?department=A`, { headers: { cookie: managerCookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/dashboard?department=B`, { headers: { cookie: managerCookie } })).status, 200);
    assert.equal((await fetch(`${baseUrl}/dashboard?department=COMPANY`, { headers: { cookie: managerCookie } })).status, 403);
  });
});

test("HR and director receive the agreed menus and start pages", async () => {
  await withServer(async (baseUrl) => {
    const loginAs = async (login, password) => fetch(`${baseUrl}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ login, password })
    });

    const hrLogin = await loginAs("hr.test", "HrSafe2026Pass");
    assert.equal(hrLogin.headers.get("location"), "/users");
    const hrCookie = hrLogin.headers.get("set-cookie").split(";")[0];
    const hrPage = await fetch(`${baseUrl}/users`, { headers: { cookie: hrCookie } });
    const hrHtml = await hrPage.text();
    assert.match(hrHtml, /Дашборд персонала/u);
    assert.doesNotMatch(hrHtml, /Планирование персонала/u);
    assert.match(hrHtml, /Загрузка данных/u);
    assert.match(hrHtml, /Пользователи/u);

    const directorLogin = await loginAs("director.test", "Director2026Pass");
    assert.equal(directorLogin.headers.get("location"), "/dashboard?department=COMPANY");
    const directorCookie = directorLogin.headers.get("set-cookie").split(";")[0];
    const directorPage = await fetch(`${baseUrl}/dashboard?scope=company`, { headers: { cookie: directorCookie } });
    const directorHtml = await directorPage.text();
    assert.match(directorHtml, /Компания/u);
    assert.match(directorHtml, /Дашборд персонала/u);
    assert.doesNotMatch(directorHtml, /Планирование персонала/u);
    assert.doesNotMatch(directorHtml, /Загрузка данных/u);
    assert.doesNotMatch(directorHtml, /Пользователи/u);

    const managerLogin = await loginAs("manager.a.test", "Manager2026Pass");
    const managerCookie = managerLogin.headers.get("set-cookie").split(";")[0];
    const managerHtml = await (await fetch(`${baseUrl}/dashboard?department=A`, { headers: { cookie: managerCookie } })).text();
    assert.match(managerHtml, /Дашборд персонала/u);
    assert.doesNotMatch(managerHtml, /href="\/uploads"|href="\/users"|href="\/branding"/u);
  });
});

test("HR uploads a persistent logo while other roles are denied", async () => {
  await withServer(async (baseUrl) => {
    const loginAs = async (login, password) => fetch(`${baseUrl}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login, password }) });
    const hrLogin = await loginAs("hr.test", "HrSafe2026Pass");
    const hrCookie = hrLogin.headers.get("set-cookie").split(";")[0];
    const page = await fetch(`${baseUrl}/branding`, { headers: { cookie: hrCookie } });
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /Логотип сервиса/u);
    const csrf = html.match(/name="csrf" value="([^"]+)"/u)?.[1];
    const upload = new FormData();
    upload.set("csrf", csrf);
    upload.set("file", new Blob([Buffer.from([137,80,78,71,13,10,26,10,0])], { type: "image/png" }), "logo.png");
    const saved = await fetch(`${baseUrl}/branding/logo`, { method: "POST", redirect: "manual", headers: { cookie: hrCookie }, body: upload });
    assert.equal(saved.status, 303);
    const logo = await fetch(`${baseUrl}/brand-logo`);
    assert.equal(logo.headers.get("content-type"), "image/png");
    assert.equal((await logo.arrayBuffer()).byteLength, 9);

    const directorLogin = await loginAs("director.test", "Director2026Pass");
    const directorCookie = directorLogin.headers.get("set-cookie").split(";")[0];
    assert.equal((await fetch(`${baseUrl}/branding`, { headers: { cookie: directorCookie } })).status, 403);
  });
});

test("invalid CSRF does not end an active session", async () => {
  await withServer(async (baseUrl) => {
    const login = await fetch(`${baseUrl}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ login: "hr.test", password: "HrSafe2026Pass" })
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const rejected = await fetch(`${baseUrl}/logout`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: "invalid" })
    });
    assert.equal(rejected.status, 403);
    const stillActive = await fetch(`${baseUrl}/users`, { headers: { cookie } });
    assert.equal(stillActive.status, 200);
  });
});

test("HR can inspect and download a stored version while manager is denied", async () => {
  await withServer(async (baseUrl) => {
    const loginAs = async (login, password) => fetch(`${baseUrl}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ login, password })
    });
    const hrLogin = await loginAs("hr.test", "HrSafe2026Pass");
    const hrCookie = hrLogin.headers.get("set-cookie").split(";")[0];
    const storage = await fetch(`${baseUrl}/uploads`, { headers: { cookie: hrCookie } });
    assert.equal(storage.status, 200);
    assert.match(await storage.text(), /seed-movement-2026-08-v1/u);

    const original = await fetch(`${baseUrl}/uploads/versions/seed-movement-2026-08-v1/original`, { headers: { cookie: hrCookie } });
    assert.equal(original.status, 200);
    assert.match(original.headers.get("content-disposition"), /synthetic-movement-2026-08.json/u);
    assert.match(await original.text(), /"synthetic": true/u);

    const managerLogin = await loginAs("manager.a.test", "Manager2026Pass");
    const managerCookie = managerLogin.headers.get("set-cookie").split(";")[0];
    const denied = await fetch(`${baseUrl}/uploads/versions/seed-movement-2026-08-v1/original`, { headers: { cookie: managerCookie } });
    assert.equal(denied.status, 403);
    assert.match(await denied.text(), /Нет доступа/u);
  });
});

test("temporary account can access only the password change page", async () => {
  await withServer(async (baseUrl) => {
    const login = await fetch(`${baseUrl}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ login: "first.login.test", password: "Temporary2026" })
    });
    assert.equal(login.headers.get("location"), "/change-password");
    const cookie = login.headers.get("set-cookie").split(";")[0];

    const direct = await fetch(`${baseUrl}/dashboard?department=A`, { redirect: "manual", headers: { cookie } });
    assert.equal(direct.status, 303);
    assert.equal(direct.headers.get("location"), "/change-password");
  });
});

test("mandatory password change persists, validates input and logout ends the session", async () => {
  await withServer(async (baseUrl) => {
    const login = await fetch(`${baseUrl}/login`, {
      method: "POST",
      redirect: "manual",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ login: "first.login.test", password: "Temporary2026" })
    });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const changePage = await fetch(`${baseUrl}/change-password`, { headers: { cookie } });
    const changeHtml = await changePage.text();
    const csrf = changeHtml.match(/name="csrf" value="([^"]+)"/u)?.[1];
    assert.ok(csrf);

    const mismatch = await fetch(`${baseUrl}/change-password`, {
      method: "POST",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, currentPassword: "Temporary2026", newPassword: "Changed2026Pass", repeatedPassword: "another" })
    });
    assert.equal(mismatch.status, 422);
    assert.match(await mismatch.text(), /Пароли не совпадают/u);

    const changed = await fetch(`${baseUrl}/change-password`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, currentPassword: "Temporary2026", newPassword: "Changed2026Pass", repeatedPassword: "Changed2026Pass" })
    });
    assert.equal(changed.status, 303);
    assert.match(changed.headers.get("location"), /dashboard\?department=A&passwordChanged=1/u);

    const dashboard = await fetch(`${baseUrl}${changed.headers.get("location")}`, { headers: { cookie } });
    const dashboardHtml = await dashboard.text();
    assert.match(dashboardHtml, /Пароль успешно изменён/u);
    const logoutCsrf = dashboardHtml.match(/name="csrf" value="([^"]+)"/u)?.[1];
    assert.ok(logoutCsrf);

    const logout = await fetch(`${baseUrl}/logout`, {
      method: "POST",
      redirect: "manual",
      headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf: logoutCsrf })
    });
    assert.equal(logout.status, 303);
    assert.match(logout.headers.get("set-cookie"), /Max-Age=0/u);

    const afterLogout = await fetch(`${baseUrl}/dashboard?department=A`, { redirect: "manual", headers: { cookie } });
    assert.equal(afterLogout.status, 303);
    assert.equal(afterLogout.headers.get("location"), "/login");
  });
});

test("known and unknown login receive the same invalid-credential message", async () => {
  await withServer(async (baseUrl) => {
    const submit = (login) => fetch(`${baseUrl}/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ login, password: "wrong-password" })
    });
    const known = await submit("hr.test");
    const unknown = await submit("missing.test");
    assert.equal(known.status, 401);
    assert.equal(unknown.status, 401);
    assert.match(await known.text(), /Неверный логин или пароль/u);
    assert.match(await unknown.text(), /Неверный логин или пароль/u);
  });
});

test("HR completes upload, mapping, preview and publication through HTTP", async () => {
  await withServer(async (baseUrl) => {
    const login = await fetch(`${baseUrl}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "hr.test", password: "HrSafe2026Pass" }) });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const uploads = await fetch(`${baseUrl}/uploads`, { headers: { cookie } });
    const csrf = (await uploads.text()).match(/name="csrf" value="([^"]+)"/u)?.[1];
    const multipart = new FormData(); multipart.set("csrf", csrf); multipart.set("period", "2026-10"); multipart.set("file", new Blob([createMovementTemplate("2026-10")]), "acceptance.xlsx");
    const queuedResponse = await fetch(`${baseUrl}/uploads/preview`, { method: "POST", redirect: "manual", headers: { cookie }, body: multipart });
    assert.equal(queuedResponse.status, 303);
    assert.match(queuedResponse.headers.get("location"), /^\/uploads\/jobs\//u);
    let mappingHtml = "";
    for (let attempt = 0; attempt < 50; attempt += 1) {
      const mappingResponse = await fetch(`${baseUrl}${queuedResponse.headers.get("location")}`, { headers: { cookie } });
      mappingHtml = await mappingResponse.text();
      if (mappingHtml.includes("Сопоставьте столбцы")) break;
      assert.match(mappingHtml, /Ожидает проверки|Проверка выполняется/u);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.match(mappingHtml, /Сопоставьте столбцы/u);
    const draftId = mappingHtml.match(/name="draftId" value="([^"]+)"/u)?.[1];
    const headers = ["Код подразделения", "Период", "Численность", "Приёмы", "Увольнения", "Текучесть", "Прирост"];
    const mappingForm = new URLSearchParams({ csrf, draftId, headerCount: String(headers.length) });
    headers.forEach((header, index) => { mappingForm.set(`header_${index}`, header); mappingForm.set(`map_${index}`, header); });
    const previewResponse = await fetch(`${baseUrl}/uploads/mapping`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: mappingForm });
    assert.equal(previewResponse.status, 200);
    const previewHtml = await previewResponse.text();
    assert.match(previewHtml, /Добавлено значений/u);
    const previewId = previewHtml.match(/name="previewId" value="([^"]+)"/u)?.[1];
    const published = await fetch(`${baseUrl}/uploads/publish`, { method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, previewId, uploadId: "", correctionReason: "" }) });
    assert.equal(published.status, 303);
    const history = await fetch(`${baseUrl}${published.headers.get("location")}`, { headers: { cookie } });
    assert.match(await history.text(), /acceptance.xlsx/u);
  });
});

test("three roles can use the dashboard while planning remains unavailable", async () => {
  await withServer(async (baseUrl) => {
    const loginAs = async (login, password) => fetch(`${baseUrl}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login, password }) });
    const managerLogin = await loginAs("manager.a.test", "Manager2026Pass");
    const managerCookie = managerLogin.headers.get("set-cookie").split(";")[0];
    const dashboard = await fetch(`${baseUrl}/dashboard?department=A&period=2026-09&compare=2026-08`, { headers: { cookie: managerCookie } });
    const dashboardHtml = await dashboard.text();
    assert.match(dashboardHtml, /Прирост с начала года/u);
    assert.match(dashboardHtml, /synthetic-closed/u);
    assert.match(dashboardHtml, /HR аналитика/u);
    assert.match(dashboardHtml, /Дашборд персонала/u);
    assert.doesNotMatch(dashboardHtml, /Аналитика персонала/u);
    assert.match(dashboardHtml, /class="dashboard-filter-logo"/u);
    assert.match(dashboardHtml, /class="dashboard-heading"><h1>HR аналитика<\/h1><p>Период:/u);
    assert.doesNotMatch(dashboardHtml, /<aside class="sidebar"><div class="brand">/u);
    assert.match(dashboardHtml, /data-sidebar-toggle/u);
    assert.match(dashboardHtml, /Период: январь — сентябрь 2026/u);
    assert.match(dashboardHtml, /name="month"/u);
    assert.match(dashboardHtml, /name="year"/u);
    assert.doesNotMatch(dashboardHtml, /name="periodType"|>Режим</u);
    assert.match(dashboardHtml, /name="compare"/u);
    assert.match(dashboardHtml, /<option value="2025-09"[^>]*>Сентябрь 2025<\/option>/u);
    assert.match(dashboardHtml, /Сентябрь 2026 и Август 2026/u);
    assert.match(dashboardHtml, /class="comparison-value"><strong>/u);
    assert.doesNotMatch(dashboardHtml, /<td>Вакансии<\/td>|<td>План укомплектованности<\/td>|<td>Плановая численность<\/td>/u);
    assert.match(dashboardHtml, /Численность на конец месяца/u);
    assert.match(dashboardHtml, /Приёмы и увольнения по месяцам/u);
    assert.match(dashboardHtml, /class="dashboard-line-chart"/u);
    assert.match(dashboardHtml, /class="dashboard-line-month"/u);
    assert.match(dashboardHtml, /class="movement-chart"/u);
    assert.match(dashboardHtml, /Количество вакансий/u);
    assert.match(dashboardHtml, /Количество сотрудников на ИС/u);
    assert.doesNotMatch(dashboardHtml, /Планирование персонала/u);
    assert.match(dashboardHtml, /Список по подразделениям/u);
    assert.match(dashboardHtml, /Причины увольнений/u);
    assert.match(dashboardHtml, /Группы стажа|За выбранный период данных о причинах увольнений нет/u);
    assert.match(dashboardHtml, /Синтетическая вакансия/u);
    assert.doesNotMatch(dashboardHtml, /№ SYN-001/u);
    assert.match(dashboardHtml, /15,0<\/span><span class="metric-unit">%/u);
    assert.match(dashboardHtml, /class="turnover-plan"><small>План<\/small><strong>Нет данных<\/strong>/u);
    assert.match(dashboardHtml, /Прирост с начала года[\s\S]*?<div class="growth-value"><strong>\+4<\/strong><small>чел\.<\/small>/u);
    assert.match(dashboardHtml, /Укомплектованность[\s\S]*?97,0<\/span><span class="metric-unit">%[\s\S]*?<small>План<\/small><strong>Нет данных<\/strong>[\s\S]*?<small>Откл\.<\/small><strong>Нет данных<\/strong>/u);
    assert.match(dashboardHtml, /class="turnover-deviation neutral"><small>Откл\.<\/small><strong>Нет данных<\/strong>/u);
    assert.match(dashboardHtml, /п\. п\./u);
    assert.doesNotMatch(dashboardHtml, /class="brand"[^>]*>[\s\S]*?<span>Аналитика по движению сотрудников<\/span>/u);
    assert.ok(dashboardHtml.indexOf('class="dashboard-totals"') < dashboardHtml.indexOf('class="dashboard-analysis"'));
    assert.ok(dashboardHtml.indexOf('class="termination-reasons"') < dashboardHtml.indexOf('class="dashboard-panel vacancy-register"'));
    assert.match(dashboardHtml, /class="metric-number"/u);
    assert.match(dashboardHtml, /class="metric-unit">чел\.<\/span>/u);
    const stylesheet = await fetch(`${baseUrl}/app.css`);
    const stylesheetText = await stylesheet.text();
    assert.match(stylesheetText, /\.dashboard-layout\{display:grid;grid-template-columns:220px/u);
    assert.match(stylesheetText, /\.workspace-header\.actions-only\{justify-content:flex-end/u);
    assert.match(stylesheetText, /\.app-shell\.sidebar-collapsed\{grid-template-columns:minmax\(0,1fr\)\}/u);
    assert.match(stylesheetText, /\.sidebar-collapsed>\.workspace\{grid-column:1;width:100%;max-width:none\}/u);
    assert.match(stylesheetText, /\.sidebar-collapsed \.dashboard-layout,\.sidebar-collapsed \.dashboard-content/u);
    assert.match(stylesheetText, /\.sidebar-collapsed \.dashboard-kpis>\*,\.sidebar-collapsed \.dashboard-totals>\*/u);
    const clientScript = await fetch(`${baseUrl}/auth.js`);
    const clientScriptText = await clientScript.text();
    assert.match(clientScriptText, /hr-analytics-sidebar-collapsed/u);
    assert.doesNotMatch(clientScriptText, /select\[name="periodType"\]|comparison\.value = ""/u);
    assert.match(stylesheetText, /\.dashboard-kpi\.green/u);
    assert.match(stylesheetText, /\.dashboard-kpi\.blue/u);
    assert.match(stylesheetText, /\.dashboard-total\.yellow/u);
    assert.match(stylesheetText, /\.negative strong[^}]*#f59e5b/u);
    assert.match(stylesheetText, /\.headcount-kpi \.headcount-value>\.metric-number\{font-weight:750\}/u);
    assert.match(stylesheetText, /\.dashboard-analysis\{grid-template-columns:repeat\(2,minmax\(0,1fr\)\);width:100%\}/u);
    assert.match(stylesheetText, /\.turnover-plan\{[^}]*rgba\(183,192,208,\.08\)[^}]*border-radius:9px/u);
    assert.match(stylesheetText, /\.movement-summary h2\{min-height:42px[^}]*font-size:16px/u);
    assert.match(stylesheetText, /\.dashboard-totals\{grid-template-columns:minmax\(260px,1\.6fr\) repeat\(3,minmax\(0,1fr\)\)\}/u);
    assert.match(stylesheetText, /\.turnover-plan\{[^}]*min-width:118px[^}]*margin-top:14px/u);
    assert.match(stylesheetText, /\.vacancy-table table\{width:100%;min-width:760px;table-layout:fixed\}/u);
    assert.match(stylesheetText, /\.tenure-0\{background:#d5b96a\}/u);
    assert.match(stylesheetText, /\.tenure-2\{background:#52b8ff\}/u);
    assert.match(stylesheetText, /\.turnover-deviation\.favorable strong\{color:#62d6a5\}/u);
    assert.match(stylesheetText, /\.turnover-deviation\.unfavorable strong\{color:#f59e5b\}/u);
    assert.match(stylesheetText, /\.dashboard-comparison \.comparison-value strong\{[^}]*font-size:14px[^}]*font-weight:700/u);
    assert.match(stylesheetText, /\.director-overview \.director-value[^\n]*font-size:14px[^\n]*font-weight:700/u);
    assert.doesNotMatch(dashboardHtml, /class="vacancy-groups"/u);
    assert.match(stylesheetText, /@media\(max-width:600px\)\{\.dashboard-filter-form\{grid-template-columns:1fr\}/u);

    const selectedByMonthAndYear = await fetch(`${baseUrl}/dashboard?department=A&month=09&year=2026`, { headers: { cookie: managerCookie } });
    const selectedHtml = await selectedByMonthAndYear.text();
    assert.match(selectedHtml, /Период: январь — сентябрь 2026/u);
    assert.match(selectedHtml, /<option value="09" selected>Сентябрь<\/option>/u);

    const negativeDashboard = await fetch(`${baseUrl}/dashboard?department=A&period=2025-09`, { headers: { cookie: managerCookie } });
    const negativeHtml = await negativeDashboard.text();
    assert.match(negativeHtml, /<aside class="negative">[\s\S]*?<strong>-2<\/strong>/u);
    assert.match(negativeHtml, /<span class="negative"><strong>-1<\/strong><small>Баланс<\/small>/u);

    const planning = await fetch(`${baseUrl}/planning`, { headers: { cookie: managerCookie } });
    assert.equal(planning.status, 404);

    const directorLogin = await loginAs("director.test", "Director2026Pass");
    const directorCookie = directorLogin.headers.get("set-cookie").split(";")[0];
    const directorDashboard = await fetch(`${baseUrl}/dashboard?period=2026-09&compare=2025-09`, { headers: { cookie: directorCookie } });
    const directorDashboardHtml = await directorDashboard.text();
    assert.match(directorDashboardHtml, /HR аналитика/u);
    assert.match(directorDashboardHtml, /Период: январь — сентябрь 2026 · Компания/u);
    assert.match(directorDashboardHtml, /Подразделение A/u);
    assert.match(directorDashboardHtml, /Подразделение B/u);
    assert.match(directorDashboardHtml, /Сводка по подразделениям/u);
    assert.doesNotMatch(directorDashboardHtml, /Сводка исполнительного директора|Компания и подразделения/u);
    assert.match(directorDashboardHtml, /class="director-value"/u);
    assert.match(directorDashboardHtml, /<div class="profile-card">[\s\S]*?<strong>Демидов Игорь<\/strong>[\s\S]*?<\/div><\/div>/u);
    assert.doesNotMatch(directorDashboardHtml, /<div class="profile-card">[\s\S]*?>ИД<\/span>/u);

    const annualDashboard = await fetch(`${baseUrl}/dashboard?department=COMPANY&periodType=YEAR&year=2026&compare=2025`, { headers: { cookie: directorCookie } });
    assert.equal(annualDashboard.status, 200);
    const annualHtml = await annualDashboard.text();
    assert.doesNotMatch(annualHtml, /name="periodType"|Численность на конец года|Численность персонала по годам/u);
    assert.match(annualHtml, /name="month"/u);
    assert.match(annualHtml, /Сводка по подразделениям/u);

    const missingComparison = await fetch(`${baseUrl}/dashboard?period=2026-09&compare=2024-09`, { headers: { cookie: directorCookie } });
    assert.match(await missingComparison.text(), /Нет данных/u);

    const deniedEdit = await fetch(`${baseUrl}/planning/save`, { method: "POST", headers: { cookie: directorCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams() });
    assert.equal(deniedEdit.status, 404);

    const hrLogin = await loginAs("hr.test", "HrSafe2026Pass");
    const hrCookie = hrLogin.headers.get("set-cookie").split(";")[0];
    const hrPlanning = await fetch(`${baseUrl}/planning`, { headers: { cookie: hrCookie } });
    assert.equal(hrPlanning.status, 404);
  });
});

test("removed planning endpoints are unavailable to managers", async () => {
  await withServer(async (baseUrl) => {
    const login = await fetch(`${baseUrl}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "manager.a.test", password: "Manager2026Pass" }) });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const planning = await fetch(`${baseUrl}/planning`, { headers: { cookie } });
    assert.equal(planning.status, 404);
    const save = await fetch(`${baseUrl}/planning/save`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams() });
    assert.equal(save.status, 404);
    const confirm = await fetch(`${baseUrl}/planning/old-plan/confirm`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams() });
    assert.equal(confirm.status, 404);
  });
});

test("only HR can change retention settings and current published data cannot be deleted", async () => {
  await withServer(async (baseUrl) => {
    const loginAs = async (login, password) => fetch(`${baseUrl}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login, password }) });
    const managerLogin = await loginAs("manager.a.test", "Manager2026Pass");
    const managerCookie = managerLogin.headers.get("set-cookie").split(";")[0];
    const managerDenied = await fetch(`${baseUrl}/uploads/retention/settings`, { method: "POST", headers: { cookie: managerCookie } });
    assert.equal(managerDenied.status, 403);

    const hrLogin = await loginAs("hr.test", "HrSafe2026Pass");
    const hrCookie = hrLogin.headers.get("set-cookie").split(";")[0];
    const uploads = await fetch(`${baseUrl}/uploads`, { headers: { cookie: hrCookie } });
    const uploadsHtml = await uploads.text();
    const csrf = uploadsHtml.match(/name="csrf" value="([^"]+)"/u)?.[1];
    assert.match(uploadsHtml, /Управляемая очистка/u);
    assert.match(uploadsHtml, /Автоматически ничего не удаляется/u);

    const update = await fetch(`${baseUrl}/uploads/retention/settings`, {
      method: "POST", redirect: "manual", headers: { cookie: hrCookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, months: "12" })
    });
    assert.equal(update.status, 303);
    const updated = await fetch(`${baseUrl}${update.headers.get("location")}`, { headers: { cookie: hrCookie } });
    assert.match(await updated.text(), /value="12" required/u);

    const protectedDelete = await fetch(`${baseUrl}/uploads/retention/delete`, {
      method: "POST", redirect: "manual", headers: { cookie: hrCookie, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ csrf, kind: "UPLOAD", id: "seed-director-history", confirmation: "DELETE" })
    });
    assert.equal(protectedDelete.status, 303);
    const protectedResult = await fetch(`${baseUrl}${protectedDelete.headers.get("location")}`, { headers: { cookie: hrCookie } });
    assert.match(await protectedResult.text(), /последний опубликованный период/u);
  });
});
