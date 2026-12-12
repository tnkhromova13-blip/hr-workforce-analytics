import { inflateRawSync } from "node:zlib";

export class XlsxError extends Error {
  constructor(code, message, statusCode = 422) {
    super(message);
    this.name = "XlsxError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

function xmlText(value = "") {
  return value.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&apos;", "'").replaceAll("&amp;", "&");
}

function unzip(buffer, maxExpandedBytes = 40 * 1024 * 1024, maxEntries = 1_000) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 || buffer.readUInt32LE(0) !== 0x04034b50) {
    throw new XlsxError("FAKE_FORMAT", "Файл не является книгой Excel .xlsx");
  }
  const eocd = buffer.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocd < 0) throw new XlsxError("FAKE_FORMAT", "Структура книги Excel повреждена");
  const count = buffer.readUInt16LE(eocd + 10);
  if (count > maxEntries) throw new XlsxError("TOO_MANY_ENTRIES", "В книге Excel слишком много внутренних файлов", 413);
  let offset = buffer.readUInt32LE(eocd + 16);
  const files = new Map();
  let expanded = 0;
  for (let index = 0; index < count; index += 1) {
    if (offset < 0 || offset + 46 > buffer.length) throw new XlsxError("FAKE_FORMAT", "Каталог книги Excel повреждён");
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new XlsxError("FAKE_FORMAT", "Каталог книги Excel повреждён");
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const expandedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    if (offset + 46 + nameLength + extraLength + commentLength > buffer.length || localOffset + 30 > buffer.length) {
      throw new XlsxError("FAKE_FORMAT", "Структура книги Excel повреждена");
    }
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString("utf8");
    expanded += expandedSize;
    if (expanded > maxExpandedBytes) throw new XlsxError("EXPANDED_TOO_LARGE", "Распакованная книга Excel слишком велика", 413);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    if (start < 0 || start + compressedSize > buffer.length) throw new XlsxError("FAKE_FORMAT", "Структура книги Excel повреждена");
    const packed = buffer.subarray(start, start + compressedSize);
    let unpacked;
    try {
      if (method === 0) unpacked = packed;
      else if (method === 8) unpacked = inflateRawSync(packed, { maxOutputLength: Math.max(1, Math.min(expandedSize || 1, maxExpandedBytes - (expanded - expandedSize))) });
      else throw new XlsxError("UNSUPPORTED_COMPRESSION", "Книга использует неподдерживаемое сжатие");
    } catch (error) {
      if (error instanceof XlsxError) throw error;
      if (new Set(["ERR_BUFFER_TOO_LARGE", "ERR_OUT_OF_RANGE", "Z_BUF_ERROR"]).has(error.code)) {
        throw new XlsxError("EXPANDED_TOO_LARGE", "Распакованная книга Excel слишком велика", 413);
      }
      throw new XlsxError("FAKE_FORMAT", "Структура книги Excel повреждена");
    }
    if (unpacked.length !== expandedSize) throw new XlsxError("FAKE_FORMAT", "Размер содержимого книги Excel не совпадает с каталогом");
    files.set(name, unpacked);
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return files;
}

function cellColumn(reference) {
  let result = 0;
  for (const character of reference.match(/^[A-Z]+/u)?.[0] || "") result = result * 26 + character.charCodeAt(0) - 64;
  return result - 1;
}

function sheetRows(sheet, shared) {
  const rows = [];
  for (const rowMatch of sheet.matchAll(/<row\b([^>]*)>([\s\S]*?)<\/row>/gu)) {
    const rowNumber = Number(rowMatch[1].match(/\br="(\d+)"/u)?.[1] || rows.length + 1);
    const row = [];
    for (const cell of rowMatch[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/gu)) {
      const reference = cell[1].match(/\br="([A-Z]+\d+)"/u)?.[1];
      if (!reference) continue;
      const type = cell[1].match(/\bt="([^"]+)"/u)?.[1];
      const raw = cell[2]?.match(/<v\b[^>]*>([\s\S]*?)<\/v>/u)?.[1] ?? cell[2]?.match(/<t\b[^>]*>([\s\S]*?)<\/t>/u)?.[1] ?? "";
      let value = type === "s" ? shared[Number(raw)] ?? "" : xmlText(raw);
      if (!new Set(["s", "inlineStr", "str", "b"]).has(type) && value !== "" && Number.isFinite(Number(value))) value = Number(value);
      if (type === "b") value = value === "1";
      row[cellColumn(reference)] = value;
    }
    rows[rowNumber - 1] = row.map((value) => value ?? "");
  }
  return rows.map((row) => row || []);
}

