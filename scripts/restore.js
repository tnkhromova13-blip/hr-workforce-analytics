import { resolve } from "node:path";
import { createLogger } from "../src/logger.js";
import { restoreEncryptedBackup } from "../src/ops/backup.js";

const [backupPath, targetRoot] = process.argv.slice(2);
if (!backupPath || !targetRoot) {
  console.error("Использование: node scripts/restore.js <папка-копии> <пустая-папка-восстановления>");
  process.exitCode = 2;
} else {
  restoreEncryptedBackup({
    backupPath: resolve(backupPath),
    targetRoot: resolve(targetRoot),
    keyHex: process.env.BACKUP_ENCRYPTION_KEY_HEX,
    logger: createLogger(process.env.LOG_LEVEL || "INFO", console)
  }).then((result) => {
    console.log(JSON.stringify(result));
  }).catch(() => {
    process.exitCode = 1;
  });
}
