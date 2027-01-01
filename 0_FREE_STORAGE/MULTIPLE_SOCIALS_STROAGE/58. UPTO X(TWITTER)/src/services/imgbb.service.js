import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import axios from "axios";
import FormData from "form-data";

const log = (step, message) => console.log(`[${new Date().toLocaleString("en-GB", { hour12: false })}] [IMGBB:${step}] ${message}`);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function getConfig() {
  return {
    apiKey: process.env.IMGBB_API_KEY,
    expiration: Number(process.env.IMGBB_EXPIRATION || 0),
    retries: Math.max(1, Number(process.env.IMGBB_RETRIES || 4)),
    timeout: Math.max(30000, Number(process.env.IMGBB_UPLOAD_TIMEOUT_MS || 180000)),
    interval: Math.max(0, Number(process.env.IMGBB_UPLOAD_INTERVAL_MS || 500)),
  };
}

function assertConfig(config) {
  if (!config.apiKey) throw new Error("Set IMGBB_API_KEY in the root .env file.");
}

async function uploadOne(filePath, config) {
  const fileName = path.basename(filePath);
  let lastError;
  for (let attempt = 1; attempt <= config.retries; attempt++) {
    const form = new FormData();
    const stream = fs.createReadStream(filePath);
    form.append("image", stream, { filename: fileName, contentType: "image/png" });
    form.append("name", path.parse(fileName).name);
    if (config.expiration > 0) form.append("expiration", String(config.expiration));

    try {
      const response = await axios.post("https://api.imgbb.com/1/upload", form, {
        params: { key: config.apiKey },
        headers: form.getHeaders(),
        maxBodyLength: Infinity,
        maxContentLength: Infinity,
        timeout: config.timeout,
      });
      const data = response.data?.data;
      if (response.data?.success !== true || !data?.url) {
        throw new Error(`ImgBB returned an unexpected response: ${JSON.stringify(response.data).slice(0, 1000)}`);
      }
      return {
        name: fileName,
        url: data.url,
        display_url: data.display_url || data.url,
        thumb_url: data.thumb?.url || null,
        delete_url: data.delete_url || null,
        uploaded_at: new Date().toISOString(),
      };
    } catch (error) {
      lastError = error;
      const status = error.response?.status;
      const retryable = !status || status === 408 || status === 425 || status === 429 || status >= 500;
      if (!retryable || attempt === config.retries) break;
      const wait = Math.min(15000, 1000 * (2 ** (attempt - 1)));
      log("RETRY", `${fileName}: ${status ? `HTTP ${status}` : error.code || error.message}; attempt ${attempt}/${config.retries}; waiting ${wait}ms`);
      await sleep(wait);
    } finally {
      stream.destroy();
    }
  }
  const responseBody = lastError?.response?.data;
  const detail = responseBody ? JSON.stringify(responseBody).slice(0, 1200) : lastError?.message;
  throw new Error(`ImgBB upload failed for ${fileName}: ${detail || "Unknown error"}`);
}

/**
 * Uploads generated PNG carriers to ImgBB.
 * Uses a per-job checkpoint so interrupted runs skip already-uploaded images.
 * Returns one ImgBB URL record per PNG in original order.
 */
export async function runImgBBUpload(jobDir, pngNames, onProgress = () => {}) {
  const config = getConfig();
  assertConfig(config);
  const resultDir = path.join(jobDir, "imgbb");
  await fsp.mkdir(resultDir, { recursive: true });
  const checkpointPath = path.join(resultDir, "upload-progress.json");
  const resultPath = path.join(resultDir, "upload.json");

  let checkpoint = [];
  try {
    checkpoint = JSON.parse(await fsp.readFile(checkpointPath, "utf8"));
    if (!Array.isArray(checkpoint)) checkpoint = [];
  } catch {}

  const byName = new Map(checkpoint.filter(item => item?.name && item?.url).map(item => [item.name, item]));
  const results = [];

  log("START", `Uploading ${pngNames.length} PNG carrier(s)`);
  for (let index = 0; index < pngNames.length; index++) {
    const name = pngNames[index];
    const existing = byName.get(name);
    if (existing) {
      results.push(existing);
      log("UPLOAD", `[${index + 1}/${pngNames.length}] ${name} already uploaded; skipping`);
      onProgress(index + 1, pngNames.length);
      continue;
    }

    const filePath = path.join(jobDir, name);
    if (!fs.existsSync(filePath)) throw new Error(`PNG carrier not found: ${filePath}`);
    log("UPLOAD", `[${index + 1}/${pngNames.length}] ${name}`);
    const uploaded = await uploadOne(filePath, config);
    byName.set(name, uploaded);
    results.push(uploaded);
    await fsp.writeFile(checkpointPath, JSON.stringify(pngNames.filter(item => byName.has(item)).map(item => byName.get(item)), null, 2));
    onProgress(index + 1, pngNames.length);
    if (index < pngNames.length - 1 && config.interval) await sleep(config.interval);
  }

  const ordered = pngNames.map(name => byName.get(name));
  await fsp.writeFile(resultPath, JSON.stringify(ordered, null, 2));
  await fsp.unlink(checkpointPath).catch(() => {});
  log("DONE", `ImgBB upload complete: ${ordered.length}/${pngNames.length}`);
  return ordered;
}


/**
 * Build and persist a carrier-backed M3U8 using ImgBB's original direct image URLs.
 * The Service Worker intercepts those URLs, fetches the PNG in memory, decodes
 * the HLP1 carrier and returns MPEG-TS to the HLS player.
 */
export async function createImgBBPlaylist(jobDir, uploads) {
  const sourcePath = path.join(jobDir, "master.m3u8");
  const source = await fsp.readFile(sourcePath, "utf8");
  const sourceLines = source.split(/\r?\n/);
  const durations = sourceLines.filter(line => line.startsWith("#EXTINF:"));
  const ordered = [...uploads].sort((a, b) =>
    Number(a.name.match(/seg_(\d+)/)?.[1] ?? -1) - Number(b.name.match(/seg_(\d+)/)?.[1] ?? -1)
  );
  if (!ordered.length || ordered.length !== durations.length || ordered.some(item => !item.url)) {
    throw new Error(`ImgBB URL count ${ordered.length}/${durations.length}; refusing incomplete playlist`);
  }
  const targetDuration = Math.ceil(Math.max(...durations.map(line => Number(line.slice(8).split(",")[0]) || 0)));
  const qualityLine = sourceLines.find(line => line.startsWith("# QUALITY:")) || "# QUALITY: source resolution";
  const keyLine = sourceLines.find(line => line.startsWith("#EXT-X-APP-KEY:"));
  const lines = ["#EXTM3U", ...(keyLine ? [keyLine] : []), qualityLine,
    "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:VOD",
    `#EXT-X-TARGETDURATION:${targetDuration}`, "#EXT-X-MEDIA-SEQUENCE:0"];
  ordered.forEach((item, index) => { lines.push(durations[index]); lines.push(item.url); });
  lines.push("#EXT-X-ENDLIST");
  const playlist = lines.join("\n") + "\n";
  const targetDir = path.join(jobDir, "imgbb");
  await fsp.mkdir(targetDir, { recursive: true });
  await fsp.writeFile(path.join(targetDir, "imgbb-source.m3u8"), playlist);
  log("PLAYLIST", `Created imgbb-source.m3u8 with ${ordered.length} direct ImgBB image URLs`);
  return playlist;
}
