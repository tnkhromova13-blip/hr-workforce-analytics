import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

const MAGIC = Buffer.from("HRBK1", "ascii");
const IV_BYTES = 12;
const TAG_BYTES = 16;

export class BackupError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "BackupError";
    this.code = code;
  }
}

function encryptionKey(keyHex) {
  if (!/^[a-f0-9]{64}$/iu.test(keyHex || "")) {
    throw new BackupError("INVALID_BACKUP_KEY", "Ключ резервного копирования должен содержать 64 шестнадцатеричных символа");
  }
  return Buffer.from(keyHex, "hex");
}

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function encrypt(value, key) {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([cipher.update(value), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ciphertext]);
}

function decrypt(value, key) {
  if (value.length < MAGIC.length + IV_BYTES + TAG_BYTES || !value.subarray(0, MAGIC.length).equals(MAGIC)) {
    throw new BackupError("INVALID_BACKUP_FORMAT", "Файл резервной копии имеет неверный формат");
  }
  try {
    const ivStart = MAGIC.length;
    const tagStart = ivStart + IV_BYTES;
    const contentStart = tagStart + TAG_BYTES;
    const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(ivStart, tagStart));
    decipher.setAuthTag(value.subarray(tagStart, contentStart));
    return Buffer.concat([decipher.update(value.subarray(contentStart)), decipher.final()]);
  } catch {
    throw new BackupError("BACKUP_AUTHENTICATION_FAILED", "Не удалось проверить целостность зашифрованной копии");
  }
}

function assertSeparatePath(candidate, protectedPaths) {
  const target = resolve(candidate);
  for (const protectedPath of protectedPaths.map((item) => resolve(item))) {
    if (target === protectedPath || target.startsWith(`${protectedPath}${sep}`) || protectedPath.startsWith(`${target}${sep}`)) {
      throw new BackupError("UNSAFE_BACKUP_PATH", "Папка копий должна быть отделена от рабочих баз и файлов");
    }
  }
}

function safeRelative(value) {
  if (!value || value.includes("\0") || value === ".." || value.startsWith(`..${sep}`) || resolve("/safe", value).startsWith(resolve("/safe")) === false) {
    throw new BackupError("UNSAFE_BACKUP_ENTRY", "Копия содержит небезопасный путь");
  }
  return value;
}

async function listFiles(root) {
  if (!existsSync(root)) return [];
  const result = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const fullPath = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new BackupError("SYMLINK_NOT_ALLOWED", "Символические ссылки в файловом хранилище запрещены");
      if (entry.isDirectory()) await visit(fullPath);
      else if (entry.isFile()) result.push(fullPath);
    }
  }
  await visit(root);
  return result.sort();
}

async function encryptSource(sourcePath, encryptedPath, key, kind, logicalPath) {
  const contents = await readFile(sourcePath);
  await mkdir(dirname(encryptedPath), { recursive: true });
  await writeFile(encryptedPath, encrypt(contents, key), { flag: "wx" });
  return { kind, logicalPath, sizeBytes: contents.length, checksumSha256: sha256(contents) };
}

async function snapshotDatabase(sourcePath, temporaryPath) {
  const source = new DatabaseSync(sourcePath, { readOnly: true });
  try {
    await backup(source, temporaryPath);
  } finally {
    source.close();
  }
}

async function removeExpiredBackups(backupRoot, retentionDays, currentTime, logger) {
  const threshold = currentTime.getTime() - retentionDays * 24 * 60 * 60 * 1000;
  for (const entry of await readdir(backupRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".partial-")) continue;
    const metadataPath = join(backupRoot, entry.name, "metadata.json");
    try {
      const metadata = JSON.parse(await readFile(metadataPath, "utf8"));
      if (new Date(metadata.createdAt).getTime() < threshold) {
        await rm(join(backupRoot, entry.name), { recursive: true, force: true });
        logger?.info("backup_expired_removed", "Просроченная резервная копия удалена", { backupId: entry.name });
      }
    } catch (error) {
      logger?.warning("backup_retention_skipped", "Не удалось проверить срок хранения копии", { backupId: entry.name, errorName: error.name });
    }
  }
}

