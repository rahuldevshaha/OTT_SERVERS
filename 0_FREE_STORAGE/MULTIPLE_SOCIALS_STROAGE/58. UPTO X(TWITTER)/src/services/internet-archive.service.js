import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import axios from "axios";

const log = (step, message) => console.log(`[${new Date().toLocaleString("en-GB", { hour12: false })}] [IA:${step}] ${message}`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function getConfig() {
  const accessKey = String(process.env.IA_ACCESS_KEY || process.env.INTERNET_ARCHIVE_ACCESS_KEY || "").trim();
  const secretKey = String(process.env.IA_SECRET_KEY || process.env.INTERNET_ARCHIVE_SECRET_KEY || "").trim();
  const endpoint = String(process.env.IA_S3_ENDPOINT || "https://s3.us.archive.org").trim().replace(/\/$/, "");
  const frontEndpoint = String(process.env.IA_FRONTEND_URL || "https://archive.org").trim().replace(/\/$/, "");
  const prefix = String(process.env.IA_IDENTIFIER_PREFIX || "png-hls").trim().toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "png-hls";
  return {
    accessKey, secretKey, endpoint, frontEndpoint, prefix,
    mediaType: String(process.env.IA_MEDIATYPE || "movies").trim().toLowerCase(),
    titlePrefix: String(process.env.IA_TITLE_PREFIX || "PNG HLS Carrier Video").trim(),
    creator: String(process.env.IA_CREATOR || "").trim(),
    description: String(process.env.IA_DESCRIPTION || "Video carrier segments uploaded for HLS playback.").trim(),
    subject: String(process.env.IA_SUBJECT || "HLS; PNG carrier; video").trim(),
    retries: Math.max(1, Math.min(10, Number(process.env.IA_RETRIES || 4))),
    timeout: Math.max(30000, Number(process.env.IA_UPLOAD_TIMEOUT_MS || 300000)),
    concurrency: Math.max(1, Math.min(4, Number(process.env.IA_UPLOAD_CONCURRENCY || 2))),
    queueDerive: String(process.env.IA_QUEUE_DERIVE || "false").trim().toLowerCase() === "true",
  };
}

function getIdentifier(jobId, config) {
  const raw = `${config.prefix}-${jobId}`;
  const identifier = raw.replace(/[^a-z0-9_-]/g, "-").replace(/-+/g, "-").replace(/^[-_]+|[-_]+$/g, "");
  if (identifier.length < 5 || identifier.length > 80) throw new Error(`Invalid Internet Archive item identifier length: ${identifier.length}`);
  return identifier;
}

function publicFileUrl(config, identifier, fileName) {
  return `${config.frontEndpoint}/download/${encodeURIComponent(identifier)}/${encodeURIComponent(fileName)}`;
}

async function uploadOne(filePath, fileName, identifier, config, isFirstForItem) {
  let lastError;
  for (let attempt = 1; attempt <= config.retries; attempt++) {
    const stat = await fsp.stat(filePath);
    const stream = fs.createReadStream(filePath);
    const headers = {
      Authorization: `LOW ${config.accessKey}:${config.secretKey}`,
      "Content-Type": "image/png",
      "Content-Length": String(stat.size),
      "x-archive-auto-make-bucket": "1",
      "x-archive-queue-derive": config.queueDerive ? "1" : "0",
      "x-archive-size-hint": String(stat.size),
      "x-archive-keep-old-version": "1",
    };
    if (isFirstForItem) {
      headers["x-archive-meta-mediatype"] = config.mediaType;
      headers["x-archive-meta-title"] = `${config.titlePrefix} ${identifier}`;
      headers["x-archive-meta-description"] = config.description;
      if (config.creator) headers["x-archive-meta-creator"] = config.creator;
      if (config.subject) headers["x-archive-meta-subject"] = config.subject;
    }
    const target = `${config.endpoint}/${encodeURIComponent(identifier)}/${encodeURIComponent(fileName)}`;
    try {
      const response = await axios.put(target, stream, {
        headers, timeout: config.timeout, maxBodyLength: Infinity, maxContentLength: Infinity,
        validateStatus: status => status >= 200 && status < 300,
      });
      return { name: fileName, url: publicFileUrl(config, identifier, fileName), identifier, size: stat.size, status: response.status, uploadedAt: new Date().toISOString() };
    } catch (error) {
      lastError = error;
      const status = error.response?.status;
      const retryable = !status || status === 408 || status === 425 || status === 429 || status >= 500;
      if (!retryable || attempt === config.retries) break;
      const wait = Math.min(30000, 1000 * (2 ** (attempt - 1)));
      log("RETRY", `${fileName}: ${status ? `HTTP ${status}` : error.code || error.message}; ${attempt}/${config.retries}; wait ${wait}ms`);
      await sleep(wait);
    } finally { stream.destroy(); }
  }
  const detail = lastError?.response?.data ? String(lastError.response.data).slice(0, 1200) : lastError?.message;
  throw new Error(`Internet Archive upload failed for ${fileName}: ${detail || "Unknown error"}`);
}

async function runPool(items, concurrency, worker) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      await worker(items[index], index);
    }
  });
  const settled = await Promise.allSettled(workers);
  const failed = settled.find(result => result.status === "rejected");
  if (failed) throw failed.reason;
}

