import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import "../public/js/codec.js";

const codec = globalThis.HLPCodec;

function toRgba(rgb, width, height) {
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    rgba[j] = rgb[i]; rgba[j + 1] = rgb[i + 1]; rgba[j + 2] = rgb[i + 2]; rgba[j + 3] = 255;
  }
  return rgba;
}

function crop(rgba, width, height, x, y, w, h) {
  const out = new Uint8Array(w * h * 4);
  for (let row = 0; row < h; row++) {
    out.set(rgba.subarray(((y + row) * width + x) * 4, ((y + row) * width + x + w) * 4), row * w * 4);
  }
  return out;
}

function nearestHalf(rgba, width, height) {
  const w = Math.floor(width / 2), h = Math.floor(height / 2);
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const src = ((y * 2) * width + x * 2) * 4;
    const dst = (y * w + x) * 4;
    out.set(rgba.subarray(src, src + 4), dst);
  }
  return { rgba: out, width: w, height: h };
}

test("4x4 robust replicas recover from a complete aligned tile crop", () => {
  const input = crypto.randomBytes(120);
  const enc = codec.encodeCropProtected(input);
  const rgba = toRgba(enc.rgb, enc.width, enc.height);
  const tile = crop(rgba, enc.width, enc.height, enc.tileWidth, enc.tileHeight, enc.tileWidth, enc.tileHeight);
  const decoded = codec.decodeCropProtected(tile, enc.tileWidth, enc.tileHeight, 4);
  assert.deepEqual(Buffer.from(decoded), input);
});

test("4x4 robust replicas recover from 50% resized complete tile", () => {
  const input = crypto.randomBytes(120);
  const enc = codec.encodeCropProtected(input);
  const rgba = toRgba(enc.rgb, enc.width, enc.height);
  const half = nearestHalf(rgba, enc.width, enc.height);
  const tileW = Math.floor(enc.tileWidth / 2), tileH = Math.floor(enc.tileHeight / 2);
  const tile = crop(half.rgba, half.width, half.height, tileW, tileH, tileW, tileH);
  const decoded = codec.decodeCropProtected(tile, tileW, tileH, 4);
  assert.deepEqual(Buffer.from(decoded), input);
});

test("sync marker and replicas are present in crop-protected carrier", () => {
  const enc = codec.encodeCropProtected(crypto.randomBytes(80));
  assert.equal(enc.replicas, 4);
  assert.equal(enc.width, enc.tileWidth * 4);
  assert.equal(enc.height, enc.tileHeight * 4);
  assert.equal(enc.tileWidth, 512);
});


test("offset crop can recover when a complete synchronized tile remains", () => {
  const input = crypto.randomBytes(120);
  const enc = codec.encodeCropProtected(input);
  const rgba = toRgba(enc.rgb, enc.width, enc.height);
  // Remove a strip from the left edge. A complete tile and its sync marker remain.
  const offset = 100;
  const view = crop(rgba, enc.width, enc.height, offset, 0, enc.width - offset, enc.height);
  const decoded = codec.decodeCropProtected(view, enc.width - offset, enc.height, 4);
  assert.deepEqual(Buffer.from(decoded), input);
});

test("redundant replicas recover if one tile is damaged", () => {
  const input = crypto.randomBytes(120);
  const enc = codec.encodeCropProtected(input);
  const rgba = toRgba(enc.rgb, enc.width, enc.height);
  // Destroy the first tile only; the other fifteen replicas remain.
  for (let y = 0; y < enc.tileHeight; y++) {
    for (let x = 0; x < enc.tileWidth; x++) {
      const off = (y * enc.width + x) * 4;
      rgba[off] = 127; rgba[off + 1] = 127; rgba[off + 2] = 127;
    }
  }
  const decoded = codec.decodeCropProtected(rgba, enc.width, enc.height, 4);
  assert.deepEqual(Buffer.from(decoded), input);
});

test("large HLS payloads use browser-safe single-carrier fallback and decode", () => {
  const input = crypto.randomBytes(1_160_524);
  const enc = codec.encodeCropProtected(input);
  assert.equal(enc.width, 2048);
  assert.equal(enc.cropProtected, false);
  assert.ok(enc.height <= 16000, `carrier too tall: ${enc.height}`);
  const rgba = toRgba(enc.rgb, enc.width, enc.height);
  const decoded = codec.decodeCropProtected(rgba, enc.width, enc.height, 4);
  assert.deepEqual(Buffer.from(decoded), input);
});
