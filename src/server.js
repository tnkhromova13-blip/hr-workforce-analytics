import { setTimeout as wait } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createApp } from "./app.js";
import { openAuthDatabase } from "./auth/database.js";
import { createAuthService } from "./auth/service.js";
import { createAdminService } from "./auth/admin.js";
import { createRecoveryService } from "./auth/recovery.js";
import { openBusinessDatabase } from "./business/database.js";
import { createBusinessStorage } from "./business/storage.js";
import { createWorkforceService } from "./business/workforce.js";
import { createImportService } from "./import/service.js";
import { loadConfig } from "./config.js";
import { createLogger } from "./logger.js";
import { createBrandingService } from "./branding.js";
import { createMailService } from "./mail/service.js";

async function checkDependency(config, logger) {
  if (!config.dependencyUrl) return;

  for (let attempt = 1; attempt <= config.dependencyAttempts; attempt += 1) {
    try {
      const response = await fetch(config.dependencyUrl, {
        signal: AbortSignal.timeout(config.dependencyTimeoutMs)
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      logger.info("dependency_ready", "Зависимость доступна", { attempt });
      return;
    } catch (error) {
      logger.warning("dependency_unavailable", "Зависимость временно недоступна", {
        attempt,
        attempts: config.dependencyAttempts,
        errorName: error.name
      });
      if (attempt < config.dependencyAttempts) await wait(config.dependencyRetryMs);
    }
  }

  throw new Error("Зависимость недоступна после всех попыток. Проверьте DEPENDENCY_CHECK_URL");
}

export async function start({ envPath = ".env", processEnv = process.env, output = console } = {}) {
  let logger = createLogger("INFO", output);
  let database;
  let businessDatabase;
  let importer;
  let userRetentionTimer;

  try {
    const config = loadConfig({ envPath, processEnv });
    logger = createLogger(config.logLevel, output);
    logger.info("startup_started", "Запуск приложения", { environment: config.appEnv, host: config.host, port: config.port });
    await checkDependency(config, logger);
    database = openAuthDatabase(config.databasePath, { seedTestUsers: config.seedTestUsers });
    const auth = createAuthService(database, { sessionIdleMinutes: config.sessionIdleMinutes });
    const admin = createAdminService(database);
    const recovery = createRecoveryService(database, { tokenLifetimeMinutes: config.passwordResetMinutes });
    const mailer = createMailService({ database, config, logger });
    const userRetention = admin.anonymizeExpiredArchivedUsers();
    const adminAuditRetention = admin.cleanupExpiredAudit();
    const expiredResetTokens = recovery.cleanupExpired();
    const expiredMailEntries = mailer.cleanupExpired();
    logger.info("auth_database_ready", "База авторизации готова", { migrations: 5, seedEnabled: config.seedTestUsers, anonymizedCount: userRetention.anonymizedCount, removedCount: adminAuditRetention.removedCount + expiredResetTokens + expiredMailEntries });
    businessDatabase = openBusinessDatabase(config.businessDatabasePath);
    const businessStorage = createBusinessStorage(businessDatabase, {
      storageRoot: config.fileStoragePath,
      maxFileBytes: config.maxOriginalFileBytes,
      logger
    });
    importer = createImportService({ businessStorage, logger });
    const workforce = createWorkforceService(businessDatabase, { logger });
    const branding = createBrandingService({ logoPath: config.brandingLogoPath, logger });
    if (config.seedBusinessData) businessStorage.ensureSyntheticSeed();
    const pendingCleanup = businessStorage.cleanupPendingFileDeletions();
    businessStorage.verifyIntegrity();
    const auditRotation = businessStorage.cleanupBusinessAudit();
    const integrity = businessStorage.verifyIntegrity();
    logger.info("business_storage_ready", "Бизнес-хранилище готово", { migrations: 9, seedEnabled: config.seedBusinessData, checkedFiles: integrity.checkedFiles, checkedAuditEntries: integrity.checkedAuditEntries, removedCount: auditRotation.removedCount + pendingCleanup.removedCount });
    userRetentionTimer = setInterval(() => {
      try {
        const result = admin.anonymizeExpiredArchivedUsers();
        const adminAuditResult = admin.cleanupExpiredAudit();
        const businessAuditResult = businessStorage.cleanupBusinessAudit();
        recovery.cleanupExpired();
        mailer.cleanupExpired();
        if (result.anonymizedCount) logger.info("archived_users_anonymized", "Архивные пользователи обезличены", { anonymizedCount: result.anonymizedCount });
        if (adminAuditResult.removedCount) logger.info("admin_audit_rotated", "Старые записи административного аудита удалены", { removedCount: adminAuditResult.removedCount });
        if (businessAuditResult.removedCount) logger.info("business_audit_rotated", "Старые записи бизнес-аудита удалены", { removedCount: businessAuditResult.removedCount });
      } catch (error) {
        logger.error("retention_cleanup_failed", "Не удалось выполнить ежедневную очистку", { errorName: error.name, errorCode: error.code });
      }
    }, 24 * 60 * 60 * 1000);
    userRetentionTimer.unref?.();

    const server = createApp({ config, logger, auth, admin, recovery, mailer, businessStorage, importer, workforce, branding });
    await new Promise((resolve, reject) => {
      server.once("listening", resolve);
      server.once("error", reject);
      server.listen(config.port, config.host);
    });

    logger.info("startup_ready", "Приложение готово", {
      environment: config.appEnv,
      url: `http://${config.host}:${config.port}`
    });
    return { server, config, logger, database, businessDatabase, importer, mailer, userRetentionTimer };
  } catch (error) {
    if (userRetentionTimer) clearInterval(userRetentionTimer);
    importer?.close();
    if (businessDatabase) businessDatabase.close();
    if (database) database.close();
    if (error.code === "EADDRINUSE") {
      logger.warning("port_unavailable", "Порт уже занят", { errorCode: error.code });
    }
    logger.error("startup_aborted", "Запуск прерван", { errorName: error.name, errorCode: error.code, reason: error.message });
    throw error;
  }
}

function installShutdownHandlers(runtime) {
  const shutdown = (signal) => {
    runtime.logger.info("shutdown_started", "Остановка приложения", { signal });
    runtime.server.close(async (error) => {
      if (error) {
        runtime.logger.error("shutdown_failed", "Не удалось корректно остановить приложение", { errorName: error.name });
        process.exitCode = 1;
      } else {
        await runtime.mailer?.close();
        if (runtime.userRetentionTimer) clearInterval(runtime.userRetentionTimer);
        runtime.importer?.close();
        runtime.businessDatabase.close();
        runtime.database.close();
        runtime.logger.info("shutdown_complete", "Приложение остановлено");
      }
    });
  };
  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  start().then(installShutdownHandlers).catch(() => {
    process.exitCode = 1;
  });
}
