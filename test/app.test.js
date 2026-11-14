import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { createApp } from "../src/app.js";
import { createLogger } from "../src/logger.js";

const config = { appName: "HR analytics", appEnv: "test" };
const silentOutput = { log() {}, warn() {}, error() {} };

async function withServer(run) {
  const server = createApp({ config, logger: createLogger("INFO", silentOutput), startedAt: new Date("2026-11-14T09:00:00Z") });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test("readiness page and health endpoints respond", async () => {
  await withServer(async (baseUrl) => {
    const page = await fetch(baseUrl);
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
    const missing = await fetch(`${baseUrl}/missing`);
    assert.equal(missing.status, 404);
    const missingBody = await missing.json();
    assert.equal(missingBody.message, "Страница не найдена");
    assert.ok(missingBody.requestId);

    const rejected = await fetch(`${baseUrl}/health/ready`, { method: "POST" });
    assert.equal(rejected.status, 405);
    assert.equal(rejected.headers.get("allow"), "GET, HEAD");

    const sanitized = await fetch(`${baseUrl}/health/live`, { headers: { "x-request-id": "../../private" } });
    assert.notEqual(sanitized.headers.get("x-request-id"), "../../private");
  });
});
