import fs from "fs";
import fsp from "fs/promises";
import path from "path";
import zlib from "zlib";
import crypto from "crypto";
import "../../../public/js/codec.js";
import { basenameNoExt, listFiles } from "../../utils/util.js";

function crc32(bytes) {
  let c = ~0 >>> 0;
  for (let i = 0; i < bytes.length; i++) {
    c ^= bytes[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
function u32be(n) {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0, 0);
  return b;
}
const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function buildChunk(type, data) {
  const len = u32be(data.length);
  const typeBuf = Buffer.from(type, "ascii");
  const crcIn = Buffer.concat([typeBuf, data]);
  const crc = u32be(crc32(crcIn));
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeTransparent1x1Png() {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); // w
  ihdr.writeUInt32BE(1, 4); // h
  ihdr[8] = 8;
  ihdr[9] = 6; // 8-bit RGBA
  const IHDR = buildChunk("IHDR", ihdr);
  const scanline = Buffer.from([0, 0, 0, 0, 0]); // filter=0 + RGBA(0,0,0,0)
  const IDAT = buildChunk("IDAT", zlib.deflateSync(scanline));
  const IEND = buildChunk("IEND", Buffer.alloc(0));
  return Buffer.concat([PNG_SIG, IHDR, IDAT, IEND]);
}

function buildITXtChunk(keyword, textUtf8, compress = true) {
  const kw = Buffer.from(keyword, "latin1");
  const zero = Buffer.from([0]);
  const compFlag = Buffer.from([compress ? 1 : 0]);
  const compMethod = Buffer.from([0]);
  const lang = zero;
  const translated = zero;
  const text = compress
      ? zlib.deflateSync(Buffer.from(textUtf8, "utf8"))
      : Buffer.from(textUtf8, "utf8");
  const data = Buffer.concat([
    kw,
    zero,
    compFlag,
    compMethod,
    lang,
    translated,
    text,
  ]);
  return buildChunk("iTXt", data);
}

function insertBeforeIEND(pngBuf, chunks) {
  if (!pngBuf.slice(0, 8).equals(PNG_SIG)) throw new Error("PNG signature sai");
  let off = 8,
      iend = -1;
  while (off + 12 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(off);
    const type = pngBuf.slice(off + 4, off + 8).toString("ascii");
    const tot = 12 + len;
    if (off + tot > pngBuf.length) throw new Error("PNG hỏng");
    if (type === "IEND") {
      iend = off;
      break;
    }
    off += tot;
  }
  if (iend < 0) throw new Error("Không tìm thấy IEND");
  return Buffer.concat([pngBuf.slice(0, iend), ...chunks, pngBuf.slice(iend)]);
}

export function extractITXtAll(pngBuf, prefix = "payload-") {
  const PNG_SIG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  if (!pngBuf.slice(0, 8).equals(PNG_SIG)) throw new Error("PNG signature sai");

  let off = 8;
  const parts = [];

  while (off + 12 <= pngBuf.length) {
    const len = pngBuf.readUInt32BE(off);
    const type = pngBuf.slice(off + 4, off + 8).toString("ascii");
    const dataStart = off + 8;
    const dataEnd = dataStart + len;
    const crcEnd = dataEnd + 4;
    if (crcEnd > pngBuf.length) throw new Error("PNG hỏng");

    if (type === "iTXt") {
      // Parse iTXt: keyword\0 compFlag(1B) compMethod(1B) lang\0 translated\0 text
      let p = dataStart;
      const end = dataEnd;

      const findZero = (i) => {
        const j = pngBuf.indexOf(0, i);
        if (j < 0 || j >= end) throw new Error("iTXt parse error");
        return j;
      };

      const kwEnd = findZero(p);
      const keyword = pngBuf.slice(p, kwEnd).toString("latin1");
      p = kwEnd + 1;

      const compFlag = pngBuf[p++];
      const compMethod = pngBuf[p++]; // 0=zlib
      const langEnd = findZero(p);
      p = langEnd + 1; // languageTag (skip)
      const transEnd = findZero(p);
      p = transEnd + 1; // translatedKeyword (skip)
      const textData = pngBuf.slice(p, end);

      if (keyword.startsWith(prefix)) {
        // Get index from suffix, eg "payload-0007" -> 7
        const idxStr = keyword.slice(prefix.length);
        const idx = Number.parseInt(idxStr, 10);
        if (!Number.isFinite(idx)) {
          throw new Error(`Parse failed: ${keyword}`);
        }
        const utf8 = compFlag === 1 ? zlib.inflateSync(textData) : textData;
        parts.push({ idx, utf8 });
      }
    }

    off = crcEnd;
  }

  if (parts.length === 0) {
    throw new Error(`Not found iTXt with perfix "${prefix}"`);
  }

  // sort by idx
  parts.sort((a, b) => a.idx - b.idx);
  const b64 = parts.map((p) => p.utf8.toString("utf8")).join("");
  return Buffer.from(b64, "base64");
}

function makeIdenticalPng(seed = "default-seed") {
  const width = 64,
      height = 64,
      cell = 4;
  const cols = width / cell; // 16
  const rows = height / cell; // 16

  // ------------ PRNG from seed ------------
  function hash32(str) {
    let h = 2166136261 >>> 0;
    for (let i = 0; i < str.length; i++) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }
  let state = hash32(String(seed));
  function rnd() {
    // xorshift32
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state >>>= 0;
    state ^= state << 5;
    state >>>= 0;
    return state >>> 0;
  }
  const randByte = () => rnd() & 0xff;

  // ------------ Pick foreground (light) ------------
  const r = 64 + (randByte() & 0x7f);
  const g = 64 + (randByte() & 0x7f);
  const b = 64 + (randByte() & 0x7f);
  const fg = [r, g, b, 255];
  const bg = [0, 0, 0, 0]; // transparent

  // ------------ Generate pattern 16×16  ------------
  // Only left side
  const pattern = Array.from({ length: rows }, () => Array(cols).fill(false));
  const half = Math.ceil(cols / 2); // 8
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < half; x++) {
      const on = (rnd() & 1) === 1;
      pattern[y][x] = on;
      pattern[y][cols - 1 - x] = on; // mirror
    }
  }

  // ------------ Fill raw scanlines RGBA ------------
  const raw = Buffer.alloc((width * 4 + 1) * height);
  let off = 0;
  for (let y = 0; y < height; y++) {
    raw[off++] = 0; // filter=0
    const gy = Math.floor(y / cell);
    for (let x = 0; x < width; x++) {
      const gx = Math.floor(x / cell);
      const useFg = pattern[gy][gx];
      const c = useFg ? fg : bg;
      raw[off++] = c[0]; // R
      raw[off++] = c[1]; // G
      raw[off++] = c[2]; // B
      raw[off++] = c[3]; // A
    }
  }

  // ------------ PNG chunks ------------
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type = RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace
  const IHDR = buildChunk("IHDR", ihdr);

  const IDAT = buildChunk("IDAT", zlib.deflateSync(raw));
  const IEND = buildChunk("IEND", Buffer.alloc(0));

  return Buffer.concat([PNG_SIG, IHDR, IDAT, IEND]);
}

