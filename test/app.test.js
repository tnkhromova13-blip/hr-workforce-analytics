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
import { openBusinessDatabase } from "../src/business/database.js";
import { createBusinessStorage } from "../src/business/storage.js";
import { createWorkforceService } from "../src/business/workforce.js";
import { createImportService } from "../src/import/service.js";
import { createMovementTemplate } from "../src/import/xlsx.js";
import { createLogger } from "../src/logger.js";

const config = { appName: "HR analytics", appEnv: "test" };
const silentOutput = { log() {}, warn() {}, error() {} };

async function withServer(run) {
  const storageDirectory = await mkdtemp(join(tmpdir(), "hr-app-storage-"));
  const database = openAuthDatabase(":memory:", { seedTestUsers: true, now: () => new Date("2026-11-14T09:00:00Z") });
  const businessDatabase = openBusinessDatabase(":memory:", { now: () => new Date("2026-11-14T09:00:00Z") });
  const businessStorage = createBusinessStorage(businessDatabase, { storageRoot: storageDirectory, maxFileBytes: 10 * 1024 * 1024 });
  businessStorage.ensureSyntheticSeed();
  const auth = createAuthService(database, { now: () => new Date("2026-11-14T09:00:00Z") });
  const logger = createLogger("INFO", silentOutput);
  const admin = createAdminService(database);
  const importer = createImportService({ businessStorage, logger });
  const workforce = createWorkforceService(businessDatabase, { logger, now: () => new Date("2026-11-14T09:00:00Z") });
  const server = createApp({ config, logger, auth, admin, businessStorage, importer, workforce, startedAt: new Date("2026-11-14T09:00:00Z") });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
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
    assert.match(hrHtml, /Планирование персонала/u);
    assert.match(hrHtml, /Загрузка данных/u);
    assert.match(hrHtml, /Пользователи/u);

    const directorLogin = await loginAs("director.test", "Director2026Pass");
    assert.equal(directorLogin.headers.get("location"), "/dashboard?scope=company");
    const directorCookie = directorLogin.headers.get("set-cookie").split(";")[0];
    const directorPage = await fetch(`${baseUrl}/dashboard?scope=company`, { headers: { cookie: directorCookie } });
    const directorHtml = await directorPage.text();
    assert.match(directorHtml, /Вся компания/u);
    assert.doesNotMatch(directorHtml, /Загрузка данных/u);
    assert.doesNotMatch(directorHtml, /Пользователи/u);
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
    const mappingResponse = await fetch(`${baseUrl}/uploads/preview`, { method: "POST", headers: { cookie }, body: multipart });
    assert.equal(mappingResponse.status, 200);
    const mappingHtml = await mappingResponse.text();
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

test("three roles complete the dashboard and plan confirmation scenario", async () => {
  await withServer(async (baseUrl) => {
    const loginAs = async (login, password) => fetch(`${baseUrl}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login, password }) });
    const managerLogin = await loginAs("manager.a.test", "Manager2026Pass");
    const managerCookie = managerLogin.headers.get("set-cookie").split(";")[0];
    const dashboard = await fetch(`${baseUrl}/dashboard?department=A&period=2026-09&compare=2026-08`, { headers: { cookie: managerCookie } });
    const dashboardHtml = await dashboard.text();
    assert.match(dashboardHtml, /Прирост с начала года/u);
    assert.match(dashboardHtml, /\+3 п\. п\./u);
    assert.match(dashboardHtml, /synthetic-closed/u);
    assert.match(dashboardHtml, /История опубликованных значений/u);
    assert.match(dashboardHtml, /class="chart-point"/u);

    const planning = await fetch(`${baseUrl}/planning`, { headers: { cookie: managerCookie } });
    const planningHtml = await planning.text();
    const csrf = planningHtml.match(/name="csrf" value="([^"]+)"/u)?.[1];
    const planId = planningHtml.match(/action="\/planning\/([^/]+)\/confirm"/u)?.[1];
    const version = planningHtml.match(new RegExp(`action="/planning/${planId}/confirm"[\\s\\S]*?name="expectedVersion" value="(\\d+)"`, "u"))?.[1];
    assert.ok(csrf && planId && version);
    assert.match(planningHtml, /Укомплектованность/u);
    assert.match(planningHtml, /Изменить план/u);
    const confirmed = await fetch(`${baseUrl}/planning/${planId}/confirm`, { method: "POST", redirect: "manual", headers: { cookie: managerCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, expectedVersion: version }) });
    assert.equal(confirmed.status, 303);

    const directorLogin = await loginAs("director.test", "Director2026Pass");
    const directorCookie = directorLogin.headers.get("set-cookie").split(";")[0];
    const directorPlanning = await fetch(`${baseUrl}/planning`, { headers: { cookie: directorCookie } });
    const directorHtml = await directorPlanning.text();
    assert.match(directorHtml, /Подтверждён/u);
    assert.match(directorHtml, /Только просмотр/u);
    assert.match(directorHtml, /<strong>B<\/strong>/u);
    assert.doesNotMatch(directorHtml, />Подтвердить</u);

    const directorDashboard = await fetch(`${baseUrl}/dashboard?period=2026-09&compare=2025-09`, { headers: { cookie: directorCookie } });
    const directorDashboardHtml = await directorDashboard.text();
    assert.match(directorDashboardHtml, /Сводка исполнительного директора/u);
    assert.match(directorDashboardHtml, /Разрез компании/u);
    assert.match(directorDashboardHtml, /Подразделение A/u);
    assert.match(directorDashboardHtml, /Подразделение B/u);

    const missingComparison = await fetch(`${baseUrl}/dashboard?period=2026-09&compare=2024-09`, { headers: { cookie: directorCookie } });
    assert.match(await missingComparison.text(), /Нет данных/u);

    const deniedEdit = await fetch(`${baseUrl}/planning/save`, { method: "POST", headers: { cookie: directorCookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: directorHtml.match(/name="csrf" value="([^"]+)"/u)?.[1], departmentCode: "A", month: "2026-12", plannedHeadcount: "60", expectedVersion: "1" }) });
    assert.equal(deniedEdit.status, 403);
    assert.match(await deniedEdit.text(), /только руководитель своего подразделения/u);

    const hrLogin = await loginAs("hr.test", "HrSafe2026Pass");
    const hrCookie = hrLogin.headers.get("set-cookie").split(";")[0];
    const hrPlanning = await fetch(`${baseUrl}/planning`, { headers: { cookie: hrCookie } });
    assert.match(await hrPlanning.text(), /Подтверждён/u);
  });
});

test("manager form keeps invalid input and foreign plan remains protected", async () => {
  await withServer(async (baseUrl) => {
    const login = await fetch(`${baseUrl}/login`, { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ login: "manager.a.test", password: "Manager2026Pass" }) });
    const cookie = login.headers.get("set-cookie").split(";")[0];
    const planning = await fetch(`${baseUrl}/planning`, { headers: { cookie } });
    const html = await planning.text();
    const csrf = html.match(/name="csrf" value="([^"]+)"/u)?.[1];
    const version = html.match(/name="month" value="2026-12"[\s\S]*?name="expectedVersion" value="(\d+)"/u)?.[1] || html.match(/name="expectedVersion" value="(\d+)"[\s\S]*?name="plannedHeadcount"/u)?.[1];
    const invalid = await fetch(`${baseUrl}/planning/save`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, departmentCode: "A", month: "2026-12", plannedHeadcount: "", expectedVersion: version || "1" }) });
    assert.equal(invalid.status, 422);
    const invalidHtml = await invalid.text();
    assert.match(invalidHtml, /План не сохранён/u);
    assert.match(invalidHtml, /Последнее сохранённое значение осталось без изменений/u);
    const foreign = await fetch(`${baseUrl}/planning/save`, { method: "POST", headers: { cookie, "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf, departmentCode: "B", month: "2026-12", plannedHeadcount: "44", expectedVersion: "0" }) });
    assert.equal(foreign.status, 403);
    assert.match(await foreign.text(), /только руководитель своего подразделения/u);
  });
});