export function parseWorkbookXlsx(buffer) {
  const files = unzip(buffer);
  const workbook = files.get("xl/workbook.xml")?.toString("utf8");
  const relationships = files.get("xl/_rels/workbook.xml.rels")?.toString("utf8");
  if (!workbook || !relationships) throw new XlsxError("FAKE_FORMAT", "В книге отсутствует описание листов");
  const sharedXml = files.get("xl/sharedStrings.xml")?.toString("utf8") || "";
  const shared = [...sharedXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/gu)].map((match) => xmlText([...match[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/gu)].map((part) => part[1]).join("")));
  const targets = new Map([...relationships.matchAll(/<Relationship\b([^>]*)\/?>(?:<\/Relationship>)?/gu)].map((match) => {
    const id = match[1].match(/\bId="([^"]+)"/u)?.[1];
    const target = match[1].match(/\bTarget="([^"]+)"/u)?.[1];
    return [id, target];
  }).filter(([id, target]) => id && target));
  const sheets = [];
  for (const match of workbook.matchAll(/<sheet\b([^>]*)\/?>(?:<\/sheet>)?/gu)) {
    const name = xmlText(match[1].match(/\bname="([^"]+)"/u)?.[1] || "Лист");
    const relationshipId = match[1].match(/\br:id="([^"]+)"/u)?.[1];
    const target = targets.get(relationshipId);
    const path = target?.startsWith("/") ? target.slice(1) : `xl/${target || "worksheets/sheet1.xml"}`.replaceAll("xl/../", "");
    const xml = files.get(path)?.toString("utf8");
    if (!xml) throw new XlsxError("FAKE_FORMAT", `Лист «${name}» не найден`);
    sheets.push({ name, rows: sheetRows(xml, shared) });
  }
  if (!sheets.length) throw new XlsxError("NO_DATA", "В книге нет листов с данными");
  return { sheets };
}

export function parseXlsx(buffer) {
  const first = parseWorkbookXlsx(buffer).sheets[0];
  const sheetName = first.name;
  const rows = first.rows;
  if (rows.length < 2) throw new XlsxError("NO_DATA", "В книге нет строк данных");
  return { sheetName, headers: rows[0].map((value) => String(value).trim()), rows: rows.slice(1) };
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStored(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, source] of entries) {
    const nameBuffer = Buffer.from(name);
    const data = Buffer.from(source);
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuffer.length, 26);
    locals.push(local, nameBuffer, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24); central.writeUInt16LE(nameBuffer.length, 28); central.writeUInt32LE(offset, 42);
    centrals.push(central, nameBuffer);
    offset += local.length + nameBuffer.length + data.length;
  }
  const centralData = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(centralData.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralData, end]);
}

function escapeXml(value) {
  return String(value).replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function createWorkbookXlsx(sheets) {
  if (!Array.isArray(sheets) || !sheets.length) throw new TypeError("Нужен хотя бы один лист");
  const entries = [];
  const overrides = sheets.map((_, index) => `<Override PartName="/xl/worksheets/sheet${index + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`).join("");
  entries.push(["[Content_Types].xml", `<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>${overrides}</Types>`]);
  entries.push(["_rels/.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`]);
  entries.push(["xl/workbook.xml", `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheets.map((sheet, index) => `<sheet name="${escapeXml(sheet.name)}" sheetId="${index + 1}" r:id="rId${index + 1}"/>`).join("")}</sheets></workbook>`]);
  entries.push(["xl/_rels/workbook.xml.rels", `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${sheets.map((_, index) => `<Relationship Id="rId${index + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${index + 1}.xml"/>`).join("")}</Relationships>`]);
  sheets.forEach((sheet, sheetIndex) => {
    const sheetRows = sheet.rows.map((row, rowIndex) => `<row r="${rowIndex + 1}">${row.map((value, columnIndex) => {
      if (value === undefined || value === null || value === "") return "";
      let number = columnIndex + 1; let column = "";
      while (number) { column = String.fromCharCode(65 + ((number - 1) % 26)) + column; number = Math.floor((number - 1) / 26); }
      return typeof value === "number" ? `<c r="${column}${rowIndex + 1}"><v>${value}</v></c>` : `<c r="${column}${rowIndex + 1}" t="inlineStr"><is><t>${escapeXml(value)}</t></is></c>`;
    }).join("")}</row>`).join("");
    entries.push([`xl/worksheets/sheet${sheetIndex + 1}.xml`, `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${sheetRows}</sheetData></worksheet>`]);
  });
  return zipStored(entries);
}

export function createMovementTemplate(period = "2026-08", dataRows = [["A", period, 48, 5, 3, 12, 2]], headers = ["Код подразделения", "Период", "Численность", "Приёмы", "Увольнения", "Текучесть", "Прирост"], sheetName = "Движение") {
  return createWorkbookXlsx([{ name: sheetName, rows: [headers, ...dataRows] }]);
}