// ---- Pixel-domain packaging (HLP1, see public/js/codec.js) ----
const codec = () => globalThis.HLPCodec;

export function encodeRgbPng(rgb, width, height) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB, no alpha -> nothing can be premultiplied/altered
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter none
    Buffer.from(rgb.buffer, rgb.byteOffset + y * stride, stride).copy(raw, y * (stride + 1) + 1);
  }
  return Buffer.concat([
    PNG_SIG,
    buildChunk("IHDR", ihdr),
    buildChunk("IDAT", zlib.deflateSync(raw, { level: 1 })),
    buildChunk("IEND", Buffer.alloc(0)),
  ]);
}

// AES-256-GCM. Output = nonce(12) | ciphertext | tag(16)  (same layout WebCrypto expects)
function encryptSegment(plain, key, aad) {
  const nonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv("aes-256-gcm", key, nonce);
  c.setAAD(aad);
  const ct = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([nonce, ct, c.getAuthTag()]);
}

/**
 * @param {string} inputPath  .ts segment
 * @param {{key:Buffer, mode:0|1}} opts  mode 0 = lossless pixels, 1 = robust (survives JPEG)
 */
export default function embedPayload(inputPath, { key, mode = 0, index = 0 }) {
  const plain = fs.readFileSync(inputPath);
  // HVC1 envelope binds each payload to its HLS chunk index and SHA-256 digest.
  // AES-256-GCM additionally authenticates the complete encrypted envelope.
  const envelope = Buffer.alloc(40 + plain.length);
  envelope.write("HVC1", 0, "ascii");
  envelope.writeUInt32BE(index >>> 0, 4);
  crypto.createHash("sha256").update(plain).digest().copy(envelope, 8);
  plain.copy(envelope, 40);

  // Header is authenticated (AAD), so mode and encrypted payload length cannot be tampered with.
  const hdr = Buffer.alloc(9);
  Buffer.from(codec().MAGIC).copy(hdr, 0);
  hdr[4] = mode;
  hdr.writeUInt32BE(12 + envelope.length + 16, 5);
  const payload = encryptSegment(envelope, key, hdr);
  const encoded = mode === 1
    ? codec().encodeCropProtected(payload)
    : codec().encode(payload, mode);
  const { width, height, rgb } = encoded;
  return encodeRgbPng(rgb, width, height);
}

