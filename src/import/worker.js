import { parentPort, workerData } from "node:worker_threads";
import { parseWorkbookXlsx } from "./xlsx.js";

try {
  const parsed = parseWorkbookXlsx(Buffer.from(workerData));
  parentPort.postMessage({ ok: true, parsed });
} catch (error) {
  parentPort.postMessage({ ok: false, error: { name: error.name, code: error.code, message: error.message, statusCode: error.statusCode } });
}
