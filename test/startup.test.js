import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { start } from "../src/server.js";

const silentOutput = { log() {}, warn() {}, error() {} };

async function tempEnv(contents) {
  const directory = await mkdtemp(join(tmpdir(), "hr-analytics-"));
  const path = join(directory, ".env");
  await writeFile(path, contents, "utf8");
  return { path, dispose: () => rm(directory, { recursive: true, force: true }) };
}

function envFor(port, extra = "") {
  const storagePath = join(tmpdir(), `hr-storage-${port}`).replaceAll("\\", "/");
  return `APP_NAME=HR analytics\nAPP_ENV=test\nHOST=127.0.0.1\nPORT=${port}\nLOG_LEVEL=INFO\nDATABASE_PATH=:memory:\nSESSION_IDLE_MINUTES=30\nSEED_TEST_USERS=true\nBUSINESS_DATABASE_PATH=:memory:\nFILE_STORAGE_PATH=${storagePath}\nMAX_ORIGINAL_FILE_BYTES=10485760\nSEED_BUSINESS_DATA=false\n${extra}`;
}

test("application starts, serves readiness and can start again after stop", async () => {
  const env = await tempEnv(envFor(43173));
  let first;
  let second;
  try {
    first = await start({ envPath: env.path, processEnv: {}, output: silentOutput });
    assert.equal((await fetch("http://127.0.0.1:43173/health/ready")).status, 200);
    await new Promise((resolve) => first.server.close(resolve));
    first.businessDatabase.close();
    first.database.close();
    first = null;

    second = await start({ envPath: env.path, processEnv: {}, output: silentOutput });
    assert.equal((await fetch("http://127.0.0.1:43173/health/live")).status, 200);
  } finally {
    if (first) {
      await new Promise((resolve) => first.server.close(resolve));
      first.businessDatabase.close();
      first.database.close();
    }
    if (second) {
      await new Promise((resolve) => second.server.close(resolve));
      second.businessDatabase.close();
      second.database.close();
    }
    await env.dispose();
  }
});

test("occupied port aborts startup", async () => {
  const blocker = createServer();
  blocker.listen(0, "127.0.0.1");
  await new Promise((resolve) => blocker.once("listening", resolve));
  const env = await tempEnv(envFor(blocker.address().port));
  try {
    await assert.rejects(start({ envPath: env.path, processEnv: {}, output: silentOutput }), (error) => error.code === "EADDRINUSE");
  } finally {
    await new Promise((resolve) => blocker.close(resolve));
    await env.dispose();
  }
});

test("missing configuration aborts startup with explanation", async () => {
  const env = await tempEnv("APP_NAME=HR analytics\n");
  try {
    await assert.rejects(start({ envPath: env.path, processEnv: {}, output: silentOutput }), /APP_ENV.*HOST.*PORT.*LOG_LEVEL/u);
  } finally {
    await env.dispose();
  }
});

test("unavailable dependency is retried and aborts startup", async () => {
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await new Promise((resolve) => probe.once("listening", resolve));
  const unavailablePort = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const env = await tempEnv(envFor(43174, `DEPENDENCY_CHECK_URL=http://127.0.0.1:${unavailablePort}/health\nDEPENDENCY_CHECK_ATTEMPTS=2\nDEPENDENCY_CHECK_TIMEOUT_MS=100\nDEPENDENCY_CHECK_RETRY_MS=10\n`));
  try {
    await assert.rejects(start({ envPath: env.path, processEnv: {}, output: silentOutput }), /Зависимость недоступна/u);
  } finally {
    await env.dispose();
  }
});