export async function convertTs(dir, name = "_", opts) {
  const files = await listFiles(dir, "ts");
  const pngs = [];
  console.log(`[ENCODE] ${files.length} TS segments found. Starting per-segment AES-256-GCM + PNG encoding...`);
  for (let position = 0; position < files.length; position++) {
    const file = files[position];
    console.log(`[ENCODE ${position + 1}/${files.length}] Processing ${file.name} (${(fs.statSync(file.absPath).size / 1024).toFixed(1)} KB)`);
    const sourceBytes = fs.readFileSync(file.absPath);
    const buf = embedPayload(file.absPath, { ...opts, index: file.index });
    const outpath = path.join(dir, name + file.name + ".png");
    fs.writeFileSync(outpath, buf);
    console.log(`[ENCODE ${position + 1}/${files.length}] PNG created: ${path.basename(outpath)} (${(buf.length / 1024).toFixed(1)} KB)`);
    pngs.push({
      filePath: outpath,
      segment: file.name + ".ts",
      index: file.index,
      bytes: sourceBytes.length,
      sha256: crypto.createHash("sha256").update(sourceBytes).digest("hex"),
    });
    fsp.unlink(file.absPath).catch(() => {});
    opts?.onProgress?.(position + 1, files.length);
  }

  return pngs;
}

export function replaceM3u8(dir, data) {
  const m3u8 = path.join(dir, "master.m3u8");
  const content = fs.readFileSync(m3u8, "utf8");
  const newContent = content.replace(
      data.segment,
      () => data.imgURL
  );
  fs.writeFileSync(m3u8, newContent, "utf8");
}

// Local replacement for the old TikTok upload: keep the PNGs on disk and
// point the m3u8 at them (served by /hls/:jobId/:file).
export async function saveLocally(dir, opts) {
  const name = basenameNoExt(dir);
  console.log("converting to png...");
  const pngs = await convertTs(dir, name + "-", opts);
  for (const png of pngs) {
    const imgURL = `/hls/${name}/${path.basename(png.filePath)}`;
    replaceM3u8(dir, { segment: png.segment, imgURL });
    console.log(`[PLAYLIST] Mapped ${png.segment} -> ${path.basename(png.filePath)}`);
  }
  return pngs;
}
