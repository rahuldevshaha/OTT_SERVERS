import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process";
import "../public/js/codec.js";
import embedPayload from "../src/services/media/embed.service.js";

const ffmpeg = process.env.FFMPEG_PATH || "ffmpeg";
const ffprobe = process.env.FFPROBE_PATH || "ffprobe";
const root = path.resolve("tmp", "compression-simulation");
await fsp.mkdir(root, { recursive: true });
const samplePath = path.join(root, "sample.ts");
const key = crypto.randomBytes(32);
const sampleBytes = Math.max(128, Number(process.env.SIM_PAYLOAD_BYTES || 1024));
const sample = crypto.randomBytes(sampleBytes);
await fsp.writeFile(samplePath, sample);
const png = embedPayload(samplePath, { key, mode: 1, index: 0 });
const sourcePath = path.join(root, "carrier.png");
await fsp.writeFile(sourcePath, png);

function run(bin, args) {
  const r = spawnSync(bin, args, { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(`${bin} failed: ${r.stderr || r.stdout}`);
  return r.stdout;
}
function dimensions(file) {
  const out = run(ffprobe, ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=s=x:p=0", file]).trim();
  const [w, h] = out.split("x").map(Number);
  return { width: w, height: h };
}
function decodeCarrier(file, normalize = false) {
  const source = dimensions(file);
  const candidates = [{ width: source.width, height: source.height }];
  if (normalize || source.width !== 2048) {
    const estimated = Math.max(2, Math.round((source.height * 2048 / source.width) / 2) * 2);
    for (let delta = 0; delta <= 20; delta += 2) {
      for (const sign of delta === 0 ? [1] : [-1, 1]) {
        const h = estimated + delta * sign;
        if (h >= 2 && !candidates.some(c => c.width === 2048 && c.height === h)) candidates.push({ width: 2048, height: h });
      }
    }
  }
  let last;
  for (const { width, height } of candidates) {
    try {
      const vf = width === source.width && height === source.height ? [] : ["-vf", `scale=${width}:${height}:flags=lanczos`];
      const raw = spawnSync(ffmpeg, ["-v", "error", "-i", file, ...vf, "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"], { maxBuffer: 256 * 1024 * 1024 });
      if (raw.error) throw raw.error;
      if (raw.status !== 0) throw new Error(raw.stderr?.toString() || "ffmpeg decode failed");
      const expected = width * height * 4;
      if (raw.stdout.length < expected) throw new Error(`decoded pixel buffer too short: ${raw.stdout.length} < ${expected}`);
      return globalThis.HLPCodec.decodeCropProtected(new Uint8Array(raw.stdout.buffer, raw.stdout.byteOffset, expected), width, height, 4);
    } catch (e) { last = e; }
  }
  throw last || new Error("No viable image grid found");
}

const cases = [
  ["PNG re-encode", ["-y", "-i", sourcePath, "-frames:v", "1", path.join(root, "png.png")], "png.png", false],
  ["JPEG q:v 2", ["-y", "-i", sourcePath, "-q:v", "2", "-frames:v", "1", path.join(root, "jpeg-q2.jpg")], "jpeg-q2.jpg", false],
  ["JPEG q:v 5", ["-y", "-i", sourcePath, "-q:v", "5", "-frames:v", "1", path.join(root, "jpeg-q5.jpg")], "jpeg-q5.jpg", false],
  ["JPEG q:v 10 (stress)", ["-y", "-i", sourcePath, "-q:v", "10", "-frames:v", "1", path.join(root, "jpeg-q10.jpg")], "jpeg-q10.jpg", false],
  ["WebP q90", ["-y", "-i", sourcePath, "-quality", "90", "-frames:v", "1", path.join(root, "webp-q90.webp")], "webp-q90.webp", false],
  ["WebP q80", ["-y", "-i", sourcePath, "-quality", "80", "-frames:v", "1", path.join(root, "webp-q80.webp")], "webp-q80.webp", false],
  ["WebP q50 (stress)", ["-y", "-i", sourcePath, "-quality", "50", "-frames:v", "1", path.join(root, "webp-q50.webp")], "webp-q50.webp", false],
  ["AVIF CRF 35", ["-y", "-i", sourcePath, "-c:v", "libaom-av1", "-still-picture", "1", "-crf", "35", "-b:v", "0", "-frames:v", "1", "-f", "avif", path.join(root, "avif-crf35.avif")], "avif-crf35.avif", false],
  ["AVIF CRF 50 (stress)", ["-y", "-i", sourcePath, "-c:v", "libaom-av1", "-still-picture", "1", "-crf", "50", "-b:v", "0", "-frames:v", "1", "-f", "avif", path.join(root, "avif-crf50.avif")], "avif-crf50.avif", false],
  ["Resize to 50% (area)", ["-y", "-i", sourcePath, "-vf", "scale=1024:-2:flags=area", "-frames:v", "1", path.join(root, "resize-50.png")], "resize-50.png", true],
];

console.log("Local carrier compression simulation (not a platform guarantee)");
console.log("Source payload bytes:", sample.length);
let failures = 0;
for (const [label, args, filename, normalize] of cases) {
  try {
    run(ffmpeg, args);
    const recovered = decodeCarrier(path.join(root, filename), normalize);
    console.log(`PASS  ${label.padEnd(24)} decoded ${recovered.length} encrypted-envelope bytes`);
  } catch (e) {
    console.log(`FAIL  ${label.padEnd(24)} ${e.message.split("\\n")[0]}`);
  }
}
console.log("Artifacts:", root);
