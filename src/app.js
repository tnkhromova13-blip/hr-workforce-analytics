import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { errorPage, homePath, loginPage, passwordPage, storagePage, workspacePage } from "./auth/views.js";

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
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "x-request-id": requestId
  };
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
    "/planning": ["Планирование персонала", "Планы и состояния подтверждения"],
    "/uploads": ["Загрузка данных", "Импорт Excel и история версий"],
    "/users": ["Пользователи", "Управление учётными записями и доступом"]
  }[path];
}

function isAllowed(session, path, url) {
  if (new Set(["/users", "/uploads"]).has(path) && session.role !== "HR") return false;
  if (session.role === "MANAGER") {
    const requestedDepartment = url.searchParams.get("department");
    if (requestedDepartment && requestedDepartment !== session.department_code) return false;
  }
  return true;
}

export function createApp({ config, logger, auth, businessStorage, startedAt = new Date() }) {
  const readyPage = readyTemplate
    .replaceAll("{{APP_NAME}}", config.appName)
    .replaceAll("{{APP_ENV}}", config.appEnv);
  const secureCookie = config.appEnv === "production";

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

    if (method === "POST" && path === "/login") {
      const form = await readForm(request);
      const input = validateLoginForm(form);
      if (Object.keys(input.errors).length > 0) {
        send(response, 422, "text/html; charset=utf-8", loginPage({ appName: config.appName, login: input.login, errors: input.errors }), requestId);
        return;
      }
      const result = auth.login(input.login, input.password);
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

    if (new Set(["GET", "HEAD"]).has(method) && new Set(["/uploads", "/uploads/storage"]).has(path)) {
      if (session.role !== "HR") {
        logger.warning("access_denied", "Отказ в доступе к бизнес-хранилищу", { requestId, userId: session.user_id, role: session.role, path });
        send(response, 403, "text/html; charset=utf-8", errorPage({ appName: config.appName, statusCode: 403, title: "Нет доступа", message: "Хранилище и оригиналы доступны только HR", requestId, signedIn: true }), requestId, method);
        return;
      }
      const summary = businessStorage.getSummary({ userId: session.user_id, role: session.role });
      send(response, 200, "text/html; charset=utf-8", storagePage({ appName: config.appName, session, summary }), requestId, method);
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
