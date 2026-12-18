import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { brandingPage, dashboardPage, errorPage, homePath, importMappingPage, importPreviewPage, importQueuePage, loginPage, passwordPage, recoveryPage, resetPasswordPage, storagePage, userFormPage, usersPage, workspacePage } from "./auth/views.js";
import { createMovementTemplate } from "./import/xlsx.js";
import { readBackupFreshness } from "./ops/backup.js";

const publicAssets = new Map([
  ["/app.css", ["text/css; charset=utf-8", readFileSync(fileURLToPath(new URL("./public/styles.css", import.meta.url)), "utf8")]],
  ["/auth.js", ["text/javascript; charset=utf-8", readFileSync(fileURLToPath(new URL("./public/auth.js", import.meta.url)), "utf8")]],
  ["/ready.js", ["text/javascript; charset=utf-8", readFileSync(fileURLToPath(new URL("./public/app.js", import.meta.url)), "utf8")]]
]);
const readyTemplate = readFileSync(fileURLToPath(new URL("./public/index.html", import.meta.url)), "utf8")
  .replace('src="/app.js"', 'src="/ready.js"');

function securityHeaders(requestId) {
  return {
    "cache-control": "no-store",
    "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    "cross-origin-opener-policy": "same-origin",
    "cross-origin-resource-policy": "same-origin",
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "x-request-id": requestId
  };
}

function createWindowLimiter(limit, windowSeconds, now = () => Date.now()) {
  const entries = new Map();
  const windowMs = windowSeconds * 1000;
  function current(source) {
    const timestamp = now();
    const entry = entries.get(source);
    if (!entry || timestamp - entry.startedAt >= windowMs) {
      const fresh = { startedAt: timestamp, count: 0 };
      entries.set(source, fresh);
      return fresh;
    }
    return entry;
  }
  return {
    blocked(source) { return current(source).count >= limit; },
    record(source) { const entry = current(source); entry.count += 1; return entry.count; }
  };
}

function requestSource(request, trustProxy) {
  const forwarded = trustProxy ? request.headers["x-forwarded-for"]?.toString().split(",")[0]?.trim() : "";
  const address = forwarded || request.socket.remoteAddress || "unknown";
  return createHash("sha256").update(address).digest("hex").slice(0, 20);
}

function normalizedOrigin(value) {
  if (!value || value === "null") return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
}

function effectiveRequestOrigin(request, trustProxy) {
  const forwardedHost = trustProxy ? request.headers["x-forwarded-host"]?.toString().split(",")[0]?.trim() : "";
  const forwardedProto = trustProxy ? request.headers["x-forwarded-proto"]?.toString().split(",")[0]?.trim() : "";
  const host = forwardedHost || request.headers.host?.toString().trim();
  const protocol = forwardedProto || (request.socket.encrypted ? "https" : "http");
  if (!host || !new Set(["http", "https"]).has(protocol)) return null;
  return normalizedOrigin(`${protocol}://${host}`);
}

function isTrustedPostOrigin(request, config) {
  const expectedOrigin = normalizedOrigin(config.publicOrigin);
  const suppliedOrigin = request.headers.origin?.toString();
  if (normalizedOrigin(suppliedOrigin) === expectedOrigin) return true;

  // Some managed corporate browsers deliberately emit Origin: null. Accept that
  // opaque value only when browser Fetch Metadata confirms a same-origin form
  // submission and the trusted proxy destination still matches PUBLIC_ORIGIN.
  return suppliedOrigin === "null"
    && request.headers["sec-fetch-site"] === "same-origin"
    && effectiveRequestOrigin(request, config.trustProxy) === expectedOrigin;
}

function send(response, statusCode, contentType, body, requestId, method = "GET", extraHeaders = {}) {
  response.writeHead(statusCode, {
    "content-type": contentType,
    "content-length": Buffer.byteLength(body),
    ...securityHeaders(requestId),
    ...extraHeaders
  });
  response.end(method === "HEAD" ? undefined : body);
}

function sendJson(response, statusCode, payload, requestId, method = "GET") {
  send(response, statusCode, "application/json; charset=utf-8", JSON.stringify(payload), requestId, method);
}

function redirect(response, location, requestId, cookie) {
  const headers = { location, ...securityHeaders(requestId) };
  if (cookie) headers["set-cookie"] = cookie;
  response.writeHead(303, headers);
  response.end();
}

function parseCookies(header = "") {
  return Object.fromEntries(header.split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const separator = part.indexOf("=");
    return [part.slice(0, separator), decodeURIComponent(part.slice(separator + 1))];
  }));
}

