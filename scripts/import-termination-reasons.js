import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { openBusinessDatabase } from "../src/business/database.js";
import { createBusinessStorage } from "../src/business/storage.js";
import { loadConfig } from "../src/config.js";
import { parseTerminationReasonsWorkbook } from "../src/import/termination-reasons.js";
import { createLogger } from "../src/logger.js";

const sourcePath = process.argv[2];
const year = process.argv[3] || "2026";
if (!sourcePath) throw new Error("Укажите путь к книге причин увольнений");

const config = loadConfig({ envPath: ".env" });
const logger = createLogger(config.logLevel, console);
const database = openBusinessDatabase(config.businessDatabasePath);
try {
  const content = readFileSync(sourcePath);
  const parsed = parseTerminationReasonsWorkbook(content, { year });
  const storage = createBusinessStorage(database, { storageRoot: config.fileStoragePath, maxFileBytes: config.maxOriginalFileBytes, logger });
  const result = storage.importTerminationReasons({ filename: basename(sourcePath), content, year, records: parsed.records, createdBy: "local-hr-import" });
  console.log(JSON.stringify({ ...result, sheetName: parsed.sheetName }, null, 2));
} finally {
  database.close();
}
