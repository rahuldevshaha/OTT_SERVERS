import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import axios from "axios";
import FormData from "form-data";

const log = (step, message) => console.log(`[${new Date().toLocaleString("en-GB", { hour12: false })}] [CUSTOM:${step}] ${message}`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function getConfig() {
  return {
    singleUrl: process.env.CUSTOM_API_SINGLE_URL || "https://demo-upload-server.onrender.com/api/upload",
    batchUrl: process.env.CUSTOM_API_BATCH_URL || "https://demo-upload-server.onrender.com/api/upload/batch",
    singleField: process.env.CUSTOM_API_SINGLE_FIELD || "file",
    batchField: process.env.CUSTOM_API_BATCH_FIELD || "files",
    useBatch: process.env.CUSTOM_API_USE_BATCH !== "false",
    batchSize: Math.max(1, Math.min(50, Number(process.env.CUSTOM_API_BATCH_SIZE || 10))),
    retries: Math.max(1, Number(process.env.CUSTOM_API_RETRIES || 3)),
    timeout: Math.max(30000, Number(process.env.CUSTOM_API_TIMEOUT_MS || 180000)),
    interval: Math.max(0, Number(process.env.CUSTOM_API_INTERVAL_MS || 300)),
    publicBaseUrl: String(process.env.CUSTOM_API_PUBLIC_BASE_URL || "").trim().replace(/\/$/, ""),
  };
}

function normalizeUrl(rawUrl, config) {
  const parsed = new URL(rawUrl);
  if (!/^https?:$/.test(parsed.protocol)) throw new Error(`Unsupported custom upload URL protocol: ${parsed.protocol}`);
  const isLoopback = ["localhost", "127.0.0.1", "0.0.0.0"].includes(parsed.hostname.toLowerCase());
  if (config.publicBaseUrl || isLoopback) {
    // Some upload APIs return their internal localhost URL. Rewrite only that
    // origin to the configured public URL (or the upload API origin), preserving
    // the returned path/query. This keeps the M3U8 reachable by remote players.
    const publicBase = new URL(config.publicBaseUrl || config.singleUrl);
    parsed.protocol = publicBase.protocol;
    parsed.host = publicBase.host;
  }
  return parsed.href;
}

function extractUploadedFiles(payload) {
  const found = [];
  const seen = new Set();
  const visit = (value, depth = 0) => {
    if (!value || depth > 6) return;
    if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
    if (typeof value !== "object") return;
    if (typeof value.url === "string") {
      const key = `${value.originalName || value.originalname || value.fileName || value.filename || ""}|${value.url}`;
      if (!seen.has(key)) { seen.add(key); found.push(value); }
      return;
    }
    for (const [key, child] of Object.entries(value)) {
      if (["files", "file", "data", "results", "uploaded", "uploadedFiles", "items"].includes(key)) visit(child, depth + 1);
    }
  };
  visit(payload);
  return found;
}

function mapResponseFiles(payload, names, config) {
  if (payload?.success === false) throw new Error(`Custom API rejected upload: ${JSON.stringify(payload).slice(0, 1200)}`);
  const rows = extractUploadedFiles(payload);
  if (rows.length !== names.length) {
    throw new Error(`Custom API returned ${rows.length} file URL(s) for ${names.length} uploaded PNG(s). Response: ${JSON.stringify(payload).slice(0, 1200)}`);
  }
  const byName = new Map();
  rows.forEach((row, index) => {
    const originalName = row.originalName || row.originalname || row.name || names[index];
    const matchedName = names.includes(path.basename(originalName)) ? path.basename(originalName) : names[index];
    if (!row.url) throw new Error(`Custom API response missing file.url for ${matchedName}`);
    const mimeType = String(row.mimeType || row.mimetype || "image/png").toLowerCase();
    if (["image/webp", "image/jpeg", "image/jpg", "image/gif"].includes(mimeType)) {
      throw new Error(`Custom API converted ${matchedName} to ${mimeType}; carrier PNGs must remain lossless image/png`);
    }
    byName.set(matchedName, {
      name: matchedName,
      url: normalizeUrl(row.url, config),
      fileName: row.fileName || row.filename || null,
      originalName: row.originalName || row.originalname || matchedName,
      folder: row.folder || null,
      mimeType,
      size: Number(row.size) || null,
      uploadedAt: new Date().toISOString(),
    });
  });
  return names.map(name => byName.get(name)).filter(Boolean);
}

async function postBatch(filePaths, config) {
  let lastError;
  for (let attempt = 1; attempt <= config.retries; attempt++) {
    const form = new FormData();
    const streams = [];
    try {
      for (const filePath of filePaths) {
        const stream = fs.createReadStream(filePath);
        streams.push(stream);
        form.append(config.batchField, stream, { filename: path.basename(filePath), contentType: "image/png" });
      }
      const response = await axios.post(config.batchUrl, form, {
        headers: form.getHeaders(), maxBodyLength: Infinity, maxContentLength: Infinity,
        timeout: config.timeout, validateStatus: status => status >= 200 && status < 300,
      });
      return response.data;
    } catch (error) {
      lastError = error;
      const status = error.response?.status;
      const retryable = !status || status === 408 || status === 425 || status === 429 || status >= 500;
      if (!retryable || attempt === config.retries) break;
      const wait = Math.min(10000, 700 * (2 ** (attempt - 1)));
      log("RETRY", `Batch ${filePaths.length} PNG(s): ${status ? `HTTP ${status}` : error.code || error.message}; ${attempt}/${config.retries}; wait ${wait}ms`);
      await sleep(wait);
    } finally { streams.forEach(stream => stream.destroy()); }
  }
  const detail = lastError?.response?.data ? JSON.stringify(lastError.response.data).slice(0, 1200) : lastError?.message;
  throw new Error(`Custom batch upload failed: ${detail || "Unknown error"}`);
}

async function postSingle(filePath, config) {
  let lastError;
  for (let attempt = 1; attempt <= config.retries; attempt++) {
    const form = new FormData();
    const stream = fs.createReadStream(filePath);
    form.append(config.singleField, stream, { filename: path.basename(filePath), contentType: "image/png" });
    try {
      const response = await axios.post(config.singleUrl, form, {
        headers: form.getHeaders(), maxBodyLength: Infinity, maxContentLength: Infinity,
        timeout: config.timeout, validateStatus: status => status >= 200 && status < 300,
      });
      return response.data;
    } catch (error) {
      lastError = error;
      const status = error.response?.status;
      const retryable = !status || status === 408 || status === 425 || status === 429 || status >= 500;
      if (!retryable || attempt === config.retries) break;
      const wait = Math.min(10000, 700 * (2 ** (attempt - 1)));
      log("RETRY", `${path.basename(filePath)}: ${status ? `HTTP ${status}` : error.code || error.message}; ${attempt}/${config.retries}; wait ${wait}ms`);
      await sleep(wait);
    } finally { stream.destroy(); }
  }
  const detail = lastError?.response?.data ? JSON.stringify(lastError.response.data).slice(0, 1200) : lastError?.message;
  throw new Error(`Custom upload failed for ${path.basename(filePath)}: ${detail || "Unknown error"}`);
}

export async function runCustomServerUpload(jobDir, pngNames, onProgress = () => {}) {
  const config = getConfig();
  const resultDir = path.join(jobDir, "custom-server");
  await fsp.mkdir(resultDir, { recursive: true });
  const checkpointPath = path.join(resultDir, "upload-progress.json");
  const resultPath = path.join(resultDir, "upload.json");
  let checkpoint = [];
  try { checkpoint = JSON.parse(await fsp.readFile(checkpointPath, "utf8")); if (!Array.isArray(checkpoint)) checkpoint = []; } catch {}
  const byName = new Map(checkpoint.filter(row => row?.name && row?.url).map(row => [row.name, row]));
  const pending = pngNames.filter(name => !byName.has(name));
  for (const name of pngNames) {
    if (!fs.existsSync(path.join(jobDir, name))) throw new Error(`PNG carrier not found: ${name}`);
  }

  log("START", `Uploading ${pending.length}/${pngNames.length} PNG carrier(s); mode=${config.useBatch ? "batch" : "single"}`);
  if (config.useBatch) {
    for (let offset = 0; offset < pending.length; offset += config.batchSize) {
      const names = pending.slice(offset, offset + config.batchSize);
      const payload = await postBatch(names.map(name => path.join(jobDir, name)), config);
      const mapped = mapResponseFiles(payload, names, config);
      for (const row of mapped) byName.set(row.name, row);
      await fsp.writeFile(checkpointPath, JSON.stringify(pngNames.filter(name => byName.has(name)).map(name => byName.get(name)), null, 2));
      onProgress(byName.size, pngNames.length);
      log("BATCH", `Uploaded ${byName.size}/${pngNames.length}`);
      if (offset + config.batchSize < pending.length && config.interval) await sleep(config.interval);
    }
  } else {
    for (const name of pending) {
      const payload = await postSingle(path.join(jobDir, name), config);
      const [row] = mapResponseFiles(payload, [name], config);
      byName.set(name, row);
      await fsp.writeFile(checkpointPath, JSON.stringify(pngNames.filter(item => byName.has(item)).map(item => byName.get(item)), null, 2));
      onProgress(byName.size, pngNames.length);
      if (config.interval) await sleep(config.interval);
    }
  }

  const ordered = pngNames.map(name => byName.get(name));
  if (ordered.some(row => !row?.url)) throw new Error(`Custom API upload incomplete: ${ordered.filter(Boolean).length}/${pngNames.length}`);
  await fsp.writeFile(resultPath, JSON.stringify(ordered, null, 2));
  await fsp.unlink(checkpointPath).catch(() => {});
  log("DONE", `Custom server upload complete: ${ordered.length}/${pngNames.length}`);
  return ordered;
}


export { createCustomServerPlaylist } from "./custom-server-playlist.service.js";