function sessionCookie(token, secure) {
  return `session=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}

function clearSessionCookie(secure) {
  return `session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

function recoveryCookie(token, secure, maxAgeSeconds) {
  return `recovery=${encodeURIComponent(token)}; Path=/reset-password; HttpOnly; SameSite=Strict; Max-Age=${maxAgeSeconds}${secure ? "; Secure" : ""}`;
}

function clearRecoveryCookie(secure) {
  return `recovery=; Path=/reset-password; HttpOnly; SameSite=Strict; Max-Age=0${secure ? "; Secure" : ""}`;
}

async function readForm(request) {
  const contentType = request.headers["content-type"] || "";
  if (!contentType.startsWith("application/x-www-form-urlencoded")) {
    const error = new Error("Поддерживаются только данные формы");
    error.statusCode = 415;
    throw error;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 32 * 1024) {
      const error = new Error("Форма превышает допустимый размер");
      error.statusCode = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

async function readMultipart(request) {
  const contentType = request.headers["content-type"] || "";
  const boundary = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/u)?.[1] || contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/u)?.[2];
  if (!contentType.startsWith("multipart/form-data") || !boundary) { const error = new Error("Ожидается форма с файлом"); error.statusCode = 415; throw error; }
  const declared = Number(request.headers["content-length"] || 0);
  if (declared > 11 * 1024 * 1024) { const error = new Error("Файл превышает 10 МиБ"); error.statusCode = 413; throw error; }
  const chunks = []; let size = 0;
  for await (const chunk of request) { size += chunk.length; if (size > 11 * 1024 * 1024) { const error = new Error("Файл превышает 10 МиБ"); error.statusCode = 413; throw error; } chunks.push(chunk); }
  const body = Buffer.concat(chunks); const delimiter = Buffer.from(`--${boundary}`); const fields = {}; let file = null; let cursor = body.indexOf(delimiter);
  while (cursor >= 0) {
    const next = body.indexOf(delimiter, cursor + delimiter.length); if (next < 0) break;
    const part = body.subarray(cursor + delimiter.length + 2, next - 2); const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
    if (headerEnd >= 0) {
      const header = part.subarray(0, headerEnd).toString("utf8"); const content = part.subarray(headerEnd + 4);
      const name = header.match(/name="([^"]+)"/u)?.[1]; const filename = header.match(/filename="([^"]*)"/u)?.[1];
      if (name && filename !== undefined) file = { name, filename, content }; else if (name) fields[name] = content.toString("utf8");
    }
    cursor = next;
  }
  return { fields, file };
}

function validateLoginForm(form) {
  const login = form.get("login")?.trim() || "";
  const password = form.get("password") || "";
  const errors = {};
  if (!login) errors.login = "Введите логин";
  if (!password) errors.password = "Введите пароль";
  return { login, password, errors };
}

function sectionFor(path) {
  return {
    "/dashboard": ["Дашборд персонала", "Опубликованные показатели и реестр вакансий"],
    "/uploads": ["Загрузка данных", "Импорт Excel и история версий"],
    "/users": ["Пользователи", "Управление учётными записями и доступом"],
    "/branding": ["Логотип", "Оформление сервиса"]
  }[path];
}

function isAllowed(session, path, url) {
  if (new Set(["/users", "/uploads", "/branding"]).has(path) && session.role !== "HR") return false;
  const departmentCodes = session.department_codes?.length ? session.department_codes : [session.department_code || "COMPANY"];
  if (path === "/dashboard" && !departmentCodes.includes("COMPANY")) {
    const requestedDepartment = url.searchParams.get("department");
    if (requestedDepartment && !departmentCodes.includes(requestedDepartment)) return false;
  }
  return true;
}

export function createApp({ config, logger, auth, admin, recovery, mailer, businessStorage, importer, workforce, branding = { getLogo: () => ({ content: Buffer.from(""), contentType: "image/svg+xml", custom: false }) }, startedAt = new Date() }) {
  const readyPage = readyTemplate
    .replaceAll("{{APP_NAME}}", config.appName)
    .replaceAll("{{APP_ENV}}", config.appEnv);
  const secureCookie = config.appEnv === "production";
  const secretFlashes = new Map();
  const rateLimitWindowSeconds = config.rateLimitWindowSeconds || 60;
  const loginSourceLimiter = createWindowLimiter(config.loginSourceLimit || 30, rateLimitWindowSeconds);
  const recoverySourceLimiter = createWindowLimiter(config.recoverySourceLimit || 10, rateLimitWindowSeconds);
  const recoveryService = recovery || {
    request(identifier) { admin.requestRecovery(identifier); return null; },
    inspect() { return null; },
    reset() { throw new Error("Восстановление по ссылке не настроено"); }
  };
  const mailService = mailer || { async sendRecovery() {}, listDeliveries() { return []; } };

  return createServer((request, response) => {
    void handleRequest(request, response).catch((error) => {
      const requestId = response.getHeader("x-request-id") || randomUUID();
      const eventId = randomUUID();
      logger.error("request_failed", "Неожиданный сбой обработки запроса", {
        eventId,
        requestId,
        method: request.method,
        errorName: error.name
      });
      if (!response.headersSent) {
        const statusCode = error.statusCode || 500;
        send(response, statusCode, "text/html; charset=utf-8", errorPage({
          appName: config.appName,
          statusCode,
          title: statusCode === 500 ? "Не удалось обработать запрос" : "Запрос отклонён",
          message: statusCode === 500 ? "Повторите попытку. Если ошибка сохранится, передайте идентификатор события поддержке" : error.message,
          requestId: statusCode === 500 ? eventId : requestId
        }), requestId);
      } else {
        response.destroy();
      }
    });
  });

  async function handleRequest(request, response) {
    const suppliedRequestId = request.headers["x-request-id"]?.toString();
    const requestId = suppliedRequestId && /^[a-zA-Z0-9._-]{1,100}$/u.test(suppliedRequestId)
      ? suppliedRequestId
      : randomUUID();
    response.setHeader("x-request-id", requestId);
    const method = request.method || "GET";
    const url = new URL(request.url || "/", "http://localhost");
    const path = url.pathname;
    const sourceHash = requestSource(request, config.trustProxy);
    if (method === "POST" && config.appEnv === "production" && !isTrustedPostOrigin(request, config)) {
      logger.warning("origin_denied", "Отклонён запрос с недоверенным источником", { requestId, path, sourceHash });
      send(response, 403, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: 403, title: "Действие отклонено", message: "Обновите страницу сервиса и повторите действие", requestId }), requestId);
      return;
    }
    const cookies = parseCookies(request.headers.cookie);
    const sessionToken = cookies.session;
    const session = auth.getSession(sessionToken);

    if (new Set(["/health/live", "/health/ready"]).has(path) && !new Set(["GET", "HEAD"]).has(method)) {
      logger.warning("request_rejected", "Метод запроса не поддерживается", { requestId, method, path });
      response.setHeader("allow", "GET, HEAD");
      sendJson(response, 405, { status: "error", message: "Метод не поддерживается", requestId }, requestId, method);
      return;
    }

    if (new Set(["GET", "HEAD"]).has(method) && publicAssets.has(path)) {
      const [contentType, body] = publicAssets.get(path);
      send(response, 200, contentType, body, requestId, method);
      return;
    }
    if (new Set(["GET", "HEAD"]).has(method) && path === "/brand-logo") {
      const currentLogo = branding.getLogo();
      send(response, 200, currentLogo.contentType, currentLogo.content, requestId, method, { "cache-control": "no-cache" });
      return;
    }
    if (method === "GET" && path === "/favicon.ico") {
      response.writeHead(204, securityHeaders(requestId));
      response.end();
      return;
    }
    if (new Set(["GET", "HEAD"]).has(method) && path === "/health/live") {
      sendJson(response, 200, { status: "ok", service: config.appName }, requestId, method);
      return;
    }
    if (new Set(["GET", "HEAD"]).has(method) && path === "/health/ready") {
      if (config.backupStatusPath) {
        const freshness = await readBackupFreshness({ statusPath: config.backupStatusPath, maxAgeHours: config.backupMaxAgeHours });
        if (!freshness.ready) {
          logger.warning("backup_stale", "Последняя успешная резервная копия отсутствует или устарела", { requestId, errorCode: freshness.errorCode, ageMs: freshness.ageMs });
          sendJson(response, 503, { status: "not_ready", service: config.appName, reason: "backup_stale", requestId }, requestId, method);
          return;
        }
      }
      sendJson(response, 200, { status: "ready", service: config.appName, environment: config.appEnv, startedAt: startedAt.toISOString() }, requestId, method);
      return;
    }
    if (new Set(["GET", "HEAD"]).has(method) && path === "/ready") {
      send(response, 200, "text/html; charset=utf-8", readyPage, requestId, method);
      return;
    }

    if (new Set(["GET", "HEAD"]).has(method) && path === "/login") {
      if (session) {
        redirect(response, session.must_change_password ? "/change-password" : homePath(session), requestId);
        return;
      }
      send(response, 200, "text/html; charset=utf-8", loginPage({ appName: config.appName }), requestId, method);
      return;
    }

    if (new Set(["GET", "HEAD"]).has(method) && path === "/forgot-password") {
      send(response, 200, "text/html; charset=utf-8", recoveryPage({ appName: config.appName, sent: url.searchParams.get("sent") === "1" }), requestId, method); return;
    }
    if (method === "POST" && path === "/forgot-password") {
      if (recoverySourceLimiter.blocked(sourceHash)) {
        logger.warning("recovery_rate_limited", "Ограничена частота запросов восстановления", { requestId, sourceHash });
        send(response, 429, "text/html; charset=utf-8", recoveryPage({ appName: config.appName, sent: true }), requestId, method, { "retry-after": String(rateLimitWindowSeconds) });
        return;
      }
      recoverySourceLimiter.record(sourceHash);
      const form = await readForm(request); const recoveryRequest = recoveryService.request(form.get("identifier") || "");
      if (recoveryRequest) {
        const origin = config.publicOrigin || `http://${request.headers.host || "localhost"}`;
        const resetUrl = `${origin}/reset-password#token=${encodeURIComponent(recoveryRequest.token)}`;
        void mailService.sendRecovery(recoveryRequest, resetUrl).catch((error) => {
          logger.error("mail_delivery_unexpected_failure", "Неожиданный сбой почтового сервиса", { requestId, errorName: error.name });
        });
      }
      logger.info("recovery_requested", "Запрос восстановления принят", { requestId });
      redirect(response, "/forgot-password?sent=1", requestId); return;
    }

    if (new Set(["GET", "HEAD"]).has(method) && path === "/reset-password") {
      send(response, 200, "text/html; charset=utf-8", resetPasswordPage({ appName: config.appName, valid: Boolean(recoveryService.inspect(cookies.recovery)) }), requestId, method); return;
    }
    if (method === "POST" && path === "/reset-password/claim") {
      const form = await readForm(request); const token = form.get("token") || "";
      if (!recoveryService.inspect(token)) {
        send(response, 400, "text/plain; charset=utf-8", "Ссылка недействительна", requestId, method, { "set-cookie": clearRecoveryCookie(secureCookie) }); return;
      }
      send(response, 204, "text/plain; charset=utf-8", "", requestId, method, { "set-cookie": recoveryCookie(token, secureCookie, (config.passwordResetMinutes || 30) * 60) }); return;
    }
    if (method === "POST" && path === "/reset-password") {
      const form = await readForm(request); const token = cookies.recovery || "";
      try {
        recoveryService.reset({ token, newPassword: form.get("newPassword") || "", repeatedPassword: form.get("repeatedPassword") || "" });
        logger.info("password_reset_by_link", "Пароль изменён по одноразовой ссылке", { requestId });
        send(response, 200, "text/html; charset=utf-8", resetPasswordPage({ appName: config.appName, success: true }), requestId, method, { "set-cookie": clearRecoveryCookie(secureCookie) });
      } catch (error) {
        const errors = error.field ? { [error.field]: error.message } : { form: error.message };
        logger.warning("password_reset_link_rejected", "Сброс по ссылке отклонён", { requestId, code: error.code });
        send(response, 422, "text/html; charset=utf-8", resetPasswordPage({ appName: config.appName, valid: error.code !== "INVALID_TOKEN", errors }), requestId, method, error.code === "INVALID_TOKEN" ? { "set-cookie": clearRecoveryCookie(secureCookie) } : {});
      }
      return;
    }

    if (method === "POST" && path === "/login") {
      if (loginSourceLimiter.blocked(sourceHash)) {
        logger.warning("login_source_rate_limited", "Ограничена частота неудачных входов источника", { requestId, sourceHash });
        send(response, 429, "text/html; charset=utf-8", loginPage({ appName: config.appName, message: "Слишком много неудачных попыток. Повторите через минуту" }), requestId, method, { "retry-after": String(rateLimitWindowSeconds) });
        return;
      }
      const form = await readForm(request);
      const input = validateLoginForm(form);
      if (Object.keys(input.errors).length > 0) {
        send(response, 422, "text/html; charset=utf-8", loginPage({ appName: config.appName, login: input.login, errors: input.errors }), requestId);
        return;
      }
      const result = auth.login(input.login, input.password);
      if (result.status !== "success") loginSourceLimiter.record(sourceHash);
      if (result.status === "success") {
        logger.info("login_succeeded", "Успешный вход", { requestId, userId: result.user.id, role: result.user.role });
        redirect(response, result.user.must_change_password ? "/change-password" : homePath(result.user), requestId, sessionCookie(result.session.token, secureCookie));
        return;
      }
      if (result.status === "blocked") {
        logger.warning("login_blocked", "Вход временно заблокирован", { requestId, remainingSeconds: result.remainingSeconds });
        send(response, 429, "text/html; charset=utf-8", loginPage({ appName: config.appName, login: input.login, message: "Слишком много неудачных попыток", blockedSeconds: result.remainingSeconds }), requestId);
        return;
      }
      const message = result.status === "temporary_expired"
        ? "Срок действия временного пароля истёк. Обратитесь к HR"
        : "Неверный логин или пароль";
      logger.warning("login_denied", "Отказ во входе", { requestId, reason: result.status });
      send(response, 401, "text/html; charset=utf-8", loginPage({ appName: config.appName, login: input.login, message }), requestId);
      return;
    }

    if (method === "POST" && path === "/logout") {
      if (!session) {
        redirect(response, "/login", requestId, clearSessionCookie(secureCookie));
        return;
      }
      const form = await readForm(request);
      if (!auth.isCsrfValid(session, form.get("csrf"))) {
        logger.warning("csrf_denied", "Отклонён запрос выхода", { requestId, userId: session.user_id });
        send(response, 403, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: 403, title: "Действие отклонено", message: "Обновите страницу и повторите выход", requestId, signedIn: true }), requestId);
        return;
      }
      auth.logout(sessionToken);
      logger.info("logout_succeeded", "Успешный выход", { requestId, userId: session.user_id });
      redirect(response, "/login", requestId, clearSessionCookie(secureCookie));
      return;
    }

    if (!session) {
      redirect(response, "/login", requestId, clearSessionCookie(secureCookie));
      return;
    }
    if (session.must_change_password && path !== "/change-password") {
      redirect(response, "/change-password", requestId);
      return;
    }

    if (new Set(["GET", "HEAD"]).has(method) && path === "/change-password") {
      if (!session.must_change_password) {
        redirect(response, homePath(session), requestId);
        return;
      }
      send(response, 200, "text/html; charset=utf-8", passwordPage({ appName: config.appName, session, required: true }), requestId, method);
      return;
    }

    if (method === "POST" && new Set(["/change-password", "/security"]).has(path)) {
      const required = path === "/change-password";
      if (required !== Boolean(session.must_change_password)) {
        redirect(response, session.must_change_password ? "/change-password" : "/security", requestId);
        return;
      }
      const form = await readForm(request);
      if (!auth.isCsrfValid(session, form.get("csrf"))) {
        logger.warning("csrf_denied", "Отклонена смена пароля", { requestId, userId: session.user_id });
        send(response, 403, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: 403, title: "Действие отклонено", message: "Обновите страницу и повторите смену пароля", requestId, signedIn: true }), requestId);
        return;
      }
      const result = auth.changePassword({
        session,
        currentPassword: form.get("currentPassword") || "",
        newPassword: form.get("newPassword") || "",
        repeatedPassword: form.get("repeatedPassword") || ""
      });
      if (result.status !== "success") {
        const errors = { [result.field]: result.message || (result.status === "mismatch" ? "Пароли не совпадают" : required ? "Неверный временный пароль" : "Неверный текущий пароль") };
        send(response, 422, "text/html; charset=utf-8", passwordPage({ appName: config.appName, session, required, errors }), requestId);
        return;
      }
      logger.info("password_changed", "Пароль успешно изменён", { requestId, userId: session.user_id, required });
      const destination = required ? homePath(session) : "/security";
      redirect(response, `${destination}${destination.includes("?") ? "&" : "?"}${required ? "passwordChanged" : "changed"}=1`, requestId);
      return;
    }

    if (new Set(["GET", "HEAD"]).has(method) && path === "/security") {
      const refreshedSession = auth.getSession(sessionToken, { touch: false });
      send(response, 200, "text/html; charset=utf-8", passwordPage({ appName: config.appName, session: refreshedSession, success: url.searchParams.get("changed") === "1" }), requestId, method);
      return;
    }

    const requester = { userId: session.user_id, role: session.role, departmentCode: session.department_code, departmentCodes: session.department_codes };
    if (new Set(["GET", "HEAD"]).has(method) && path === "/dashboard") {
      const departments = workforce.listDepartments(requester);
      const unrestricted = session.department_codes?.includes("COMPANY") || (!session.department_codes?.length && (!session.department_code || session.department_code === "COMPANY"));
      const scopeCode = url.searchParams.get("department") || (unrestricted ? "COMPANY" : session.department_codes?.[0] || session.department_code);
      try {
        const selectedMonth = url.searchParams.get("month");
        const selectedYear = url.searchParams.get("year");
        const legacyPeriod = /^\d{4}-(0[1-9]|1[0-2])$/u.test(url.searchParams.get("period") || "") ? url.searchParams.get("period") : "";
        const periodType = "MONTH";
        const selectedPeriod = /^\d{4}$/u.test(selectedYear || "") && /^(0[1-9]|1[0-2])$/u.test(selectedMonth || "") ? `${selectedYear}-${selectedMonth}` : "";
        const periodId = selectedPeriod || legacyPeriod || workforce.getLatestPeriod(requester, { scopeCode, periodType });
        const compareId = /^\d{4}-(0[1-9]|1[0-2])$/u.test(url.searchParams.get("compare") || "") ? url.searchParams.get("compare") : "";
        const dashboard = workforce.getDashboard(requester, { scopeCode, periodType, periodId, compareId });
        const directorOverview = session.role === "DIRECTOR" && unrestricted ? workforce.getDirectorOverview(requester, { periodType, periodId, compareId }) : null;
        send(response, 200, "text/html; charset=utf-8", dashboardPage({ appName: config.appName, session, dashboard, departments, directorOverview, flash: url.searchParams.get("passwordChanged") === "1" ? "Пароль успешно изменён" : "" }), requestId, method);
      } catch (error) {
        logger.warning("dashboard_rejected", "Запрос дашборда отклонён", { requestId, userId: session.user_id, code: error.code });
        const denied = error.statusCode === 403;
        send(response, error.statusCode || 422, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: error.statusCode || 422, title: denied ? "Нет доступа" : "Не удалось показать данные", message: error.message, requestId, signedIn: true, actionHref: denied ? "/" : `${url.pathname}${url.search}`, actionLabel: denied ? "Вернуться в доступный раздел" : "Повторить" }), requestId, method);
      }
      return;
    }

    const requireHr = () => {
      if (session.role === "HR") return true;
      logger.warning("access_denied", "Отказ в доступе к инструментам HR", { requestId, userId: session.user_id, role: session.role, path });
      send(response, 403, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: 403, title: "Нет доступа", message: "Этот раздел доступен только HR", requestId, signedIn: true }), requestId, method);
      return false;
    };
    const csrfForm = async () => { const form = await readForm(request); if (!auth.isCsrfValid(session, form.get("csrf"))) { const error = new Error("Обновите страницу и повторите действие"); error.statusCode = 403; throw error; } return form; };
    const adminDepartments = () => workforce.listDepartments({ userId: session.user_id, role: "HR", departmentCode: "COMPANY", departmentCodes: ["COMPANY"] });
    const userInput = (form) => {
      const departmentCodes = form.getAll("departmentCodes").map((value) => String(value).trim()).filter(Boolean);
      const allowedCodes = new Set(adminDepartments().map((department) => department.code));
      if (departmentCodes.some((code) => !allowedCodes.has(code))) {
        const error = new Error("Выбран недопустимый доступ к данным"); error.code = "INVALID_DEPARTMENT"; error.field = "departmentCodes"; error.statusCode = 422; throw error;
      }
      return { ...Object.fromEntries(form), departmentCodes };
    };
    const userDraft = (form, id = null) => ({ id, first_name: form.get("firstName"), last_name: form.get("lastName"), email: form.get("email"), login: form.get("login"), role: form.get("role"), department_codes: form.getAll("departmentCodes") });

    if (new Set(["GET", "HEAD"]).has(method) && path === "/branding") {
      if (!requireHr()) return;
      send(response, 200, "text/html; charset=utf-8", brandingPage({ appName: config.appName, session, custom: branding.getLogo().custom, flash: url.searchParams.get("message") || "", error: url.searchParams.get("error") || "" }), requestId, method); return;
    }
    if (method === "POST" && path === "/branding/logo") {
      if (!requireHr()) return;
      const multipart = await readMultipart(request);
      if (!auth.isCsrfValid(session, multipart.fields.csrf)) { send(response, 403, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: 403, title: "Действие отклонено", message: "Обновите страницу и повторите загрузку", requestId, signedIn: true }), requestId); return; }
      try { branding.saveLogo({ content: multipart.file?.content, filename: multipart.file?.filename }); redirect(response, `/branding?message=${encodeURIComponent("Логотип сохранён")}`, requestId); }
      catch (error) { logger.warning("branding_logo_rejected", "Логотип отклонён", { requestId, userId: session.user_id, reason: error.message }); redirect(response, `/branding?error=${encodeURIComponent(error.message)}`, requestId); }
      return;
    }

    if (new Set(["GET", "HEAD"]).has(method) && path === "/users") {
      if (!requireHr()) return;
      const flashToken = url.searchParams.get("flash"); const temporaryPassword = flashToken ? secretFlashes.get(flashToken) || "" : ""; if (flashToken) secretFlashes.delete(flashToken);
      send(response, 200, "text/html; charset=utf-8", usersPage({ appName: config.appName, session, users: admin.listUsers(Object.fromEntries(url.searchParams)), notifications: admin.getNotifications(), audit: admin.getAudit(), mailDeliveries: mailService.listDeliveries(), idleMinutes: admin.getIdleMinutes(), flash: url.searchParams.get("message") || "", error: url.searchParams.get("error") || "", temporaryPassword }), requestId, method); return;
    }
    if (new Set(["GET", "HEAD"]).has(method) && path === "/users/new") {
      if (!requireHr()) return; send(response, 200, "text/html; charset=utf-8", userFormPage({ appName: config.appName, session, departments: adminDepartments() }), requestId, method); return;
    }
    if (method === "POST" && path === "/users/new") {
      if (!requireHr()) return; const form = await csrfForm();
      try { const result = admin.createUser(session.user_id, userInput(form)); const flashToken = randomUUID(); secretFlashes.set(flashToken, result.temporaryPassword); logger.info("admin_user_created", "Пользователь создан", { requestId, actorId: session.user_id, targetId: result.user.id }); redirect(response, `/users?message=${encodeURIComponent("Пользователь создан")}&flash=${flashToken}`, requestId); }
      catch (error) { logger.warning("admin_action_rejected", "Создание пользователя отклонено", { requestId, code: error.code }); send(response, error.statusCode || 422, "text/html; charset=utf-8", userFormPage({ appName: config.appName, session, departments: adminDepartments(), user: userDraft(form), errors: error.field ? { [error.field]: error.message } : {}, message: error.field ? "" : error.message }), requestId); } return;
    }
    if (method === "POST" && path === "/users/settings") { if (!requireHr()) return; const form = await csrfForm(); try { admin.updateIdleMinutes(session.user_id, Number(form.get("idleMinutes"))); logger.info("admin_setting_updated", "Настройка сеанса изменена", { requestId, actorId: session.user_id }); redirect(response, `/users?message=${encodeURIComponent("Настройка сеанса сохранена")}`, requestId); } catch (error) { logger.warning("admin_action_rejected", "Настройка сеанса отклонена", { requestId, code: error.code }); redirect(response, `/users?error=${encodeURIComponent(error.message)}`, requestId); } return; }
    const userEdit = path.match(/^\/users\/([^/]+)$/u);
    if (new Set(["GET", "HEAD"]).has(method) && userEdit) { if (!requireHr()) return; const user = admin.getUser(decodeURIComponent(userEdit[1])); if (!user) { send(response, 404, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: 404, title: "Пользователь не найден", message: "Запись отсутствует", requestId, signedIn: true }), requestId, method); return; } send(response, 200, "text/html; charset=utf-8", userFormPage({ appName: config.appName, session, user, departments: adminDepartments() }), requestId, method); return; }
    if (method === "POST" && userEdit) { if (!requireHr()) return; const form = await csrfForm(); try { admin.updateUser(session.user_id, decodeURIComponent(userEdit[1]), userInput(form)); logger.info("admin_user_updated", "Пользователь изменён", { requestId, actorId: session.user_id, targetId: userEdit[1] }); redirect(response, `/users?message=${encodeURIComponent("Изменения сохранены")}`, requestId); } catch (error) { logger.warning("admin_action_rejected", "Изменение пользователя отклонено", { requestId, code: error.code }); send(response, error.statusCode || 422, "text/html; charset=utf-8", userFormPage({ appName: config.appName, session, departments: adminDepartments(), user: userDraft(form, decodeURIComponent(userEdit[1])), errors: error.field ? { [error.field]: error.message } : {}, message: error.field ? "" : error.message }), requestId); } return; }
    const userAction = path.match(/^\/users\/([^/]+)\/(archive|restore|reset)$/u);
    if (method === "POST" && userAction) { if (!requireHr()) return; await csrfForm(); try { const id = decodeURIComponent(userAction[1]); const result = userAction[2] === "archive" ? admin.archiveUser(session.user_id, id) : userAction[2] === "restore" ? admin.restoreUser(session.user_id, id) : admin.resetPassword(session.user_id, id); const temporaryPassword = result?.temporaryPassword || ""; const flashToken = temporaryPassword ? randomUUID() : ""; if (flashToken) secretFlashes.set(flashToken, temporaryPassword); logger.info("admin_user_action", "Административное действие выполнено", { requestId, actorId: session.user_id, targetId: id, action: userAction[2] }); redirect(response, `/users?message=${encodeURIComponent("Действие выполнено")}${flashToken ? `&flash=${flashToken}` : ""}`, requestId); } catch (error) { logger.warning("admin_action_rejected", "Административное действие отклонено", { requestId, code: error.code }); redirect(response, `/users?error=${encodeURIComponent(error.message)}`, requestId); } return; }

    if (new Set(["GET", "HEAD"]).has(method) && path === "/uploads/template") { if (!requireHr()) return; const template = createMovementTemplate(); send(response, 200, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", template, requestId, method, { "content-disposition": "attachment; filename=movement-template.xlsx" }); return; }
    if (method === "POST" && path === "/uploads/preview") {
      if (!requireHr()) return; const multipart = await readMultipart(request);
      if (!auth.isCsrfValid(session, multipart.fields.csrf)) { send(response, 403, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: 403, title: "Действие отклонено", message: "Обновите страницу и повторите проверку", requestId, signedIn: true }), requestId); return; }
      try { const job = importer.enqueueInspect({ content: multipart.file?.content, filename: multipart.file?.filename || "", period: multipart.fields.period || "", userId: session.user_id }); redirect(response, `/uploads/jobs/${encodeURIComponent(job.id)}`, requestId); }
      catch (error) { logger.warning("import_preview_rejected", "Предпросмотр импорта отклонён", { requestId, code: error.code }); send(response, error.statusCode || 422, "text/html; charset=utf-8", importPreviewPage({ appName: config.appName, session, error: error.message, rowErrors: error.details?.rowErrors || [] }), requestId); } return;
    }
    const importJobMatch = path.match(/^\/uploads\/jobs\/([^/]+)$/u);
    if (new Set(["GET", "HEAD"]).has(method) && importJobMatch) {
      if (!requireHr()) return;
      try {
        const job = importer.getJob(decodeURIComponent(importJobMatch[1]), session.user_id);
        if (job.status === "READY" && new Set(["dashboard", "termination"]).has(job.result?.kind)) send(response, 200, "text/html; charset=utf-8", importPreviewPage({ appName: config.appName, session, preview: job.result.preview }), requestId, method);
        else if (job.status === "READY") send(response, 200, "text/html; charset=utf-8", importMappingPage({ appName: config.appName, session, draft: job.result.draft }), requestId, method);
        else if (job.status === "ERROR") send(response, job.error.statusCode || 422, "text/html; charset=utf-8", importPreviewPage({ appName: config.appName, session, error: job.error.message }), requestId, method);
        else send(response, 200, "text/html; charset=utf-8", importQueuePage({ appName: config.appName, session, job }), requestId, method, { refresh: `1; url=/uploads/jobs/${encodeURIComponent(job.id)}` });
      } catch (error) {
        send(response, error.statusCode || 404, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: error.statusCode || 404, title: "Задача не найдена", message: error.message, requestId, signedIn: true }), requestId, method);
      }
      return;
    }
    if (method === "POST" && path === "/uploads/mapping") { if (!requireHr()) return; const form = await csrfForm(); const mapping = {}; for (let index = 0; index < Number(form.get("headerCount") || 0); index += 1) mapping[form.get(`header_${index}`)] = form.get(`map_${index}`); try { const preview = importer.previewDraft({ draftId: form.get("draftId"), userId: session.user_id, mapping }); send(response, 200, "text/html; charset=utf-8", importPreviewPage({ appName: config.appName, session, preview }), requestId); } catch (error) { logger.warning("import_mapping_rejected", "Сопоставление или данные отклонены", { requestId, code: error.code }); send(response, error.statusCode || 422, "text/html; charset=utf-8", importPreviewPage({ appName: config.appName, session, error: error.message, rowErrors: error.details?.rowErrors || [] }), requestId); } return; }
    if (method === "POST" && path === "/uploads/publish") { if (!requireHr()) return; const form = await csrfForm(); try { const result = importer.publish({ previewId: form.get("previewId"), userId: session.user_id, uploadId: form.get("uploadId")?.trim() || null, correctionReason: form.get("correctionReason") || "" }); redirect(response, `/uploads?published=${encodeURIComponent(result.versionId || result.importId || "published")}`, requestId); } catch (error) { logger.warning("import_publish_rejected", "Публикация импорта отклонена", { requestId, code: error.code }); send(response, error.statusCode || 422, "text/html; charset=utf-8", importPreviewPage({ appName: config.appName, session, error: error.message }), requestId); } return; }
    if (method === "POST" && path === "/uploads/retention/settings") {
      if (!requireHr()) return;
      const form = await csrfForm();
      try {
        businessStorage.setPublishedRetentionMonths(Number(form.get("months")), { userId: session.user_id, role: session.role });
        redirect(response, `/uploads?message=${encodeURIComponent("Срок сохранён. Данные не удалялись; список кандидатов обновлён.")}`, requestId);
      } catch (error) {
        redirect(response, `/uploads?error=${encodeURIComponent(error.message)}`, requestId);
      }
      return;
    }
    if (method === "POST" && path === "/uploads/retention/delete") {
      if (!requireHr()) return;
      const form = await csrfForm();
      try {
        const result = businessStorage.deleteRetentionCandidate({ kind: form.get("kind"), id: form.get("id"), confirmation: form.get("confirmation") }, { userId: session.user_id, role: session.role });
        const message = result.fileRemoved ? "Выбранные опубликованные данные и исходный файл удалены." : "Данные удалены из сервиса, очистка файла будет повторена автоматически.";
        redirect(response, `/uploads?message=${encodeURIComponent(message)}`, requestId);
      } catch (error) {
        redirect(response, `/uploads?error=${encodeURIComponent(error.message)}`, requestId);
      }
      return;
    }

    const originalMatch = path.match(/^\/uploads\/versions\/([^/]+)\/original$/u);
    if (new Set(["GET", "HEAD"]).has(method) && originalMatch) {
      try {
        const original = businessStorage.readOriginal(decodeURIComponent(originalMatch[1]), { userId: session.user_id, role: session.role });
        send(response, 200, "application/octet-stream", original.content, requestId, method, {
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(original.original_filename)}`
        });
      } catch (error) {
        const statusCode = error.statusCode || 500;
        send(response, statusCode, "text/html; charset=utf-8", errorPage({
          appName: config.appName,
          statusCode,
          title: statusCode === 403 ? "Нет доступа" : statusCode === 404 ? "Файл не найден" : "Не удалось выдать файл",
          message: error.message,
          requestId,
          signedIn: true
        }), requestId, method);
      }
      return;
    }

    const terminationOriginalMatch = path.match(/^\/uploads\/termination\/([^/]+)\/original$/u);
    if (new Set(["GET", "HEAD"]).has(method) && terminationOriginalMatch) {
      try {
        const original = businessStorage.readTerminationOriginal(decodeURIComponent(terminationOriginalMatch[1]), { userId: session.user_id, role: session.role });
        send(response, 200, "application/octet-stream", original.content, requestId, method, {
          "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(original.original_filename)}`
        });
      } catch (error) {
        const statusCode = error.statusCode || 500;
        send(response, statusCode, "text/html; charset=utf-8", errorPage({
          appName: config.appName,
          statusCode,
          title: statusCode === 403 ? "Нет доступа" : statusCode === 404 ? "Файл не найден" : "Не удалось выдать файл",
          message: error.message,
          requestId,
          signedIn: true
        }), requestId, method);
      }
      return;
    }

    if (new Set(["GET", "HEAD"]).has(method) && new Set(["/uploads", "/uploads/storage"]).has(path)) {
      if (session.role !== "HR") {
        logger.warning("access_denied", "Отказ в доступе к бизнес-хранилищу", { requestId, userId: session.user_id, role: session.role, path });
        send(response, 403, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: 403, title: "Нет доступа", message: "Хранилище и оригиналы доступны только HR", requestId, signedIn: true }), requestId, method);
        return;
      }
      const summary = businessStorage.getSummary({ userId: session.user_id, role: session.role });
      send(response, 200, "text/html; charset=utf-8", storagePage({ appName: config.appName, session, summary, flash: url.searchParams.get("message") || (url.searchParams.get("published") ? `Опубликована версия ${url.searchParams.get("published")}` : ""), error: url.searchParams.get("error") || "" }), requestId, method);
      return;
    }

    if (new Set(["GET", "HEAD"]).has(method) && sectionFor(path)) {
      if (!isAllowed(session, path, url)) {
        logger.warning("access_denied", "Отказ в доступе к разделу", { requestId, userId: session.user_id, role: session.role, path });
        send(response, 403, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: 403, title: "Нет доступа", message: "Этот раздел или подразделение недоступны вашей роли", requestId, signedIn: true }), requestId, method);
        return;
      }
      const [title, description] = sectionFor(path);
      send(response, 200, "text/html; charset=utf-8", workspacePage({ appName: config.appName, session, path, title, description, flash: url.searchParams.get("passwordChanged") === "1" ? "Пароль успешно изменён" : "" }), requestId, method);
      return;
    }

    if (path === "/" && new Set(["GET", "HEAD"]).has(method)) {
      redirect(response, homePath(session), requestId);
      return;
    }

    if (!new Set(["GET", "HEAD", "POST"]).has(method)) {
      logger.warning("request_rejected", "Метод запроса не поддерживается", { requestId, method, path });
      response.setHeader("allow", "GET, HEAD, POST");
      sendJson(response, 405, { status: "error", message: "Метод не поддерживается", requestId }, requestId, method);
      return;
    }
    logger.warning("route_not_found", "Маршрут не найден", { requestId, method, path });
    send(response, 404, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: 404, title: "Страница не найдена", message: "Проверьте адрес или вернитесь в доступный раздел", requestId, signedIn: true }), requestId, method);
  }
}
