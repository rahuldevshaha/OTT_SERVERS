import { installX } from "../services/x/routes.js";
import { safeMessage as xMessage } from "../services/x/auth.js";
import { installDirect, libraryDirectStatus, sendDirect } from "../services/facebook-direct.service.js";
import { uploadFacebook, registerFacebook, facebookPlayable } from "../services/facebook/facebook.service.js";
import express from "express";
import multer from "multer";
import { v4 as uuidv4 } from "uuid";
import { spawn } from "child_process";
import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import mime from "mime";
import crypto from "crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import axios from "axios";
import { saveLocally } from "../services/media/embed.service.js";
import { runTikTokRoundtrip } from "../services/tiktok/tiktok-roundtrip.service.js";
import { runImgBBUpload, createImgBBPlaylist } from "../services/imgbb.service.js";
import { runCustomServerUpload, createCustomServerPlaylist } from "../services/custom-server.service.js";
import { runInternetArchiveUpload, createInternetArchivePlaylist } from "../services/internet-archive.service.js";

import { runBackblazeUpload, createBackblazePlaylist, downloadBackblazeCarrier, validBackblazeCarrier } from "../services/backblaze.service.js";

import { runTelegramUpload, createTelegramPlaylist, downloadTelegramCarrier, validTelegramCarrier } from "../services/telegram.service.js";
import { runR2Upload, createR2Playlist, downloadR2Carrier, validR2Carrier } from "../services/r2.service.js";

export function createMainController(app, {xDependencies={}}={}) {
const log = (step, message, extra = "") => {
  const stamp = new Date().toLocaleString("en-GB", { hour12: false });
  console.log(`[${stamp}] [${step}] ${message}${extra ? ` | ${extra}` : ""}`);
};
const PORT = process.env.PORT || 3002;
const envEnabled = (value) => String(value ?? "").trim().toLowerCase() === "true";

const ROOT = process.env.PROJECT_ROOT || process.cwd();
const PUBLIC_DIR = path.join(ROOT, "public");
const OUT_DIR = path.join(ROOT, "outputs");
const TMP_DIR = path.join(ROOT, "tmp");
const jobProgress = new Map();
function setProgress(jobId, stage, percent, detail = "") {
  if (!jobId) return;
  jobProgress.set(jobId, { jobId, stage, percent: Math.max(0, Math.min(100, Math.round(percent))), detail, updatedAt: Date.now() });
}
// window
// const FF_PATH = path.join(process.cwd(), "bin", "ffmpeg.exe");
// docker
//const FF_PATH = "/usr/bin/ffmpeg";

// local form system
//const FF_PATH = "ffmpeg.exe";
const FF_PATH = process.env.FFMPEG_PATH ||
  (fs.existsSync(path.join(ROOT, "bin", "ffmpeg.exe")) ? path.join(ROOT, "bin", "ffmpeg.exe") : "ffmpeg");


for (const p of [OUT_DIR, TMP_DIR]) {
  if (!fs.existsSync(p)) fs.mkdirSync(p, { recursive: true });
}

app.use(express.static(PUBLIC_DIR));
app.get('/favicon.ico', (_req,res)=>res.status(204).end());

const upload = multer({
  dest: TMP_DIR,
  limits: { fileSize: 1024 * 1024 * 1024 * 4 }, // 4GB
});

function spawnFFmpeg(args, opts = {}) {
  log("FFMPEG", "Starting conversion", `${FF_PATH} ${args.join(" ")}`);

  return new Promise((resolve, reject) => {
    const ps = spawn(FF_PATH, args, {
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"], // stdout: progress, stderr: logs
      ...opts,
    });

    let stderr = "";
    let lastActivityTs = Date.now();
    let timedOut = false;

    // A real inactivity watchdog: FFmpeg's normal progress is written to stderr,
    // not stdout. The old implementation watched stdout only and killed valid
    // long-running 4K encodes after exactly five minutes.
    const IDLE_TIMEOUT_MS = Number(process.env.FFMPEG_IDLE_TIMEOUT_MS || 10 * 60 * 1000);
    const MAX_RUNTIME_MS = Number(process.env.FFMPEG_MAX_RUNTIME_MS || 6 * 60 * 60 * 1000);
    const startedAt = Date.now();

    ps.stdout.on("data", (buf) => {
      lastActivityTs = Date.now();
      const s = buf.toString();
      if (s.includes("progress=")) lastActivityTs = Date.now();
    });

    ps.stderr.on("data", (d) => {
      const s = d.toString();
      lastActivityTs = Date.now();
      process.stdout.write(s);
      stderr += s;
    });

    const timer = setInterval(() => {
      const now = Date.now();
      if (now - startedAt > MAX_RUNTIME_MS || now - lastActivityTs > IDLE_TIMEOUT_MS) {
        timedOut = true;
        ps.kill("SIGKILL");
      }
    }, 10000);

    ps.on("error", (err) => {
      clearInterval(timer);
      if (err.code === "ENOENT") err = new Error(`FFmpeg not found (${FF_PATH}). Install FFmpeg (PATH) or put ffmpeg.exe in bin/.`);
      reject(err);
    });

    ps.on("close", (code) => {
      clearInterval(timer);
      if (code === 0) resolve(null);
      else if (timedOut) reject(new Error(`FFmpeg stopped by safety watchdog (idle limit ${Math.round(IDLE_TIMEOUT_MS / 60000)} min; max runtime ${Math.round(MAX_RUNTIME_MS / 60000)} min).\n${stderr}`));
      else reject(new Error(`ffmpeg exited ${code}\n${stderr}`));
    });
  });
}

// AES key for a job (only the Service Worker on this origin needs it).
app.get("/key/:jobId", async (req, res) => {
  const { jobId } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(jobId)) return res.status(400).end("Invalid id");
  try {
    // New jobs carry the decoder key inside their M3U8; legacy jobs fall back to key.bin.
    const playlistPath = path.join(OUT_DIR, jobId, "master.m3u8");
    let keyBytes = null;
    if (fs.existsSync(playlistPath)) {
      const playlist = await fsp.readFile(playlistPath, "utf8");
      const match = playlist.match(/^#EXT-X-APP-KEY:([A-Za-z0-9+/=]+)$/m);
      if (match) keyBytes = Buffer.from(match[1], "base64");
    }
    if (!keyBytes) keyBytes = await fsp.readFile(path.join(OUT_DIR, jobId, "key.bin"));
    if (keyBytes.length !== 32) throw new Error("Invalid embedded AES key");
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Cache-Control", "no-store");
    res.end(keyBytes);
  } catch {
    res.status(404).end("Not found");
  }
});

app.get("/hls/:jobId/:file", async (req, res) => {
  try {
    const { jobId, file } = req.params;
    if (!/^[a-f0-9-]{36}$/i.test(jobId) || !/^(master\.m3u8|[a-f0-9-]{36}-seg_\d{5}\.png)$/i.test(file)) {
      return res.status(400).end("Invalid path");
    }
    const p = path.join(OUT_DIR, jobId, file);
    if (!fs.existsSync(p)) return res.status(404).end("Not found");

    const mimeType = mime.getType(p) || "application/octet-stream";
    res.setHeader("Content-Type", mimeType);
    if (p.endsWith(".png")) {
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    } else {
      res.setHeader("Cache-Control", "no-cache");
    }
    fs.createReadStream(p).pipe(res);
  } catch (e) {
    res.status(500).end("Serve error");
  }
});

// Read the per-job chunk manifest (sequence, size and source SHA-256).
app.get("/manifest/:jobId", async (req, res) => {
  const { jobId } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(jobId)) return res.status(400).end("Invalid id");
  try {
    const manifest = await fsp.readFile(path.join(OUT_DIR, jobId, "manifest.json"));
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.end(manifest);
  } catch {
    res.status(404).end("Manifest not found");
  }
});

