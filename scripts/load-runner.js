import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const [scenario, baseUrl, accountsPath, usersRaw, durationRaw, reportPath = "load-results/latest.json"] = process.argv.slice(2);
const userCount = Number(usersRaw);
const durationSeconds = Number(durationRaw);

function percentile(values, ratio) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * ratio) - 1)];
}

function operationSummary(items) {
  const latencies = items.map((item) => item.latencyMs);
  const failures = items.filter((item) => !item.ok).length;
  return {
    operations: items.length,
    failures,
    errorRatePercent: items.length ? Number((failures * 100 / items.length).toFixed(3)) : 100,
    latencyMs: { p50: Number(percentile(latencies, 0.5).toFixed(2)), p95: Number(percentile(latencies, 0.95).toFixed(2)), max: Number(Math.max(...latencies, 0).toFixed(2)) }
  };
}

function assertArguments() {
  if (!new Set(["mass-login", "steady"]).has(scenario) || !baseUrl || !accountsPath || !Number.isInteger(userCount) || userCount < 1 || !Number.isFinite(durationSeconds) || durationSeconds < 1) {
    throw new Error("Использование: node scripts/load-runner.js <mass-login|steady> <baseUrl> <accounts.json> <users> <seconds> [report.json]");
  }
  const url = new URL(baseUrl);
  if (url.protocol !== "https:" && process.env.ALLOW_INSECURE_TEST !== "true") throw new Error("Нагрузочный адрес должен использовать HTTPS. Для изолированного localhost задайте ALLOW_INSECURE_TEST=true");
}

async function login(base, account) {
  const startedAt = performance.now();
  try {
    const response = await fetch(new URL("/login", base), {
      method: "POST",
      redirect: "manual",
      headers: { origin: new URL(base).origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ login: account.login, password: account.password })
    });
    return { ok: response.status === 303, status: response.status, latencyMs: performance.now() - startedAt, cookie: response.headers.get("set-cookie")?.split(";")[0] || "" };
  } catch (error) {
    return { ok: false, status: 0, latencyMs: performance.now() - startedAt, errorName: error.name, cookie: "" };
  }
}

async function readAction(base, account, cookie) {
  const startedAt = performance.now();
  try {
    const response = await fetch(new URL(account.startPath || "/dashboard", base), { headers: { cookie } });
    await response.arrayBuffer();
    return { ok: response.status === 200, status: response.status, latencyMs: performance.now() - startedAt };
  } catch (error) {
    return { ok: false, status: 0, latencyMs: performance.now() - startedAt, errorName: error.name };
  }
}

async function main() {
  assertArguments();
  const accounts = JSON.parse(await readFile(resolve(accountsPath), "utf8"));
  if (!Array.isArray(accounts) || accounts.length < userCount) throw new Error(`Нужно не менее ${userCount} разных тестовых учётных записей`);
  const selected = accounts.slice(0, userCount);
  const startedAt = new Date();
  const operations = [];
  if (scenario === "mass-login") {
    const spacingMs = durationSeconds * 1000 / userCount;
    await Promise.all(selected.map((account, index) => new Promise((resolvePromise) => {
      setTimeout(() => void login(baseUrl, account).then((result) => { operations.push({ type: "login", ...result, cookie: undefined }); resolvePromise(); }), Math.floor(index * spacingMs));
    })));
  } else {
    const sessions = await Promise.all(selected.map(async (account) => ({ account, login: await login(baseUrl, account) })));
    operations.push(...sessions.map((item) => ({ type: "login", ...item.login, cookie: undefined })));
    const deadline = Date.now() + durationSeconds * 1000;
    while (Date.now() < deadline) {
      const cycleStarted = Date.now();
      const results = await Promise.all(sessions.map((item) => item.login.ok ? readAction(baseUrl, item.account, item.login.cookie) : Promise.resolve({ ok: false, status: 0, latencyMs: 0, errorName: "LOGIN_FAILED" })));
      operations.push(...results.map((result) => ({ type: "dashboard", ...result })));
      const remaining = 10_000 - (Date.now() - cycleStarted);
      if (remaining > 0 && Date.now() + remaining < deadline) await new Promise((resolvePromise) => setTimeout(resolvePromise, remaining));
      else if (Date.now() >= deadline) break;
    }
  }
  const failures = operations.filter((item) => !item.ok);
  const total = operationSummary(operations);
  const report = {
    scenario, baseUrl: new URL(baseUrl).origin, users: userCount, durationSeconds,
    startedAt: startedAt.toISOString(), finishedAt: new Date().toISOString(),
    operations: total.operations, failures: failures.length,
    errorRatePercent: total.errorRatePercent,
    latencyMs: total.latencyMs,
    byType: Object.fromEntries([...new Set(operations.map((item) => item.type))].map((type) => [type, operationSummary(operations.filter((item) => item.type === type))])),
    statuses: Object.fromEntries([...new Set(operations.map((item) => item.status))].map((status) => [status, operations.filter((item) => item.status === status).length]))
  };
  const resolvedReport = resolve(reportPath);
  await mkdir(dirname(resolvedReport), { recursive: true });
  await writeFile(resolvedReport, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
  console.log(JSON.stringify(report));
  if (report.errorRatePercent > 0.5) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 2;
});
