import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openAuthDatabase } from "../src/auth/database.js";
import { openBusinessDatabase } from "../src/business/database.js";
import { createBusinessStorage } from "../src/business/storage.js";
import { createEncryptedBackup, readBackupFreshness, restoreEncryptedBackup } from "../src/ops/backup.js";

const logger = { info() {}, warning() {}, error() {} };
const keyHex = "a".repeat(64);

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "hr-backup-"));
  const authPath = join(root, "source", "auth.sqlite");
  const businessPath = join(root, "source", "business.sqlite");
  const storageRoot = join(root, "source", "storage");
  const auth = openAuthDatabase(authPath, { seedTestUsers: true, now: () => new Date("2026-11-20T08:00:00Z") });
  const business = openBusinessDatabase(businessPath, { now: () => new Date("2026-11-20T08:00:00Z") });
  const storage = createBusinessStorage(business, { storageRoot, maxFileBytes: 10 * 1024 * 1024, logger, now: () => new Date("2026-11-20T08:00:00Z") });
  storage.ensureSyntheticSeed();
  return { root, authPath, businessPath, storageRoot, auth, business };
}

test("encrypted backup restores databases and originals into an isolated directory", async () => {
  const context = await fixture();
  try {
    const result = await createEncryptedBackup({
      authDatabasePath: context.authPath,
      businessDatabasePath: context.businessPath,
      storageRoot: context.storageRoot,
      backupRoot: join(context.root, "backups"),
      keyHex,
      now: () => new Date("2026-11-20T09:00:00Z"),
      logger
    });
    assert.equal(result.status, "success");
    assert.ok(result.fileCount > 2);
    assert.doesNotMatch((await readFile(join(result.backupPath, "auth_database.enc"))).toString("utf8"), /hr\.test/u);

    const restored = await restoreEncryptedBackup({ backupPath: result.backupPath, targetRoot: join(context.root, "restored"), keyHex, logger });
    assert.equal(restored.integrity, "ok");
    const authCopy = new DatabaseSync(join(context.root, "restored", "data", "auth.sqlite"), { readOnly: true });
    const businessCopy = new DatabaseSync(join(context.root, "restored", "data", "business.sqlite"), { readOnly: true });
    try {
      assert.equal(authCopy.prepare("SELECT COUNT(*) AS count FROM users").get().count, 4);
      assert.equal(businessCopy.prepare("SELECT COUNT(*) AS count FROM plans").get().count, 3);
    } finally {
      authCopy.close();
      businessCopy.close();
    }
    const freshness = await readBackupFreshness({ statusPath: join(context.root, "backups", "latest.json"), now: () => new Date("2026-11-21T08:59:59Z") });
    assert.equal(freshness.ready, true);
    const stale = await readBackupFreshness({ statusPath: join(context.root, "backups", "latest.json"), now: () => new Date("2026-11-21T09:00:01Z") });
    assert.equal(stale.ready, false);
  } finally {
    context.business.close();
    context.auth.close();
    await rm(context.root, { recursive: true, force: true });
  }
});

test("tampered backup and non-empty restore target are rejected", async () => {
  const context = await fixture();
  try {
    const result = await createEncryptedBackup({ authDatabasePath: context.authPath, businessDatabasePath: context.businessPath, storageRoot: context.storageRoot, backupRoot: join(context.root, "backups"), keyHex, logger });
    await mkdir(join(context.root, "occupied"), { recursive: true });
    await writeFile(join(context.root, "occupied", "keep.txt"), "keep");
    await assert.rejects(restoreEncryptedBackup({ backupPath: result.backupPath, targetRoot: join(context.root, "occupied"), keyHex, logger }), (error) => error.code === "RESTORE_TARGET_NOT_EMPTY");
    const manifestPath = join(result.backupPath, "manifest.enc");
    const manifest = await readFile(manifestPath);
    manifest[manifest.length - 1] ^= 1;
    await writeFile(manifestPath, manifest);
    await assert.rejects(restoreEncryptedBackup({ backupPath: result.backupPath, targetRoot: join(context.root, "tampered"), keyHex, logger }), (error) => error.code === "BACKUP_AUTHENTICATION_FAILED");
  } finally {
    context.business.close();
    context.auth.close();
    await rm(context.root, { recursive: true, force: true });
  }
});