export async function runInternetArchiveUpload(jobDir, pngNames, onProgress = () => {}) {
  const config = getConfig();
  if (!config.accessKey || !config.secretKey) throw new Error("Internet Archive credentials missing. Set IA_ACCESS_KEY and IA_SECRET_KEY in .env");
  if (!/^[a-z0-9_-]+$/.test(config.mediaType)) throw new Error(`Invalid IA_MEDIATYPE: ${config.mediaType}`);
  const identifier = getIdentifier(path.basename(jobDir), config);
  const resultDir = path.join(jobDir, "internet-archive");
  await fsp.mkdir(resultDir, { recursive: true });
  const checkpointPath = path.join(resultDir, "upload-progress.json");
  const resultPath = path.join(resultDir, "upload.json");
  let checkpoint = [];
  try { checkpoint = JSON.parse(await fsp.readFile(checkpointPath, "utf8")); if (!Array.isArray(checkpoint)) checkpoint = []; } catch {}
  const byName = new Map(checkpoint.filter(row => row?.name && row?.url && row?.identifier === identifier).map(row => [row.name, row]));

  // Serialize checkpoint writes: upload workers can finish close together.
  // Every queued write captures the full completed-upload snapshot.
  let checkpointWrite = Promise.resolve();
  const persistCheckpoint = () => {
    const snapshot = [...byName.values()];
    checkpointWrite = checkpointWrite.then(() =>
      fsp.writeFile(checkpointPath, JSON.stringify(snapshot, null, 2), "utf8")
    );
    return checkpointWrite;
  };

  for (const name of pngNames) if (!fs.existsSync(path.join(jobDir, name))) throw new Error(`PNG carrier not found: ${name}`);
  const pending = pngNames.filter(name => !byName.has(name));
  log("START", `Uploading ${pending.length}/${pngNames.length} PNG carrier(s); item=${identifier}; concurrency=${config.concurrency}`);

  // Create the item with the first pending file before parallelizing the rest.
  if (pending.length) {
    const first = pending.shift();
    const row = await uploadOne(path.join(jobDir, first), first, identifier, config, true);
    byName.set(first, row);
    await persistCheckpoint();
    onProgress(byName.size, pngNames.length);
    log("FILE", `Uploaded ${first} (${byName.size}/${pngNames.length})`);
  }

  await runPool(pending, config.concurrency, async (name) => {
    const row = await uploadOne(path.join(jobDir, name), name, identifier, config, false);
    byName.set(name, row);
    await persistCheckpoint();
    onProgress(byName.size, pngNames.length);
    log("FILE", `Uploaded ${name} (${byName.size}/${pngNames.length})`);
  });

  await checkpointWrite;
  const ordered = pngNames.map(name => byName.get(name));
  if (ordered.some(row => !row?.url)) throw new Error(`Internet Archive upload incomplete: ${ordered.filter(Boolean).length}/${pngNames.length}`);
  const manifest = { identifier, itemUrl: `${config.frontEndpoint}/details/${identifier}`, uploads: ordered };
  await fsp.writeFile(resultPath, JSON.stringify(manifest, null, 2));
  await fsp.unlink(checkpointPath).catch(() => {});
  log("DONE", `Uploaded ${ordered.length}/${pngNames.length}; item=${manifest.itemUrl}`);
  return manifest;
}

export { createInternetArchivePlaylist } from "./internet-archive-playlist.service.js";
