import { randomUUID } from "node:crypto";
import { hrRecoveryNoticeTemplate, passwordResetTemplate } from "./templates.js";
import { sendSmtpMessage } from "./smtp.js";

function safeErrorCode(error) {
  const code = String(error?.code || "MAIL_DELIVERY_FAILED").toUpperCase();
  return /^[A-Z0-9_]{1,80}$/u.test(code) ? code : "MAIL_DELIVERY_FAILED";
}

export function createMailService({ database, config, logger, transport = sendSmtpMessage, now = () => new Date() }) {
  const pending = new Set();
  const smtpOptions = {
    host: config.smtpHost,
    port: config.smtpPort,
    security: config.smtpSecurity,
    user: config.smtpUser,
    password: config.smtpPassword,
    from: config.smtpFrom,
    fromName: config.smtpFromName,
    timeoutMs: config.smtpTimeoutMs,
    clientName: config.smtpClientName
  };

  function record({ userId, recipient, template, status, errorCode = null, sentAt = null }) {
    database.prepare(`INSERT INTO mail_delivery_log
      (id, user_id, recipient, template, status, error_code, created_at, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(randomUUID(), userId || null, recipient, template, status, errorCode, now().toISOString(), sentAt);
  }

  async function deliver({ userId, recipient, template, message }) {
    if (!config.smtpEnabled) {
      record({ userId, recipient, template, status: "SKIPPED", errorCode: "SMTP_DISABLED" });
      logger.warning("mail_delivery_skipped", "Отправка письма отключена", { userId, code: "SMTP_DISABLED" });
      return { status: "SKIPPED" };
    }
    try {
      await transport(smtpOptions, { to: recipient, ...message });
      record({ userId, recipient, template, status: "SENT", sentAt: now().toISOString() });
      logger.info("mail_delivery_sent", "Письмо отправлено", { userId, action: template });
      return { status: "SENT" };
    } catch (error) {
      const errorCode = safeErrorCode(error);
      record({ userId, recipient, template, status: "FAILED", errorCode });
      logger.error("mail_delivery_failed", "Не удалось отправить письмо", { userId, errorCode, action: template });
      return { status: "FAILED", errorCode };
    }
  }

  async function runRecovery(request, resetUrl) {
    const userMessage = passwordResetTemplate({
      appName: config.appName,
      firstName: request.user.first_name,
      resetUrl,
      lifetimeMinutes: config.passwordResetMinutes
    });
    const userDelivery = await deliver({
      userId: request.user.id,
      recipient: request.user.email,
      template: "PASSWORD_RESET_LINK",
      message: userMessage
    });
    const notice = hrRecoveryNoticeTemplate({
      appName: config.appName,
      firstName: request.user.first_name,
      lastName: request.user.last_name,
      login: request.user.login
    });
    const hrDeliveries = [];
    for (const recipient of [...new Set(request.hrRecipients)]) {
      hrDeliveries.push(await deliver({
        userId: request.user.id,
        recipient,
        template: "HR_RECOVERY_NOTICE",
        message: notice
      }));
    }
    return { userDelivery, hrDeliveries };
  }

  function sendRecovery(request, resetUrl) {
    const task = runRecovery(request, resetUrl);
    pending.add(task);
    void task.then(() => pending.delete(task), () => pending.delete(task));
    return task;
  }

  function listDeliveries(limit = 50) {
    return database.prepare(`SELECT recipient, template, status, error_code, created_at, sent_at
      FROM mail_delivery_log ORDER BY created_at DESC LIMIT ?`).all(Math.max(1, Math.min(Number(limit) || 50, 200)));
  }

  function cleanupExpired() {
    const cutoff = new Date(now());
    cutoff.setUTCMonth(cutoff.getUTCMonth() - 36);
    return database.prepare("DELETE FROM mail_delivery_log WHERE created_at < ?").run(cutoff.toISOString()).changes;
  }

  async function close() {
    await Promise.allSettled([...pending]);
  }

  return { sendRecovery, listDeliveries, cleanupExpired, close };
}
