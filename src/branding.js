import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname } from "node:path";

const DEFAULT_LOGO = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><rect width="64" height="64" rx="16" fill="#38c9bc"/><path d="M18 33l9 9 19-23" fill="none" stroke="#17203b" stroke-width="7" stroke-linecap="round" stroke-linejoin="round"/></svg>`);

export function createBrandingService({ logoPath = "data/branding-logo.bin", logger } = {}) {
  const metadataPath = `${logoPath}.json`;
  function getLogo() {
    if (!existsSync(logoPath) || !existsSync(metadataPath)) return { content: DEFAULT_LOGO, contentType: "image/svg+xml", custom: false };
    const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
    return { content: readFileSync(logoPath), contentType: metadata.contentType, custom: true };
  }
  function saveLogo({ content, filename = "logo" }) {
    if (!Buffer.isBuffer(content) || !content.length) throw Object.assign(new Error("Выберите файл логотипа"), { statusCode: 422 });
    if (content.length > 2 * 1024 * 1024) throw Object.assign(new Error("Логотип должен быть не больше 2 МиБ"), { statusCode: 413 });
    let contentType = "";
    if (content.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) contentType = "image/png";
    else if (content[0] === 0xff && content[1] === 0xd8 && content.at(-2) === 0xff && content.at(-1) === 0xd9) contentType = "image/jpeg";
    else if (content.subarray(0, 4).toString("ascii") === "RIFF" && content.subarray(8, 12).toString("ascii") === "WEBP") contentType = "image/webp";
    if (!contentType) throw Object.assign(new Error("Поддерживаются только PNG, JPEG и WebP"), { statusCode: 422 });
    mkdirSync(dirname(logoPath), { recursive: true });
    writeFileSync(logoPath, content);
    writeFileSync(metadataPath, JSON.stringify({ contentType, filename, updatedAt: new Date().toISOString() }));
    logger?.info("branding_logo_saved", "Логотип сервиса сохранён", { contentType, sizeBytes: content.length });
    return getLogo();
  }
  return { getLogo, saveLogo };
}