// Build a TikTok-backed HLS playlist from signed image_url values resolved
// from TikTok Material List. Same-origin segment routes let the Service Worker
// decode PNG carriers into MPEG-TS before the HLS player consumes them.
// TikTok source playlist contains the exact image_url values returned by Material List.
// The playable playlist points at the downloaded TikTok PNGs; the Service Worker
// decodes/decrypts those PNGs into TS for HLS. This avoids browser CDN-CORS limits.
app.get("/tiktok-playlist/:jobId/master.m3u8", async (req, res) => {
  const { jobId } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(jobId)) return res.status(400).end("Invalid id");
  try {
    const jobDir = path.join(OUT_DIR, jobId);
    const rows = JSON.parse(await fsp.readFile(path.join(jobDir, "tiktok-roundtrip", "upload.json"), "utf8"));
    const source = await fsp.readFile(path.join(jobDir, "master.m3u8"), "utf8");
    const durations = source.split(/\r?\n/).filter(x => x.startsWith("#EXTINF:"));
    const byName = new Map(rows.filter(x => x.image_url && x.downloaded_file).map(x => [x.name, x]));
    const files = [...byName.keys()].sort((a,b) => Number(a.match(/seg_(\d+)/)?.[1]) - Number(b.match(/seg_(\d+)/)?.[1]));
    if (!files.length) throw new Error("No TikTok playlist downloads found");
    if (files.length !== durations.length) throw new Error(`TikTok download count ${files.length}/${durations.length}; refusing to create an incomplete playable playlist`);
    const targetDuration = Math.ceil(Math.max(...durations.map(x => Number(x.slice(8).split(",")[0]) || 0)));
    const qualityLine = source.split(/\r?\n/).find(x => x.startsWith("# QUALITY:")) || "# QUALITY: source resolution";
    const lines = ["#EXTM3U", qualityLine, "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:VOD", `#EXT-X-TARGETDURATION:${targetDuration}`, "#EXT-X-MEDIA-SEQUENCE:0"];
    files.forEach((file, i) => {
      lines.push(durations[i] || "#EXTINF:10.000,");
      lines.push(`/tiktok-hls/${jobId}/${file.replace(/\.png$/i, ".ts")}`);
    });
    lines.push("#EXT-X-ENDLIST");
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-TikTok-Source-Playlist", `/tiktok-source/${jobId}.m3u8`);
    res.send(lines.join("\n") + "\n");
  } catch (e) {
    res.status(409).type("text/plain").send(`TikTok playlist unavailable: ${e.message}`);
  }
});

// Expose the exact TikTok CDN URL playlist for inspection/reproducibility.
app.get("/tiktok-source/:jobId.m3u8", async (req, res) => {
  const { jobId } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(jobId)) return res.status(400).end("Invalid id");
  try {
    const p = path.join(OUT_DIR, jobId, "tiktok-roundtrip", "tiktok-source.m3u8");
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    res.send(await fsp.readFile(p, "utf8"));
  } catch { res.status(404).end("TikTok source playlist not found"); }
});

// Resolve an exact TikTok CDN URL from this job's upload.json. Used by the Service Worker
// only as a CORS fallback; the M3U8 itself retains the original TikTok image_url.
app.get("/api/tiktok/lookup", async (req, res) => {
  const jobId = String(req.query.jobId || "");
  const imageUrl = String(req.query.url || "");
  if (!/^[a-f0-9-]{36}$/i.test(jobId) || !imageUrl) return res.status(400).json({ error: "Invalid lookup" });
  try {
    const uploadPath = path.join(OUT_DIR, jobId, "tiktok-roundtrip", "upload.json");
    const uploads = JSON.parse(await fsp.readFile(uploadPath, "utf8"));
    const item = uploads.find(x => x.image_url === imageUrl && x.name);
    if (!item) return res.status(404).json({ error: "URL is not registered for this job" });
    return res.json({ jobId, fileName: item.name, imageUrl: item.image_url });
  } catch {
    return res.status(404).json({ error: "TikTok mapping not found" });
  }
});

// On-demand in-memory CDN proxy. It streams the requested registered TikTok image
// to the Service Worker without writing the PNG to disk.
app.get("/api/tiktok/image", async (req, res) => {
  const jobId = String(req.query.jobId || "");
  const imageUrl = String(req.query.url || "");
  if (!/^[a-f0-9-]{36}$/i.test(jobId) || !imageUrl) return res.status(400).end("Invalid image request");
  try {
    const uploadPath = path.join(OUT_DIR, jobId, "tiktok-roundtrip", "upload.json");
    const uploads = JSON.parse(await fsp.readFile(uploadPath, "utf8"));
    const item = uploads.find(x => x.image_url === imageUrl);
    if (!item) return res.status(404).end("Image URL is not registered for this job");
    const parsed = new URL(item.image_url);
    if (!/(tiktokcdn|ibyteimg|byteimg)\./i.test(parsed.hostname)) return res.status(400).end("Unsupported CDN host");
    const upstream = await axios.get(item.image_url, { responseType: "stream", timeout: 90000, maxRedirects: 3, validateStatus: status => status >= 200 && status < 300 });
    res.setHeader("Content-Type", upstream.headers["content-type"] || "image/png");
    res.setHeader("Cache-Control", "private, max-age=300");
    upstream.data.on("error", () => { if (!res.headersSent) res.status(502); res.end(); });
    upstream.data.pipe(res);
  } catch (error) {
    if (!res.headersSent) res.status(502).end(`TikTok CDN fetch failed: ${error.message}`);
  }
});

// Legacy local carrier route remains for compatibility, but the new TikTok
// playback flow does not create or depend on downloaded CDN image files.
app.get("/tiktok-carrier/:jobId/:file", async (req, res) => {
  const { jobId, file } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(jobId) || !/^[a-f0-9-]{36}-seg_\d{5}\.png$/i.test(file)) return res.status(400).end("Invalid carrier path");
  try {
    const p = path.join(OUT_DIR, jobId, "tiktok-roundtrip", file);
    const bytes = await fsp.readFile(p);
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Source", "downloaded-from-tiktok-source-m3u8");
    res.end(bytes);
  } catch { res.status(404).end("TikTok playlist image download not found"); }
});

// Read codec names from `ffmpeg -i` output (no ffprobe needed)
function probeCodecs(file) {
  return new Promise((resolve) => {
    const ps = spawn(FF_PATH, ["-hide_banner", "-i", file], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let out = "";
    ps.stderr.on("data", (d) => (out += d.toString()));
    ps.on("error", () => resolve({}));
    ps.on("close", () => {
      const v = /Stream #\S+.*?: Video: (\w+)/.exec(out);
      const a = /Stream #\S+.*?: Audio: (\w+)/.exec(out);
      resolve({ video: v && v[1], audio: a && a[1] });
    });
  });
}

// Resolve only ImgBB URLs registered for this job; used by the Service Worker.
app.get("/api/imgbb/lookup", async (req, res) => {
  const jobId = String(req.query.jobId || "");
  const imageUrl = String(req.query.url || "");
  if (!/^[a-f0-9-]{36}$/i.test(jobId) || !imageUrl) return res.status(400).json({ error: "Invalid lookup" });
  try {
    const rows = JSON.parse(await fsp.readFile(path.join(OUT_DIR, jobId, "imgbb", "upload.json"), "utf8"));
    const item = rows.find(row => row.url === imageUrl);
    if (!item) return res.status(404).json({ error: "URL is not registered for this job" });
    return res.json({ jobId, fileName: item.name, imageUrl: item.url });
  } catch { return res.status(404).json({ error: "ImgBB mapping not found" }); }
});

// Same-origin in-memory proxy for ImgBB images if CDN CORS blocks direct fetch.
app.get("/api/imgbb/image", async (req, res) => {
  const jobId = String(req.query.jobId || "");
  const imageUrl = String(req.query.url || "");
  if (!/^[a-f0-9-]{36}$/i.test(jobId) || !imageUrl) return res.status(400).end("Invalid image request");
  try {
    const rows = JSON.parse(await fsp.readFile(path.join(OUT_DIR, jobId, "imgbb", "upload.json"), "utf8"));
    const item = rows.find(row => row.url === imageUrl);
    if (!item) return res.status(404).end("Image URL is not registered for this job");
    const parsed = new URL(item.url);
    if (parsed.hostname !== "i.ibb.co") return res.status(400).end("Unsupported ImgBB host");
    const upstream = await axios.get(item.url, { responseType: "stream", timeout: 90000, maxRedirects: 3, validateStatus: status => status >= 200 && status < 300 });
    res.setHeader("Content-Type", upstream.headers["content-type"] || "image/png");
    res.setHeader("Cache-Control", "private, max-age=300");
    upstream.data.on("error", () => { if (!res.headersSent) res.status(502); res.end(); });
    upstream.data.pipe(res);
  } catch (error) { if (!res.headersSent) res.status(502).end(`ImgBB fetch failed: ${error.message}`); }
});


// Return the ImgBB carrier upload results for a completed job.
app.get("/api/imgbb/:jobId", async (req, res) => {
  const { jobId } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(jobId)) return res.status(400).json({ error: "Invalid id" });
  try {
    const resultPath = path.join(OUT_DIR, jobId, "imgbb", "upload.json");
    const uploads = JSON.parse(await fsp.readFile(resultPath, "utf8"));
    res.setHeader("Cache-Control", "no-store");
    return res.json({ jobId, uploads });
  } catch {
    return res.status(404).json({ error: "ImgBB upload results not found" });
  }
});

