import { createHash, randomUUID } from "node:crypto";

const ACTIONS = new Set([
  "DATA_PUBLISHED",
  "TERMINATION_DATA_PUBLISHED",
  "ORIGINAL_DOWNLOADED",
  "TERMINATION_ORIGINAL_DOWNLOADED",
  "RETENTION_SETTING_UPDATED",
  "PUBLISHED_DATA_DELETED",
  "USER_ANONYMIZED",
  "AUDIT_ROTATED"
]);

const DETAIL_FIELDS = new Set([
  "sourceType", "uploadId", "reportingYear", "rowCount", "sizeBytes", "correction",
  "setting", "oldValue", "newValue", "removedCount", "retentionDays", "versionCount"
]);

function safeDetails(details = {}) {
  return Object.fromEntries(Object.entries(details)
    .filter(([key, value]) => DETAIL_FIELDS.has(key) && ["string", "number", "boolean"].includes(typeof value))
    .sort(([left], [right]) => left.localeCompare(right)));
}

function entryHash(entry) {
  return createHash("sha256").update(JSON.stringify([
    entry.id,
    entry.actorId,
    entry.action,
    entry.targetType || null,
    entry.targetId || null,
    entry.detailsJson,
    entry.createdAt,
    entry.previousHash || null
  ])).digest("hex");
}

export class BusinessAuditError extends Error {
  constructor(code, message, statusCode = 500) {
    super(message);
    this.name = "BusinessAuditError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

export function createBusinessAudit(database, { now = () => new Date(), retentionDays = 1095 } = {}) {
  function appendInTransaction({ actorId, action, targetType = null, targetId = null, details = {} }) {
    if (!actorId || !ACTIONS.has(action)) throw new BusinessAuditError("INVALID_AUDIT_EVENT", "Не удалось записать безопасный аудит");
    const state = database.prepare("SELECT anchor_hash, head_hash FROM business_audit_state WHERE id = 1").get();
    const entry = {
      id: randomUUID(),
      actorId: String(actorId),
      action,
      targetType: targetType ? String(targetType) : null,
      targetId: targetId ? String(targetId) : null,
      detailsJson: JSON.stringify(safeDetails(details)),
      createdAt: now().toISOString(),
      previousHash: state?.head_hash || state?.anchor_hash || null
    };
    const hash = entryHash(entry);
    database.prepare(`INSERT INTO business_audit
      (id, actor_id, action, target_type, target_id, details_json, created_at, previous_hash, entry_hash)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(entry.id, entry.actorId, entry.action, entry.targetType, entry.targetId, entry.detailsJson, entry.createdAt, entry.previousHash, hash);
    database.prepare("UPDATE business_audit_state SET head_hash = ?, retention_days = ? WHERE id = 1")
      .run(hash, retentionDays);
    return { ...entry, entryHash: hash };
  }

  function record(event) {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = appendInTransaction(event);
      database.exec("COMMIT");
      return result;
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
  }

  function list(requester, limit = 200) {
    if (requester.role !== "HR") throw new BusinessAuditError("ACCESS_DENIED", "Бизнес-аудит доступен только HR", 403);
    const boundedLimit = Math.min(500, Math.max(1, Number(limit) || 200));
    return database.prepare(`SELECT id, actor_id, action, target_type, target_id, details_json, created_at
      FROM business_audit ORDER BY sequence DESC LIMIT ?`).all(boundedLimit)
      .map((row) => ({ ...row, details: JSON.parse(row.details_json) }));
  }

  function verify() {
    const state = database.prepare("SELECT anchor_hash, head_hash FROM business_audit_state WHERE id = 1").get();
    let expectedPrevious = state?.anchor_hash || null;
    const rows = database.prepare("SELECT * FROM business_audit ORDER BY sequence").all();
    for (const row of rows) {
      if ((row.previous_hash || null) !== expectedPrevious) throw new BusinessAuditError("AUDIT_INTEGRITY_FAILED", "Целостность журнала бизнес-действий нарушена");
      const expectedHash = entryHash({
        id: row.id,
        actorId: row.actor_id,
        action: row.action,
        targetType: row.target_type,
        targetId: row.target_id,
        detailsJson: row.details_json,
        createdAt: row.created_at,
        previousHash: row.previous_hash
      });
      if (row.entry_hash !== expectedHash) throw new BusinessAuditError("AUDIT_INTEGRITY_FAILED", "Целостность журнала бизнес-действий нарушена");
      expectedPrevious = row.entry_hash;
    }
    if ((state?.head_hash || state?.anchor_hash || null) !== expectedPrevious) throw new BusinessAuditError("AUDIT_INTEGRITY_FAILED", "Целостность журнала бизнес-действий нарушена");
    return { checkedEntries: rows.length };
  }

  function cleanupExpired() {
    verify();
    const cutoff = new Date(now().getTime() - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const expired = database.prepare("SELECT id, entry_hash FROM business_audit WHERE created_at < ? ORDER BY sequence").all(cutoff);
    if (!expired.length) return { removedCount: 0, retentionDays };
    database.exec("BEGIN IMMEDIATE");
    try {
      database.prepare("UPDATE business_audit_state SET anchor_hash = ?, retention_days = ? WHERE id = 1")
        .run(expired.at(-1).entry_hash, retentionDays);
      database.prepare("DELETE FROM business_audit WHERE created_at < ?").run(cutoff);
      appendInTransaction({ actorId: "system", action: "AUDIT_ROTATED", targetType: "BUSINESS_AUDIT", details: { removedCount: expired.length, retentionDays } });
      database.exec("COMMIT");
    } catch (error) {
      database.exec("ROLLBACK");
      throw error;
    }
    verify();
    return { removedCount: expired.length, retentionDays };
  }

  return { appendInTransaction, record, list, verify, cleanupExpired };
}