export async function createEncryptedBackup({ authDatabasePath, businessDatabasePath, storageRoot, backupRoot, keyHex, retentionDays = 30, now = () => new Date(), logger } = {}) {
  const key = encryptionKey(keyHex);
  const currentTime = now();
  const backupId = currentTime.toISOString().replaceAll(":", "-").replaceAll(".", "-");
  const resolvedBackupRoot = resolve(backupRoot);
  assertSeparatePath(resolvedBackupRoot, [authDatabasePath, businessDatabasePath, storageRoot]);
  await mkdir(resolvedBackupRoot, { recursive: true });
  const staging = join(resolvedBackupRoot, `.partial-${backupId}-${randomBytes(4).toString("hex")}`);
  const finalPath = join(resolvedBackupRoot, backupId);
  await mkdir(staging, { recursive: false });
  const files = [];
  try {
    for (const [kind, sourcePath, logicalPath] of [
      ["auth_database", authDatabasePath, "data/auth.sqlite"],
      ["business_database", businessDatabasePath, "data/business.sqlite"]
    ]) {
      const temporary = join(staging, `${kind}.sqlite.tmp`);
      await snapshotDatabase(sourcePath, temporary);
      files.push(await encryptSource(temporary, join(staging, `${kind}.enc`), key, kind, logicalPath));
      await rm(temporary, { force: true });
    }
    for (const sourcePath of await listFiles(storageRoot)) {
      const logicalPath = relative(resolve(storageRoot), resolve(sourcePath));
      safeRelative(logicalPath);
      files.push(await encryptSource(sourcePath, join(staging, "originals", `${logicalPath}.enc`), key, "original", join("storage", "originals", logicalPath)));
    }
    const manifest = { formatVersion: 1, backupId, createdAt: currentTime.toISOString(), files };
    await writeFile(join(staging, "manifest.enc"), encrypt(Buffer.from(JSON.stringify(manifest)), key), { flag: "wx" });
    await writeFile(join(staging, "metadata.json"), `${JSON.stringify({ formatVersion: 1, backupId, createdAt: manifest.createdAt, fileCount: files.length })}\n`, { flag: "wx" });
    await rename(staging, finalPath);
    const status = { status: "success", backupId, createdAt: manifest.createdAt, fileCount: files.length };
    await writeFile(join(resolvedBackupRoot, "latest.json"), `${JSON.stringify(status)}\n`);
    await removeExpiredBackups(resolvedBackupRoot, retentionDays, currentTime, logger);
    logger?.info("backup_completed", "Резервная копия базы и файлов создана", { backupId, fileCount: files.length });
    return { ...status, backupPath: finalPath };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    const failure = { status: "error", failedAt: currentTime.toISOString(), errorCode: error.code || "BACKUP_FAILED" };
    await writeFile(join(resolvedBackupRoot, "last-failure.json"), `${JSON.stringify(failure)}\n`).catch(() => {});
    logger?.error("backup_failed", "Не удалось создать резервную копию", { errorName: error.name, errorCode: error.code });
    throw error;
  }
}

function verifyDatabase(databasePath) {
  const database = new DatabaseSync(databasePath, { readOnly: true });
  try {
    const integrity = database.prepare("PRAGMA integrity_check").all();
    if (integrity.length !== 1 || integrity[0].integrity_check !== "ok") throw new BackupError("DATABASE_INTEGRITY_FAILED", "Проверка восстановленной базы завершилась ошибкой");
  } finally {
    database.close();
  }
}

export async function restoreEncryptedBackup({ backupPath, targetRoot, keyHex, now = () => new Date(), logger } = {}) {
  const key = encryptionKey(keyHex);
  const resolvedBackup = resolve(backupPath);
  const resolvedTarget = resolve(targetRoot);
  if (resolvedTarget === resolvedBackup || resolvedTarget.startsWith(`${resolvedBackup}${sep}`) || resolvedBackup.startsWith(`${resolvedTarget}${sep}`)) {
    throw new BackupError("UNSAFE_RESTORE_PATH", "Среда восстановления должна быть отделена от папки резервной копии");
  }
  if (existsSync(resolvedTarget)) {
    const entries = await readdir(resolvedTarget);
    if (entries.length > 0) throw new BackupError("RESTORE_TARGET_NOT_EMPTY", "Папка восстановления должна быть пустой");
    await rm(resolvedTarget, { recursive: true, force: true });
  }
  const staging = `${resolvedTarget}.partial-${randomBytes(4).toString("hex")}`;
  await mkdir(staging, { recursive: true });
  try {
    const manifest = JSON.parse(decrypt(await readFile(join(resolvedBackup, "manifest.enc")), key).toString("utf8"));
    if (manifest.formatVersion !== 1 || !Array.isArray(manifest.files)) throw new BackupError("INVALID_MANIFEST", "Манифест резервной копии не поддерживается");
    for (const item of manifest.files) {
      const logicalPath = safeRelative(item.logicalPath);
      const sourcePath = item.kind === "auth_database" || item.kind === "business_database"
        ? join(resolvedBackup, `${item.kind}.enc`)
        : join(resolvedBackup, "originals", `${relative(join("storage", "originals"), logicalPath)}.enc`);
      const contents = decrypt(await readFile(sourcePath), key);
      if (contents.length !== item.sizeBytes || sha256(contents) !== item.checksumSha256) {
        throw new BackupError("CHECKSUM_MISMATCH", "Контрольная сумма восстановленного файла не совпадает");
      }
      const destination = resolve(staging, logicalPath);
      if (!destination.startsWith(`${resolve(staging)}${sep}`)) throw new BackupError("UNSAFE_BACKUP_ENTRY", "Копия содержит небезопасный путь");
      await mkdir(dirname(destination), { recursive: true });
      await writeFile(destination, contents, { flag: "wx" });
    }
    verifyDatabase(join(staging, "data", "auth.sqlite"));
    verifyDatabase(join(staging, "data", "business.sqlite"));
    await writeFile(join(staging, "restore-result.json"), `${JSON.stringify({ backupId: manifest.backupId, restoredAt: now().toISOString(), integrity: "ok" })}\n`, { flag: "wx" });
    await rename(staging, resolvedTarget);
    logger?.info("restore_completed", "Резервная копия восстановлена в изолированной среде", { backupId: manifest.backupId });
    return { backupId: manifest.backupId, targetRoot: resolvedTarget, fileCount: manifest.files.length, integrity: "ok" };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    logger?.error("restore_failed", "Не удалось восстановить резервную копию", { errorName: error.name, errorCode: error.code });
    throw error;
  }
}

export async function readBackupFreshness({ statusPath, maxAgeHours = 24, now = () => new Date() } = {}) {
  try {
    const status = JSON.parse(await readFile(statusPath, "utf8"));
    const ageMs = now().getTime() - new Date(status.createdAt).getTime();
    return { ready: status.status === "success" && ageMs >= 0 && ageMs <= maxAgeHours * 60 * 60 * 1000, status, ageMs };
  } catch (error) {
    return { ready: false, status: null, errorCode: error.code || "INVALID_BACKUP_STATUS" };
  }
}
