import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";

const pageTemplate = readFileSync(fileURLToPath(new URL("./public/index.html", import.meta.url)), "utf8");

function sendJson(response, statusCode, payload, requestId, method = "GET") {
  const body = JSON.stringify(payload);
  response.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-request-id": requestId
  });
  response.end(method === "HEAD" ? undefined : body);
}

function sendHtml(response, page, requestId, method = "GET") {
  response.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "content-length": Buffer.byteLength(page),
    "cache-control": "no-store",
    "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "x-request-id": requestId
  });
  response.end(method === "HEAD" ? undefined : page);
}

export function createApp({ config, logger, startedAt = new Date() }) {
  const page = pageTemplate
    .replaceAll("{{APP_NAME}}", config.appName)
    .replaceAll("{{APP_ENV}}", config.appEnv);

  return createServer((request, response) => {
    const suppliedRequestId = request.headers["x-request-id"]?.toString();
    const requestId = suppliedRequestId && /^[a-zA-Z0-9._-]{1,100}$/u.test(suppliedRequestId)
      ? suppliedRequestId
      : randomUUID();
    const method = request.method || "GET";
    let path = "/";

    try {
      const url = new URL(request.url || "/", "http://localhost");
      path = url.pathname;

      if (!new Set(["GET", "HEAD"]).has(method)) {
        logger.warning("request_rejected", "Метод запроса не поддерживается", { requestId, method, path });
        response.setHeader("allow", "GET, HEAD");
        sendJson(response, 405, { status: "error", message: "Метод не поддерживается", requestId }, requestId, method);
        return;
      }

      if (path === "/") {
        sendHtml(response, page, requestId, method);
        return;
      }

      if (path === "/app.js") {
        const script = readFileSync(fileURLToPath(new URL("./public/app.js", import.meta.url)), "utf8");
        response.writeHead(200, {
          "content-type": "text/javascript; charset=utf-8",
          "content-length": Buffer.byteLength(script),
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-request-id": requestId
        });
        response.end(method === "HEAD" ? undefined : script);
        return;
      }

      if (path === "/health/live") {
        sendJson(response, 200, { status: "ok", service: config.appName }, requestId, method);
        return;
      }

      if (path === "/health/ready") {
        sendJson(response, 200, {
          status: "ready",
          service: config.appName,
          environment: config.appEnv,
          startedAt: startedAt.toISOString()
        }, requestId, method);
        return;
      }

      logger.warning("route_not_found", "Маршрут не найден", { requestId, method, path });
      sendJson(response, 404, { status: "error", message: "Страница не найдена", requestId }, requestId, method);
    } catch (error) {
      const eventId = randomUUID();
      logger.error("request_failed", "Неожиданный сбой обработки запроса", {
        eventId,
        requestId,
        method,
        path,
        errorName: error.name
      });
      if (!response.headersSent) {
        sendJson(response, 500, {
          status: "error",
          message: "Не удалось обработать запрос. Повторите попытку",
          eventId
        }, requestId, method);
      } else {
        response.destroy();
      }
    }
  });
}