// Build an ImgBB-backed HLS playlist using the exact direct PNG URLs from ImgBB.
app.get("/imgbb-source/:jobId.m3u8", async (req, res) => {
  const { jobId } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(jobId)) return res.status(400).end("Invalid id");
  try {
    const playlistPath = path.join(OUT_DIR, jobId, "imgbb", "imgbb-source.m3u8");
    const playlist = await fsp.readFile(playlistPath, "utf8");
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    res.send(playlist);
  } catch (error) {
    res.status(404).type("text/plain").send(`ImgBB playlist not found: ${error.message}`);
  }
});

// Custom API URL lookup: only URLs registered for this job can be decoded.
app.get("/api/custom-server/lookup", async (req, res) => {
  const jobId = String(req.query.jobId || "");
  const imageUrl = String(req.query.url || "");
  if (!/^[a-f0-9-]{36}$/i.test(jobId) || !imageUrl) return res.status(400).json({ error: "Invalid lookup" });
  try {
    const rows = JSON.parse(await fsp.readFile(path.join(OUT_DIR, jobId, "custom-server", "upload.json"), "utf8"));
    const item = rows.find(row => row.url === imageUrl);
    if (!item) return res.status(404).json({ error: "URL is not registered for this job" });
    return res.json({ jobId, fileName: item.name, imageUrl: item.url });
  } catch { return res.status(404).json({ error: "Custom server mapping not found" }); }
});

// Same-origin in-memory proxy fallback; URL must exactly match this job's upload manifest.
app.get("/api/custom-server/image", async (req, res) => {
  const jobId = String(req.query.jobId || "");
  const imageUrl = String(req.query.url || "");
  if (!/^[a-f0-9-]{36}$/i.test(jobId) || !imageUrl) return res.status(400).end("Invalid image request");
  try {
    const rows = JSON.parse(await fsp.readFile(path.join(OUT_DIR, jobId, "custom-server", "upload.json"), "utf8"));
    const item = rows.find(row => row.url === imageUrl);
    if (!item) return res.status(404).end("Image URL is not registered for this job");
    const parsed = new URL(item.url);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) return res.status(400).end("Unsupported custom image URL");
    const upstream = await axios.get(item.url, { responseType: "stream", timeout: 90000, maxRedirects: 3, validateStatus: status => status >= 200 && status < 300 });
    res.setHeader("Content-Type", upstream.headers["content-type"] || "image/png");
    res.setHeader("Cache-Control", "private, max-age=300");
    upstream.data.on("error", () => { if (!res.headersSent) res.status(502); res.end(); });
    upstream.data.pipe(res);
  } catch (error) { if (!res.headersSent) res.status(502).end(`Custom image fetch failed: ${error.message}`); }
});

app.get("/api/custom-server/:jobId", async (req, res) => {
  const { jobId } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(jobId)) return res.status(400).json({ error: "Invalid id" });
  try {
    const uploads = JSON.parse(await fsp.readFile(path.join(OUT_DIR, jobId, "custom-server", "upload.json"), "utf8"));
    res.setHeader("Cache-Control", "no-store");
    return res.json({ jobId, uploads });
  } catch { return res.status(404).json({ error: "Custom server upload results not found" }); }
});

app.get("/custom-source/:jobId.m3u8", async (req, res) => {
  const { jobId } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(jobId)) return res.status(400).end("Invalid id");
  try {
    const playlist = await fsp.readFile(path.join(OUT_DIR, jobId, "custom-server", "custom-source.m3u8"), "utf8");
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    res.send(playlist);
  } catch (error) { res.status(404).type("text/plain").send(`Custom server playlist not found: ${error.message}`); }
});

// Internet Archive upload mappings and same-origin proxy fallback.
app.get("/api/internet-archive/lookup", async (req, res) => {
  const jobId = String(req.query.jobId || "");
  const imageUrl = String(req.query.url || "");
  if (!/^[a-f0-9-]{36}$/i.test(jobId) || !imageUrl) return res.status(400).json({ error: "Invalid lookup" });
  try {
    const manifest = JSON.parse(await fsp.readFile(path.join(OUT_DIR, jobId, "internet-archive", "upload.json"), "utf8"));
    const rows = Array.isArray(manifest) ? manifest : manifest.uploads;
    const item = rows.find(row => row.url === imageUrl);
    if (!item) return res.status(404).json({ error: "URL is not registered for this job" });
    return res.json({ jobId, fileName: item.name, imageUrl: item.url });
  } catch { return res.status(404).json({ error: "Internet Archive mapping not found" }); }
});

app.get("/api/internet-archive/image", async (req, res) => {
  const jobId = String(req.query.jobId || "");
  const imageUrl = String(req.query.url || "");
  if (!/^[a-f0-9-]{36}$/i.test(jobId) || !imageUrl) return res.status(400).end("Invalid image request");
  try {
    const manifest = JSON.parse(await fsp.readFile(path.join(OUT_DIR, jobId, "internet-archive", "upload.json"), "utf8"));
    const rows = Array.isArray(manifest) ? manifest : manifest.uploads;
    const item = rows.find(row => row.url === imageUrl);
    if (!item) return res.status(404).end("Image URL is not registered for this job");
    const parsed = new URL(item.url);
    if (parsed.hostname !== "archive.org" || parsed.protocol !== "https:") return res.status(400).end("Unsupported Internet Archive host");
    const upstream = await axios.get(item.url, { responseType: "stream", timeout: 120000, maxRedirects: 5, validateStatus: status => status >= 200 && status < 300 });
    res.setHeader("Content-Type", upstream.headers["content-type"] || "image/png");
    res.setHeader("Cache-Control", "private, max-age=300");
    upstream.data.on("error", () => { if (!res.headersSent) res.status(502); res.end(); });
    upstream.data.pipe(res);
  } catch (error) { if (!res.headersSent) res.status(502).end(`Internet Archive fetch failed: ${error.message}`); }
});

app.get("/api/internet-archive/:jobId", async (req, res) => {
  const { jobId } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(jobId)) return res.status(400).json({ error: "Invalid id" });
  try {
    const manifest = JSON.parse(await fsp.readFile(path.join(OUT_DIR, jobId, "internet-archive", "upload.json"), "utf8"));
    res.setHeader("Cache-Control", "no-store");
    return res.json({ jobId, ...manifest });
  } catch { return res.status(404).json({ error: "Internet Archive upload results not found" }); }
});

app.get("/internet-archive-source/:jobId.m3u8", async (req, res) => {
  const { jobId } = req.params;
  if (!/^[a-f0-9-]{36}$/i.test(jobId)) return res.status(400).end("Invalid id");
  try {
    const playlist = await fsp.readFile(path.join(OUT_DIR, jobId, "internet-archive", "internet-archive-source.m3u8"), "utf8");
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    res.send(playlist);
  } catch (error) { res.status(404).type("text/plain").send(`Internet Archive playlist not found: ${error.message}`); }
});

