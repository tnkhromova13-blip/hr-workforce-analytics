import { randomBytes } from "node:crypto";
import { createConnection as createTcpConnection } from "node:net";
import { connect as createTlsConnection } from "node:tls";

export class SmtpError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "SmtpError";
    this.code = code;
  }
}

function responseReader(socket) {
  let buffer = "";
  const lines = [];
  const waiters = [];
  let terminalError;

  const deliver = () => {
    while (lines.length && waiters.length) waiters.shift().resolve(lines.shift());
    if (terminalError) while (waiters.length) waiters.shift().reject(terminalError);
  };
  const onData = (chunk) => {
    buffer += chunk.toString("utf8");
    let newline;
    while ((newline = buffer.indexOf("\n")) >= 0) {
      lines.push(buffer.slice(0, newline + 1).replace(/\r?\n$/u, ""));
      buffer = buffer.slice(newline + 1);
    }
    deliver();
  };
  const onError = (error) => { terminalError = error; deliver(); };
  const onEnd = () => { terminalError = new SmtpError("SMTP_CONNECTION_CLOSED", "SMTP-сервер закрыл соединение"); deliver(); };
  socket.on("data", onData);
  socket.once("error", onError);
  socket.once("end", onEnd);

  async function nextLine() {
    if (lines.length) return lines.shift();
    if (terminalError) throw terminalError;
    return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
  }

  async function read() {
    const first = await nextLine();
    const match = first.match(/^(\d{3})([ -])(.*)$/u);
    if (!match) throw new SmtpError("SMTP_INVALID_RESPONSE", "SMTP-сервер вернул некорректный ответ");
    const code = Number(match[1]);
    const messages = [match[3]];
    if (match[2] === "-") {
      while (true) {
        const line = await nextLine();
        const part = line.match(/^(\d{3})([ -])(.*)$/u);
        if (!part || Number(part[1]) !== code) throw new SmtpError("SMTP_INVALID_RESPONSE", "SMTP-сервер вернул некорректный многострочный ответ");
        messages.push(part[3]);
        if (part[2] === " ") break;
      }
    }
    return { code, message: messages.join(" ") };
  }

  return {
    read,
    close() {
      socket.off("data", onData);
      socket.off("error", onError);
      socket.off("end", onEnd);
    }
  };
}

function expect(response, allowed, operation) {
  if (!allowed.includes(response.code)) throw new SmtpError(`SMTP_${response.code}`, `SMTP отклонил операцию «${operation}»`);
}

function write(socket, value) {
  return new Promise((resolve, reject) => socket.write(value, (error) => error ? reject(error) : resolve()));
}

async function command(socket, reader, value, allowed, operation) {
  await write(socket, `${value}\r\n`);
  const response = await reader.read();
  expect(response, allowed, operation);
  return response;
}

async function authenticate(socket, reader, user, password) {
  const plainCredential = Buffer.from(`\0${user}\0${password}`).toString("base64");
  await write(socket, `AUTH PLAIN ${plainCredential}\r\n`);
  let response = await reader.read();
  if (response.code === 334) {
    await write(socket, `${plainCredential}\r\n`);
    response = await reader.read();
  }
  if (response.code === 235) return;
  if (!new Set([500, 501, 502, 504]).has(response.code)) {
    expect(response, [235], "аутентификация");
  }

  await command(socket, reader, "AUTH LOGIN", [334], "AUTH LOGIN");
  await command(socket, reader, Buffer.from(user).toString("base64"), [334], "имя SMTP-пользователя");
  await command(socket, reader, Buffer.from(password).toString("base64"), [235], "пароль SMTP-пользователя");
}

function connectPlain({ host, port, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const socket = createTcpConnection({ host, port });
    const fail = (error) => reject(error);
    socket.setTimeout(timeoutMs, () => socket.destroy(new SmtpError("SMTP_TIMEOUT", "Истекло время ожидания SMTP")));
    socket.once("error", fail);
    socket.once("connect", () => { socket.off("error", fail); resolve(socket); });
  });
}

function connectTls({ host, port, timeoutMs, socket }) {
  return new Promise((resolve, reject) => {
    const tlsSocket = createTlsConnection({ host, port, servername: host, socket, rejectUnauthorized: true });
    const fail = (error) => reject(error);
    tlsSocket.setTimeout(timeoutMs, () => tlsSocket.destroy(new SmtpError("SMTP_TIMEOUT", "Истекло время ожидания SMTP")));
    tlsSocket.once("error", fail);
    tlsSocket.once("secureConnect", () => { tlsSocket.off("error", fail); resolve(tlsSocket); });
  });
}

function encodedHeader(value) {
  const safe = String(value).replace(/[\r\n]/gu, " ");
  return `=?UTF-8?B?${Buffer.from(safe).toString("base64")}?=`;
}

function normalizeBody(value) {
  return String(value).replace(/\r?\n/gu, "\r\n");
}

function base64Body(value) {
  return Buffer.from(normalizeBody(value), "utf8").toString("base64").match(/.{1,76}/gu)?.join("\r\n") || "";
}

function validAddress(value) {
  return /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/u.test(value);
}

function messageSource({ from, fromName, to, subject, text, html }) {
  const boundary = `hr-${randomBytes(12).toString("hex")}`;
  const messageId = `<${randomBytes(16).toString("hex")}@${from.split("@")[1]}>`;
  return [
    `From: ${encodedHeader(fromName)} <${from}>`,
    `To: <${to}>`,
    `Subject: ${encodedHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: ${messageId}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `--${boundary}`,
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Body(text),
    `--${boundary}`,
    "Content-Type: text/html; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    base64Body(html),
    `--${boundary}--`,
    ""
  ].join("\r\n").replace(/^\./gmu, "..");
}

export async function sendSmtpMessage(options, message) {
  let socket;
  let reader;
  try {
    if (!validAddress(options.from) || !validAddress(message.to)) {
      throw new SmtpError("SMTP_INVALID_ADDRESS", "SMTP поддерживает только корректные адреса без управляющих символов");
    }
    if (options.security === "tls") {
      socket = await connectTls(options);
    } else {
      socket = await connectPlain(options);
    }
    reader = responseReader(socket);
    expect(await reader.read(), [220], "приветствие");
    await command(socket, reader, `EHLO ${options.clientName}`, [250], "EHLO");

    if (options.security === "starttls") {
      await command(socket, reader, "STARTTLS", [220], "STARTTLS");
      reader.close();
      socket = await connectTls({ ...options, socket });
      reader = responseReader(socket);
      await command(socket, reader, `EHLO ${options.clientName}`, [250], "EHLO после STARTTLS");
    }

    if (options.user) {
      await authenticate(socket, reader, options.user, options.password);
    }

    await command(socket, reader, `MAIL FROM:<${options.from}>`, [250], "MAIL FROM");
    await command(socket, reader, `RCPT TO:<${message.to}>`, [250, 251], "RCPT TO");
    await command(socket, reader, "DATA", [354], "DATA");
    await write(socket, `${messageSource({ ...message, from: options.from, fromName: options.fromName })}.\r\n`);
    const accepted = await reader.read();
    expect(accepted, [250], "отправка сообщения");
    await command(socket, reader, "QUIT", [221], "QUIT");
    return { code: accepted.code };
  } catch (error) {
    if (error instanceof SmtpError) throw error;
    const wrapped = new SmtpError(error.code || "SMTP_CONNECTION_ERROR", "Не удалось отправить письмо через SMTP");
    wrapped.cause = error;
    throw wrapped;
  } finally {
    reader?.close();
    socket?.destroy();
  }
}
