import { resolve } from "node:path";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import { createEncryptedBackup } from "../src/ops/backup.js";

const config = loadConfig();
const logger = createLogger(config.logLevel, console);
const backupRoot = resolve(process.env.BACKUP_ROOT || "backups");

createEncryptedBackup({
  authDatabasePath: resolve(config.databasePath),
  businessDatabasePath: resolve(config.businessDatabasePath),
  storageRoot: resolve(config.fileStoragePath),
  backupRoot,
  keyHex: process.env.BACKUP_ENCRYPTION_KEY_HEX,
  retentionDays: Number(process.env.BACKUP_RETENTION_DAYS || 30),
  logger
}).then((result) => {
  console.log(JSON.stringify({ status: result.status, backupId: result.backupId, fileCount: result.fileCount }));
}).catch(() => {
  process.exitCode = 1;
});