// Private Backblaze carrier playback: no browser CORS or public bucket needed.
app.get("/backblaze-hls/:jobId/:file", async (req, res) => {
  const { jobId, file } = req.params;
  if (!validBackblazeCarrier(jobId, file)) return res.status(400).end("Invalid carrier path");
  try {
    const upstream = await downloadBackblazeCarrier(path.join(OUT_DIR, jobId), file);
    if (!upstream) return res.status(404).end("Backblaze carrier not found");
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "private, no-store");
    const stream = Readable.fromWeb(upstream.body);
    await pipeline(stream, res);
  } catch (error) {
    if (!res.headersSent && !res.destroyed) res.status(error.status === 404 ? 404 : 502).end("Backblaze carrier fetch failed");
    else if (!res.destroyed) res.destroy();
    log("B2 ERROR", error.message);
  }
});
app.get("/backblaze-source/:jobId.m3u8", async (req, res) => {
  const { jobId } = req.params;
  if (!validBackblazeCarrier(jobId, `${jobId}-seg_00000.png`)) return res.status(400).end("Invalid id");
  try {
    const playlist = await fsp.readFile(path.join(OUT_DIR, jobId, "backblaze", "backblaze-source.m3u8"), "utf8");
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    res.send(playlist);
  } catch { res.status(404).end("Backblaze playlist not found"); }
});
app.get("/api/backblaze/:jobId", async (req, res) => {
  const { jobId } = req.params;
  if (!validBackblazeCarrier(jobId, `${jobId}-seg_00000.png`)) return res.status(400).json({ error: "Invalid id" });
  try {
    const result = JSON.parse(await fsp.readFile(path.join(OUT_DIR, jobId, "backblaze", "upload.json"), "utf8"));
    res.setHeader("Cache-Control", "no-store");
    res.json({ jobId, ...result });
  } catch { res.status(404).json({ error: "Backblaze upload results not found" }); }
});

// Private Telegram channel playback: same-origin proxy, no browser CORS needed.
app.get("/telegram-hls/:jobId/:file", async (req, res) => {
  const { jobId, file } = req.params;
  if (!validTelegramCarrier(jobId, file)) return res.status(400).end("Invalid carrier path");
  try {
    const upstream = await downloadTelegramCarrier(path.join(OUT_DIR, jobId), file);
    if (!upstream) return res.status(404).end("Telegram carrier not found");
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "private, no-store");
    const stream = Readable.fromWeb(upstream.body);
    await pipeline(stream, res);
  } catch (error) {
    if (!res.headersSent && !res.destroyed) res.status(error.status === 404 ? 404 : 502).end("Telegram carrier fetch failed");
    else if (!res.destroyed) res.destroy();
    log("TG ERROR", error.message);
  }
});
app.get("/telegram-source/:jobId.m3u8", async (req, res) => {
  const { jobId } = req.params;
  if (!validTelegramCarrier(jobId, `${jobId}-seg_00000.png`)) return res.status(400).end("Invalid id");
  try {
    const playlist = await fsp.readFile(path.join(OUT_DIR, jobId, "telegram", "telegram-source.m3u8"), "utf8");
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    res.send(playlist);
  } catch { res.status(404).end("Telegram playlist not found"); }
});
app.get("/api/telegram/:jobId", async (req, res) => {
  const { jobId } = req.params;
  if (!validTelegramCarrier(jobId, `${jobId}-seg_00000.png`)) return res.status(400).json({ error: "Invalid id" });
  try {
    const result = JSON.parse(await fsp.readFile(path.join(OUT_DIR, jobId, "telegram", "upload.json"), "utf8"));
    res.setHeader("Cache-Control", "no-store");
    res.json({ jobId, uploads: result.uploads.map(({ name, size, messageId }) => ({ name, size, messageId })) });
  } catch { res.status(404).json({ error: "Telegram upload results not found" }); }
});

registerFacebook(app, OUT_DIR);
// Private R2 bucket playback: same-origin proxy, no browser CORS needed.
app.get("/r2-hls/:jobId/:file", async (req, res) => {
  const { jobId, file } = req.params;
  if (!validR2Carrier(jobId, file)) return res.status(400).end("Invalid carrier path");
  try {
    const upstream = await downloadR2Carrier(path.join(OUT_DIR, jobId), file);
    if (!upstream) return res.status(404).end("Cloudflare R2 carrier not found");
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "private, no-store");
    const stream = Readable.fromWeb(upstream.body);
    await pipeline(stream, res);
  } catch (error) {
    if (!res.headersSent && !res.destroyed) res.status(error.status === 404 ? 404 : 502).end("Cloudflare R2 carrier fetch failed");
    else if (!res.destroyed) res.destroy();
    log("R2 ERROR", error.message);
  }
});
app.get("/r2-source/:jobId.m3u8", async (req, res) => {
  const { jobId } = req.params;
  if (!validR2Carrier(jobId, `${jobId}-seg_00000.png`)) return res.status(400).end("Invalid id");
  try {
    const playlist = await fsp.readFile(path.join(OUT_DIR, jobId, "r2", "r2-source.m3u8"), "utf8");
    res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
    res.setHeader("Cache-Control", "no-store");
    res.send(playlist);
  } catch { res.status(404).end("Cloudflare R2 playlist not found"); }
});
app.get("/api/r2/:jobId", async (req, res) => {
  const { jobId } = req.params;
  if (!validR2Carrier(jobId, `${jobId}-seg_00000.png`)) return res.status(400).json({ error: "Invalid id" });
  try {
    const result = JSON.parse(await fsp.readFile(path.join(OUT_DIR, jobId, "r2", "upload.json"), "utf8"));
    res.setHeader("Cache-Control", "no-store");
    res.json({ jobId, uploads: result.uploads.map(({ name, size, etag }) => ({ name, size, etag })) });
  } catch { res.status(404).json({ error: "Cloudflare R2 upload results not found" }); }
});

const x = installX(app, { root: ROOT, outputs: OUT_DIR, tmp: TMP_DIR, setProgress, ...xDependencies });

// Uploaded video library for the dashboard. Reads job metadata from each output folder.
app.get("/api/videos", async (_req, res) => {
  try {
    const dirs = await fsp.readdir(OUT_DIR, { withFileTypes: true });
    const videos = [];
    for (const entry of dirs) {
      if (!entry.isDirectory() || !/^[a-f0-9-]{36}$/i.test(entry.name)) continue;
      const jobId = entry.name;
      const jobDir = path.join(OUT_DIR, jobId);
      let meta = {};
      try { meta = JSON.parse(await fsp.readFile(path.join(jobDir, "job.json"), "utf8")); } catch {}
      const hasLocal = fs.existsSync(path.join(jobDir, "master.m3u8"));
      const hasTikTok = fs.existsSync(path.join(jobDir, "tiktok-roundtrip", "tiktok-source.m3u8"));
      const hasImgBB = fs.existsSync(path.join(jobDir, "imgbb", "imgbb-source.m3u8"));
      const hasCustomServer = fs.existsSync(path.join(jobDir, "custom-server", "custom-source.m3u8"));
      const hasInternetArchive = fs.existsSync(path.join(jobDir, "internet-archive", "internet-archive-source.m3u8"));
      const hasBackblaze = fs.existsSync(path.join(jobDir, "backblaze", "backblaze-source.m3u8"));
      const hasTelegram = fs.existsSync(path.join(jobDir, "telegram", "telegram-source.m3u8"));
      const hasR2 = fs.existsSync(path.join(jobDir, "r2", "r2-source.m3u8"));
      const stat = await fsp.stat(jobDir);
      videos.push({
        id: jobId,
        name: meta.name || `Video ${jobId.slice(0, 8)}`,
        size: meta.size || null,
        uploadedAt: meta.uploadedAt || stat.birthtime.toISOString(),
        status: meta.status || (hasLocal ? "completed" : "processing"),
        tiktokError: meta.tiktokError || null,
        quality: meta.quality || "source",
        resolution: meta.resolution || "source",
        bitrate: meta.bitrate || "auto-CRF",
        directOnly: Boolean(meta.directOnly),
        ...await libraryDirectStatus(jobDir),
        ...await x.library(jobDir),
        xError: meta.xError || null,
        localReady: hasLocal,
        tiktokReady: hasTikTok,
        imgbbReady: hasImgBB,
        customServerReady: hasCustomServer,
        telegramReady: hasTelegram,
        telegramPlaylist: hasTelegram ? `/telegram-source/${jobId}.m3u8` : null,
        telegramResults: hasTelegram ? `/api/telegram/${jobId}` : null,
        facebookReady: facebookPlayable() && fs.existsSync(path.join(jobDir, "facebook", "facebook-source.m3u8")),
        facebookPlaylist: `/facebook-source/${jobId}.m3u8`,
        r2Ready: hasR2,
        r2Playlist: hasR2 ? `/r2-source/${jobId}.m3u8` : null,
        r2Results: hasR2 ? `/api/r2/${jobId}` : null,
        backblazeReady: hasBackblaze,
        backblazePlaylist: hasBackblaze ? `/backblaze-source/${jobId}.m3u8` : null,
        backblazeResults: hasBackblaze ? `/api/backblaze/${jobId}` : null,
        internetArchiveReady: hasInternetArchive,
        internetArchivePlaylist: hasInternetArchive ? `/internet-archive-source/${jobId}.m3u8` : null,
        internetArchiveResults: hasInternetArchive ? `/api/internet-archive/${jobId}` : null,
        customServerPlaylist: hasCustomServer ? `/custom-source/${jobId}.m3u8` : null,
        customServerResults: hasCustomServer ? `/api/custom-server/${jobId}` : null,
        imgbbResults: hasImgBB ? `/api/imgbb/${jobId}` : null,
        imgbbPlaylist: hasImgBB ? `/imgbb-source/${jobId}.m3u8` : null,
        playerUrl: `/pages/player.html?key=${jobId}`,
        localPlaylist: hasLocal ? `/hls/${jobId}/master.m3u8` : null,
        tiktokPlaylist: hasTikTok ? `/tiktok-source/${jobId}.m3u8` : null
      });
    }
    videos.sort((a, b) => new Date(b.uploadedAt) - new Date(a.uploadedAt));
    res.setHeader("Cache-Control", "no-store");
    res.json({ videos });
  } catch (err) {
    res.status(500).json({ error: "Could not load video library", detail: err.message });
  }
});

// Live processing status polled by the upload page.
app.get("/api/progress/:jobId", (req, res) => {
  const state = jobProgress.get(req.params.jobId);
  // The browser can finish sending bytes before multer registers the job.
  if (!state && req.query.pending==='1' && /^[a-f0-9-]{36}$/i.test(req.params.jobId)) {
    return res.set('Cache-Control','no-store').status(202).json({pending:true});
  }
  if (!state) return res.status(404).json({ error: "Progress not found" });
  res.setHeader("Cache-Control", "no-store");
  res.json(state);
});

// Upload & convert
const facebookOrStandard = installDirect(app, OUT_DIR, TMP_DIR, setProgress, upload.single("video"));
app.post("/upload", (req,res,next) => {
  if (["x","x-both"].includes(req.query.workflow)) return x.middleware(req,res,next);
  return facebookOrStandard(req,res,next);
}, async (req, res) => {
  const inputFile = req.file;
  const seg = Math.max(2, Math.min(10, Number(req.body.seg || 4)));
  const quality = String(req.body.quality || "source").toLowerCase();
  const presets = new Set(["ultrafast", "superfast", "veryfast", "faster", "fast", "medium", "slow", "slower", "veryslow"]);
  const preset = presets.has(String(req.body.preset || process.env.FFMPEG_PRESET || "medium")) ? String(req.body.preset || process.env.FFMPEG_PRESET || "medium") : "medium";
  const crf = Math.max(0, Math.min(51, Number(req.body.crf ?? process.env.FFMPEG_CRF ?? 18)));
  const bitrateChoice = String(req.body.bitrateChoice || "auto").trim();
  const bitrateRaw = String(req.body.bitrateManual || (bitrateChoice === "manual" || bitrateChoice === "auto" ? (req.body.bitrate || "") : bitrateChoice)).trim();
  const qualityMap = {
    "144p": [256, 144, "250k"], "240p": [426, 240, "400k"],
    "360p": [640, 360, "800k"], "480p": [854, 480, "1400k"],
    "720p": [1280, 720, "2800k"], "1080p": [1920, 1080, "5000k"],
    "1440p": [2560, 1440, "9000k"], "2160p": [3840, 2160, "18000k"],
    "4320p": [7680, 4320, "45000k"]
  };
  const selectedQuality = quality === "source" ? null : qualityMap[quality];
  if (quality !== "source" && !selectedQuality) return res.status(400).send("Unsupported video quality option");
  if (bitrateRaw && !/^\d+(?:\.\d+)?\s*(?:k|m)?(?:bps)?$/i.test(bitrateRaw)) return res.status(400).send("Invalid bitrate. Use examples: 2500k, 5M, 8000000.");
  if (bitrateRaw) {
    const normalized = bitrateRaw.replace(/\s+/g, "").toLowerCase().replace(/bps$/, "");
    const bps = /m$/.test(normalized) ? Number(normalized.slice(0, -1)) * 1000000 : /k$/.test(normalized) ? Number(normalized.slice(0, -1)) * 1000 : Number(normalized);
    if (!Number.isFinite(bps) || bps < 10000 || bps > 200000000) return res.status(400).send("Bitrate must be between 10 kbps and 200 Mbps");
  }

  if (!inputFile) return res.status(400).send("No file uploaded");

  const jobId = req.xJobId || (/^[a-f0-9-]{36}$/i.test(String(req.body.jobId || "")) ? String(req.body.jobId) : uuidv4());
  const jobDir = path.join(OUT_DIR, jobId);
  if (req.xMP4) {
    try { await fsp.mkdir(jobDir); }
    catch (err) {
      return res.status(err.code==="EEXIST"?409:500).type("text").send("Cannot create X job. Check the job ID and disk.");
    }
  } else await fsp.mkdir(jobDir, { recursive: true });
  setProgress(jobId, "Video uploaded", 8, "Source file received");
  log("UPLOAD", "Video received", `name=${inputFile.originalname} size=${(inputFile.size / 1024 / 1024).toFixed(2)} MB job=${jobId}`);
  log("CONFIG", "Processing options", `mode=${req.body.mode === "robust" ? "ROBUST" : "LOSSLESS"} segment=${seg}s quality=${quality} bitrate=${bitrateRaw || "CRF " + crf} preset=${preset}`);
  const jobMetaPath = path.join(jobDir, "job.json");
  await fsp.writeFile(jobMetaPath, JSON.stringify({ name: inputFile.originalname, size: inputFile.size, uploadedAt: new Date().toISOString(), status: "processing" }, null, 2));

  const outM3u8 = path.join(jobDir, "master.m3u8");
  const segmentPattern = path.join(jobDir, "seg_%05d.ts");

  // Lossless: stream copy (no re-encode) when the source is already H.264 (+ AAC/MP3/none).
  // Otherwise fall back to a very high quality re-encode (browsers can't play most other codecs in HLS).
  log("PROBE", "Detecting source codecs...");
  const { video, audio } = await probeCodecs(inputFile.path);
  const canCopy = !selectedQuality && !bitrateRaw && video === "h264" && (!audio || audio === "aac" || audio === "mp3");
  const qualityLabel = selectedQuality ? `${quality} (${selectedQuality[0]}x${selectedQuality[1]})` : "Source resolution";
  log("PROBE", `Detected video=${video || "unknown"}, audio=${audio || "none"}`, canCopy ? "Using stream copy" : `Re-encoding: ${qualityLabel}`);

  const bitrateLabel = canCopy ? "Original/source bitrate (stream copy)" : (bitrateRaw || `CRF ${crf} (automatic)`);
  const scaleArgs = selectedQuality ? ["-vf", `scale=${selectedQuality[0]}:${selectedQuality[1]}:force_original_aspect_ratio=decrease,pad=${selectedQuality[0]}:${selectedQuality[1]}:(ow-iw)/2:(oh-ih)/2`] : [];
  const bitrateArgs = bitrateRaw ? (() => {
    const normalized = bitrateRaw.replace(/\s+/g, "").toLowerCase().replace(/bps$/, "");
    const bps = /m$/.test(normalized) ? Number(normalized.slice(0, -1)) * 1000000 : /k$/.test(normalized) ? Number(normalized.slice(0, -1)) * 1000 : Number(normalized);
    if (!Number.isFinite(bps) || bps < 10000 || bps > 200000000) throw new Error("Bitrate must be between 10 kbps and 200 Mbps");
    const k = Math.round(bps / 1000);
    return ["-b:v", `${k}k`, "-maxrate", `${Math.round(k * 1.25)}k`, "-bufsize", `${k * 2}k`];
  })() : ["-crf", String(crf)];
  const codecArgs = canCopy
    ? ["-map", "0:v:0", "-map", "0:a:0?", "-c", "copy"]
    : ["-map", "0:v:0", "-map", "0:a:0?", ...scaleArgs,
       "-c:v", "libx264", "-preset", preset, "-profile:v", "high", "-pix_fmt", "yuv420p",
       ...bitrateArgs, "-g", String(seg * 6), "-sc_threshold", "0",
       "-c:a", "aac", "-b:a", "320k"];

  const args = [
    "-y",
    "-i",
    inputFile.path,
    ...codecArgs,
    "-hls_time",
    String(seg),
    "-hls_playlist_type",
    "vod",
    "-hls_segment_filename",
    segmentPattern,
    "-hls_flags",
    "independent_segments",
    outM3u8,
  ];

  try {
    setProgress(jobId, "Video chunking", 12, "Creating HLS segments with FFmpeg");
    log("HLS", "Creating HLS playlist and TS segments...");
    await spawnFFmpeg(args);
    setProgress(jobId, "Video chunking", 35, "HLS segments created");
    // Keep selected output quality visible in every generated media playlist.
    const qualityMeta = `# QUALITY: ${qualityLabel}; video bitrate: ${bitrateLabel}; encoding: ${canCopy ? "stream-copy" : "libx264"}; preset: ${canCopy ? "not-applicable" : preset}`;
    const generatedPlaylist = await fsp.readFile(outM3u8, "utf8");
    await fsp.writeFile(outM3u8, generatedPlaylist.replace(/^#EXTM3U\s*/, match => `${match}${qualityMeta}\n`));
    const tsFiles = (await fsp.readdir(jobDir)).filter(f => /^seg_\d{5}\.ts$/i.test(f));
    log("HLS", "HLS segmentation complete", `${tsFiles.length} TS segments created`);
    const key = crypto.randomBytes(32);
    // Store the key in the playlist so new jobs do not need a separate key.bin.
    const currentPlaylist = await fsp.readFile(outM3u8, "utf8");
    const embeddedKeyTag = `#EXT-X-APP-KEY:${key.toString("base64")}`;
    await fsp.writeFile(outM3u8, currentPlaylist.replace(/^#EXTM3U\s*/, match => `${match}${embeddedKeyTag}\n`));
    log("CRYPTO", "Generated AES-256-GCM key and embedded it in M3U8");
    const mode = req.body.mode === "robust" ? 1 : 0; // 0 = lossless pixels, 1 = robust (JPEG-safe)
    log("ENCODE", `Encrypting and encoding ${tsFiles.length} segments into PNG`, `mode=${mode === 1 ? "ROBUST" : "LOSSLESS"}`);
    setProgress(jobId, "PNG carrier creation", 40, "Encrypting and encoding TS segments into PNG carriers");
    const pngs = await saveLocally(jobDir, { key, mode, onProgress: (done, total) => setProgress(jobId, "PNG carrier creation", 40 + (total ? 25 * done / total : 25), `Created ${done}/${total} PNG carriers`) });
    log("ENCODE", "PNG carrier generation complete", `${pngs.length} PNG files created`);
    log("MANIFEST", "Manifest and HLS playlist updated");

    let tiktokPlaybackReady = false;
    let tiktokError = null;
    let imgbbReady = false;
    let imgbbError = null;
    let customServerReady = false;
    let customServerError = null;
    let telegramReady = false;
    let telegramError = null;
    let directError = null, xError = null;
    let facebookReady = false, facebookError = null;
    let r2Ready = false;
    let r2Error = null;
    let backblazeReady = false;
    let backblazeError = null;
    let internetArchiveReady = false;
    let internetArchiveError = null;
    let internetArchiveItemUrl = null;

    // Upload to every enabled platform concurrently. Each platform is isolated:
    // one provider failing must not cancel or block the other provider.
    const uploadTikTok = envEnabled(process.env.TIKTOK_TEST_ENABLED);
    const uploadImgBB = envEnabled(process.env.IMGBB_UPLOAD_ENABLED);
    // Accept the documented flag and a legacy alias so a stale env key cannot
    // silently disable the Custom Server provider.
    const uploadCustomServer = envEnabled(process.env.CUSTOM_API_UPLOAD_ENABLED)
      || envEnabled(process.env.CUSTOM_SERVER_UPLOAD_ENABLED);
    const uploadInternetArchive = envEnabled(process.env.INTERNET_ARCHIVE_UPLOAD_ENABLED);
    const uploadBackblaze = envEnabled(process.env.BACKBLAZE_ENABLED);
    const uploadTelegram = envEnabled(process.env.TELEGRAM_ENABLED);
    const useFacebook = envEnabled(process.env.FACEBOOK_UPLOAD_ENABLED);
    const uploadR2 = envEnabled(process.env.R2_ENABLED);
    log("UPLOAD CONFIG", "Effective platform flags", `TikTok=${uploadTikTok}; ImgBB=${uploadImgBB}; CustomServer=${uploadCustomServer}; InternetArchive=${uploadInternetArchive}; Backblaze=${uploadBackblaze}; Telegram=${uploadTelegram}; R2=${uploadR2}; Facebook=${useFacebook}`);
    const enabledPlatforms = [req.xMP4 && "X", req.directMP4 && "Facebook Direct", uploadTikTok && "TikTok", uploadImgBB && "ImgBB", uploadCustomServer && "Custom Server", uploadInternetArchive && "Internet Archive", uploadBackblaze && "Backblaze B2", uploadTelegram && "Telegram", uploadR2 && "Cloudflare R2", useFacebook && "Facebook"].filter(Boolean);
    const platformProgress = Object.fromEntries(enabledPlatforms.map(name => [name, 0]));
    const updateCombinedProgress = (detail = "") => {
      if (!enabledPlatforms.length) return;
      const average = enabledPlatforms.reduce((sum, name) => sum + platformProgress[name], 0) / enabledPlatforms.length;
      setProgress(jobId, enabledPlatforms.length > 1 ? "Parallel platform upload" : `${enabledPlatforms[0]} upload`, 68 + 27 * average / 100, detail || `Uploading to ${enabledPlatforms.join(" + ")}`);
    };

    if (enabledPlatforms.length) {
      const names = pngs.map(item => path.basename(item.filePath));
      log("UPLOAD", "Starting enabled platform uploads in parallel", enabledPlatforms.join(" + "));
      setProgress(jobId, enabledPlatforms.length > 1 ? "Parallel platform upload" : `${enabledPlatforms[0]} upload`, 68, `Uploading to ${enabledPlatforms.join(" + ")}`);

      const tasks = [];
      if (req.xMP4) {
        tasks.push(x.send(inputFile, jobDir, (percent,detail) => {
          platformProgress.X = percent;
          updateCombinedProgress(detail);
        }).catch(error => {
          xError = xMessage(error);
          platformProgress.X = 100;
          log("X ERROR", xError);
        }));
      }
      if (req.directMP4) {
        tasks.push(sendDirect(inputFile, jobDir, percent => {
          platformProgress["Facebook Direct"] = percent;
          updateCombinedProgress("Facebook Direct MP4 " + percent + "%");
        }).catch(error => {
          directError = error.message;
          log("FB DIRECT:ERROR", directError);
        }));
      }
      if (uploadTikTok) {
        tasks.push((async () => {
          try {
            log("TIKTOK", "Auto-upload enabled; starting PNG round-trip upload...");
            const results = await runTikTokRoundtrip(jobDir, names, ROOT, (done, total, phase) => {
              const ratio = total ? Math.min(100, 100 * done / total) : 0;
              // Material resolution is the final stage of the TikTok workflow.
              platformProgress.TikTok = phase === "resolve" ? 85 + 0.15 * ratio : 0.85 * ratio;
              updateCombinedProgress(`TikTok ${phase === "resolve" ? "resolved" : "uploaded"} ${done}/${total}; other enabled uploads continue independently`);
            });
            const ok = results.filter(item => !item.error).length;
            const failed = results.length - ok;
            tiktokPlaybackReady = ok === pngs.length && results.every(item => item.image_url);
            platformProgress.TikTok = 100;
            updateCombinedProgress("TikTok upload finished");
            log("TIKTOK", "Round-trip upload workflow finished", `registered=${ok} failed=${failed} localCdnDownloads=0 cdnPlayback=${tiktokPlaybackReady}`);
          } catch (error) {
            tiktokError = error.message;
            log("TIKTOK ERROR", tiktokError);
            log("TIKTOK", "TikTok failed; other platform uploads will continue.");
          }
        })());
      } else {
        log("TIKTOK", "Auto-upload is disabled", "Set TIKTOK_TEST_ENABLED=true in .env to enable");
      }

      if (uploadImgBB) {
        tasks.push((async () => {
          try {
            log("IMGBB", "Auto-upload enabled; starting PNG carrier upload...");
            const results = await runImgBBUpload(jobDir, names, (done, total) => {
              platformProgress.ImgBB = total ? Math.min(100, 100 * done / total) : 0;
              updateCombinedProgress(`ImgBB uploaded ${done}/${total}; other enabled uploads continue independently`);
            });
            imgbbReady = results.length === pngs.length && results.every(item => item?.url);
            if (imgbbReady) await createImgBBPlaylist(jobDir, results);
            platformProgress.ImgBB = 100;
            updateCombinedProgress("ImgBB upload finished");
            log("IMGBB", "Upload workflow finished", `uploaded=${results.length}/${pngs.length} ready=${imgbbReady}`);
          } catch (error) {
            imgbbError = error.message;
            log("IMGBB ERROR", imgbbError);
            log("IMGBB", "ImgBB failed; other platform uploads will continue.");
          }
        })());
      } else {
        log("IMGBB", "Auto-upload is disabled", "Set IMGBB_UPLOAD_ENABLED=true in .env to enable");
      }

      if (uploadCustomServer) {
        tasks.push((async () => {
          try {
            log("CUSTOM", "Custom Server API upload enabled; starting PNG carrier upload...");
            const results = await runCustomServerUpload(jobDir, names, (done, total) => {
              platformProgress["Custom Server"] = total ? Math.min(100, 100 * done / total) : 0;
              updateCombinedProgress(`Custom Server uploaded ${done}/${total}; other enabled uploads continue independently`);
            });
            customServerReady = results.length === pngs.length && results.every(item => item?.url);
            if (customServerReady) await createCustomServerPlaylist(jobDir, results);
            platformProgress["Custom Server"] = 100;
            updateCombinedProgress("Custom Server upload finished");
            log("CUSTOM", "Custom Server upload workflow finished", `uploaded=${results.length}/${pngs.length} ready=${customServerReady}`);
          } catch (error) {
            customServerError = error.message;
            log("CUSTOM ERROR", customServerError);
            log("CUSTOM", "Custom Server failed; other platform uploads will continue.");
          }
        })());
      } else {
        log("CUSTOM", "Custom Server upload is disabled", "Set CUSTOM_API_UPLOAD_ENABLED=true in .env to enable");
      }

      if (uploadInternetArchive) {
        tasks.push((async () => {
          try {
            log("IA", "Internet Archive upload enabled; starting PNG carrier upload...");
            const result = await runInternetArchiveUpload(jobDir, names, (done, total) => {
              platformProgress["Internet Archive"] = total ? Math.min(100, 100 * done / total) : 0;
              updateCombinedProgress(`Internet Archive uploaded ${done}/${total}; other platform uploads continue independently`);
            });
            await createInternetArchivePlaylist(jobDir, result);
            internetArchiveReady = true;
            internetArchiveItemUrl = result.itemUrl;
            platformProgress["Internet Archive"] = 100;
            updateCombinedProgress("Internet Archive upload finished");
            log("IA", "Internet Archive upload workflow finished", `uploaded=${result.uploads.length}/${pngs.length} item=${result.itemUrl}`);
          } catch (error) {
            internetArchiveError = error.message;
            log("IA ERROR", internetArchiveError);
            log("IA", "Internet Archive failed; other platform uploads will continue.");
          }
        })());
      } else {
        log("IA", "Internet Archive upload is disabled", "Set INTERNET_ARCHIVE_UPLOAD_ENABLED=true in .env to enable");
      }

      if (uploadBackblaze) {
        tasks.push((async () => {
          try {
            log("B2", "Backblaze B2 upload enabled; starting PNG carrier upload...");
            const result = await runBackblazeUpload(jobDir, names, (done, total) => {
              platformProgress["Backblaze B2"] = total ? Math.min(100, 100 * done / total) : 0;
              updateCombinedProgress(`Backblaze B2 uploaded ${done}/${total}; other enabled uploads continue independently`);
            });
            await createBackblazePlaylist(jobDir, result);
            backblazeReady = true;
            platformProgress["Backblaze B2"] = 100;
            updateCombinedProgress("Backblaze B2 upload finished");
            log("B2", "Backblaze upload workflow finished", `uploaded=${result.uploads.length}/${pngs.length}`);
          } catch (error) {
            backblazeError = error.message;
            log("B2 ERROR", backblazeError);
            log("B2", "Backblaze failed; other platform uploads will continue.");
          }
        })());
      } else {
        log("B2", "Backblaze upload is disabled", "Set BACKBLAZE_ENABLED=true in .env to enable");
      }
      if (uploadTelegram) {
        tasks.push((async () => {
          try {
            log("TG", "Telegram upload enabled; starting PNG carrier upload...");
            const result = await runTelegramUpload(jobDir, names, (done, total) => {
              platformProgress["Telegram"] = total ? Math.min(100, 100 * done / total) : 0;
              updateCombinedProgress(`Telegram uploaded ${done}/${total}; other enabled uploads continue independently`);
            });
            await createTelegramPlaylist(jobDir, result);
            telegramReady = true;
            platformProgress["Telegram"] = 100;
            updateCombinedProgress("Telegram upload finished");
            log("TG", "Telegram upload workflow finished", `uploaded=${result.uploads.length}/${pngs.length}`);
          } catch (error) {
            telegramError = error.message;
            log("TG ERROR", telegramError);
            log("TG", "Telegram failed; other platform uploads will continue.");
          }
        })());
      } else {
        log("TG", "Telegram upload is disabled", "Set TELEGRAM_ENABLED=true in .env to enable");
      }
      if (uploadR2) {
        tasks.push((async () => {
          try {
            log("R2", "R2 upload enabled; starting PNG carrier upload...");
            const result = await runR2Upload(jobDir, names, (done, total) => {
              platformProgress["Cloudflare R2"] = total ? Math.min(100, 100 * done / total) : 0;
              updateCombinedProgress(`R2 uploaded ${done}/${total}; other enabled uploads continue independently`);
            });
            await createR2Playlist(jobDir, result);
            r2Ready = true;
            platformProgress["Cloudflare R2"] = 100;
            updateCombinedProgress("R2 upload finished");
            log("R2", "R2 upload workflow finished", `uploaded=${result.uploads.length}/${pngs.length}`);
          } catch (error) {
            r2Error = error.message;
            log("R2 ERROR", r2Error);
            log("R2", "R2 failed; other platform uploads will continue.");
          }
        })());
      } else {
        log("R2", "R2 upload is disabled", "Set R2_ENABLED=true in .env to enable");
      }
      if (useFacebook) {
        tasks.push(uploadFacebook({jobId, outputs: OUT_DIR, onProgress: ({done,total,part,percent}) => {
          platformProgress.Facebook = percent;
          updateCombinedProgress(percent === 100 ? "Facebook playlist created" : `Facebook segment ${done}/${total}, part ${part}`);
        }}).then(() => { facebookReady = facebookPlayable(); }).catch(error => {
          facebookError = error.message;
          log("FACEBOOK ERROR", facebookError);
        }));
      }
      await Promise.all(tasks);
      if (tiktokError) setProgress(jobId, "TikTok upload failed", 96, `TikTok failed; local output and other platform uploads preserved: ${tiktokError}`);
      if (imgbbError) setProgress(jobId, "ImgBB upload failed", 96, `ImgBB failed; local output and other platform uploads preserved: ${imgbbError}`);
      if (customServerError) setProgress(jobId, "Custom Server upload failed", 96, `Custom Server failed; local output and other platform uploads preserved: ${customServerError}`);
      if (telegramError) setProgress(jobId, "Telegram upload failed", 96, `Telegram failed; local output and other platform uploads preserved: ${telegramError}`);
      if (r2Error) setProgress(jobId, "Cloudflare R2 upload failed", 96, `Cloudflare R2 failed; local output and other platform uploads preserved: ${r2Error}`);
      if (backblazeError) setProgress(jobId, "Backblaze upload failed", 96, `Backblaze failed; local output and other platform uploads preserved: ${backblazeError}`);
      if (internetArchiveError) setProgress(jobId, "Internet Archive upload failed", 96, `Internet Archive failed; local output and other platform uploads preserved: ${internetArchiveError}`);
    } else {
      log("UPLOAD", "No external upload platforms enabled", `Effective flags: TIKTOK_TEST_ENABLED=${JSON.stringify(process.env.TIKTOK_TEST_ENABLED ?? null)}, IMGBB_UPLOAD_ENABLED=${JSON.stringify(process.env.IMGBB_UPLOAD_ENABLED ?? null)}, CUSTOM_API_UPLOAD_ENABLED=${JSON.stringify(process.env.CUSTOM_API_UPLOAD_ENABLED ?? null)}, INTERNET_ARCHIVE_UPLOAD_ENABLED=${JSON.stringify(process.env.INTERNET_ARCHIVE_UPLOAD_ENABLED ?? null)}, BACKBLAZE_ENABLED=${JSON.stringify(process.env.BACKBLAZE_ENABLED ?? null)}, TELEGRAM_ENABLED=${JSON.stringify(process.env.TELEGRAM_ENABLED ?? null)}, R2_ENABLED=${JSON.stringify(process.env.R2_ENABLED ?? null)}. Check that the intended .env was loaded and restart the server.`);
    }

    setProgress(jobId, "Finalizing", 97, "Saving job metadata and upload results");
    await fsp.writeFile(jobMetaPath, JSON.stringify({ name: inputFile.originalname, size: inputFile.size, uploadedAt: new Date().toISOString(), directInput: req.directInput || undefined, directError, xError, status: (xError || directError || tiktokError || imgbbError || customServerError || internetArchiveError || backblazeError || telegramError || facebookError || r2Error) ? "completed-local" : "completed", telegramReady, telegramError, facebookReady, facebookError, r2Ready, r2Error, backblazeReady, backblazeError, internetArchiveReady, internetArchiveError, internetArchiveItemUrl, tiktokReady: tiktokPlaybackReady, tiktokError, imgbbReady, imgbbError, customServerReady, customServerError, quality, resolution: selectedQuality ? `${selectedQuality[0]}x${selectedQuality[1]}` : "source", bitrate: canCopy ? "source" : (bitrateRaw || `CRF ${crf}`), preset: canCopy ? "not-applicable" : preset, encoding: canCopy ? "stream-copy" : "libx264" }, null, 2));
    fsp.unlink(inputFile.path).catch(() => {});

    const uploadErrors = [xError && `X: ${xError}`, directError && `Facebook Direct: ${directError}`, facebookError && `Facebook: ${facebookError}`, tiktokError && `TikTok: ${tiktokError}`, imgbbError && `ImgBB: ${imgbbError}`, customServerError && `Custom Server: ${customServerError}`, internetArchiveError && `Internet Archive: ${internetArchiveError}`, backblazeError && `Backblaze B2: ${backblazeError}`, telegramError && `Telegram: ${telegramError}`, r2Error && `Cloudflare R2: ${r2Error}`].filter(Boolean);
    setProgress(jobId, uploadErrors.length ? "Completed with upload error" : "Completed", 100, uploadErrors.length ? `Local video completed; ${uploadErrors.join(" | ")}` : "Local video processing completed");
    const playlistUrl = `/pages/player.html?key=${jobId}`;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    log("DONE", "Video processing completed", `job=${jobId} player=${playlistUrl}`);
    res.end(`
        <h3>Completed!</h3>
        <p>Player: <a href="${playlistUrl}" target="_blank">${playlistUrl}</a></p>
        <p>Chunk manifest: <a href="/manifest/${jobId}" target="_blank">/manifest/${jobId}</a></p>
        <p>Output quality: <strong>${qualityLabel}</strong> | Video bitrate: <strong>${bitrateLabel}</strong> | Preset: <strong>${canCopy ? "Not applicable (stream copy)" : preset}</strong></p>
        <p><a href="/hls/${jobId}/master.m3u8" target="_blank">Local M3U8 — ${qualityLabel}</a></p>
        ${tiktokPlaybackReady ? `<p><a href="/tiktok-source/${jobId}.m3u8" target="_blank">TikTok CDN source M3U8 — ${qualityLabel}</a></p><p><a href="/pages/player.html?key=${jobId}&source=tiktok" target="_blank">Open TikTok CDN player</a></p>` : ""}
        ${imgbbReady ? `<p><a href="/imgbb-source/${jobId}.m3u8" target="_blank">ImgBB CDN M3U8 — ${qualityLabel}</a></p><p><a href="/pages/player.html?key=${jobId}&source=imgbb" target="_blank">Open ImgBB CDN player</a></p><p><a href="/api/imgbb/${jobId}" target="_blank">View ImgBB carrier upload URLs (${pngs.length})</a></p>` : ""}
        ${imgbbError ? `<p>ImgBB upload failed: ${imgbbError}</p>` : ""}
        ${customServerReady ? `<p><a href="/custom-source/${jobId}.m3u8" target="_blank">Custom Server CDN M3U8 — ${qualityLabel}</a></p><p><a href="/pages/player.html?key=${jobId}&source=custom" target="_blank">Open Custom Server player</a></p><p><a href="/api/custom-server/${jobId}" target="_blank">View Custom Server upload URLs (${pngs.length})</a></p>` : ""}
        ${customServerError ? `<p>Custom Server upload failed: ${customServerError}</p>` : ""}
        ${internetArchiveReady ? `<p><a href="/internet-archive-source/${jobId}.m3u8" target="_blank">Internet Archive M3U8 — ${qualityLabel}</a></p><p><a href="/pages/player.html?key=${jobId}&source=internet-archive" target="_blank">Open Internet Archive player</a></p><p><a href="${internetArchiveItemUrl}" target="_blank">Open Internet Archive item</a></p><p><a href="/api/internet-archive/${jobId}" target="_blank">View Internet Archive upload URLs</a></p>` : ""}
        ${internetArchiveError ? `<p>Internet Archive upload failed: ${internetArchiveError}</p>` : ""}
        ${backblazeReady ? `<p><a href="/backblaze-source/${jobId}.m3u8" target="_blank">Backblaze B2 M3U8 — ${qualityLabel}</a></p><p><a href="/pages/player.html?key=${jobId}&source=backblaze" target="_blank">Open Backblaze B2 player</a></p><p><a href="/api/backblaze/${jobId}" target="_blank">View Backblaze B2 upload results</a></p>` : ""}
        ${backblazeError ? `<p>Backblaze B2 upload failed. See server log for details.</p>` : ""}
        ${telegramReady ? `<p><a href="/telegram-source/${jobId}.m3u8" target="_blank">Telegram M3U8 — ${qualityLabel}</a></p><p><a href="/pages/player.html?key=${jobId}&source=telegram" target="_blank">Open Telegram player</a></p><p><a href="/api/telegram/${jobId}" target="_blank">View Telegram upload results</a></p>` : ""}
        ${telegramError ? `<p>Telegram upload failed. See server log for details.</p>` : ""}
        ${facebookReady ? `<p><a href="/facebook-source/${jobId}.m3u8" target="_blank">Facebook M3U8 — ${qualityLabel}</a></p><p><a href="/pages/player.html?key=${jobId}&source=facebook" target="_blank">Play Facebook</a></p>` : ""}
        ${req.xMP4 ? (xError ? "<p>X upload failed. The local video is available.</p>" : "<p>X upload accepted. Check processing in the video library.</p>") : ""}
        ${facebookError ? "<p>Facebook upload failed. See server log.</p>" : ""}
        ${r2Ready ? `<p><a href="/r2-source/${jobId}.m3u8" target="_blank">Cloudflare R2 M3U8 — ${qualityLabel}</a></p><p><a href="/pages/player.html?key=${jobId}&source=r2" target="_blank">Open Cloudflare R2 player</a></p><p><a href="/api/r2/${jobId}" target="_blank">View Cloudflare R2 upload results</a></p>` : ""}
        ${r2Error ? `<p>Cloudflare R2 upload failed. See server log for details.</p>` : ""}
        <p>Your video is saved in the Uploaded Videos library below.</p>
    `);
  } catch (err) {
    setProgress(jobId, "Failed", 100, err.message);
    log("ERROR", "Video processing failed", err.stack || err.message);
    if (typeof jobMetaPath !== "undefined") {
      fsp.writeFile(jobMetaPath, JSON.stringify({ name: inputFile?.originalname || "Unknown video", size: inputFile?.size || null, uploadedAt: new Date().toISOString(), status: "failed", error: err.message }, null, 2)).catch(() => {});
    }
    fsp.unlink(inputFile.path).catch(() => {});
    res.status(500).send("FFmpeg error:\n" + err.message);
  }
});



}
