import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import "../public/js/codec.js";

const codec = globalThis.HLPCodec;

function roundTrip(payload, mode) {
  const encoded = codec.encode(payload, mode);
  const rgba = new Uint8Array(encoded.width * encoded.height * 4);
  for (let i = 0, j = 0; i < encoded.rgb.length; i += 3, j += 4) {
    rgba[j] = encoded.rgb[i];
    rgba[j + 1] = encoded.rgb[i + 1];
    rgba[j + 2] = encoded.rgb[i + 2];
    rgba[j + 3] = 255;
  }
  return { encoded, decoded: codec.decode(rgba, encoded.width, encoded.height, 4) };
}

test("lossless pixel mode round-trips exact bytes", () => {
  const input = crypto.randomBytes(4097);
  const { decoded } = roundTrip(input, 0);
  assert.deepEqual(Buffer.from(decoded), input);
});

test("robust mode uses adaptive strong parity for small payloads", () => {
  const input = crypto.randomBytes(100);
  const { decoded } = roundTrip(input, 1);
  assert.deepEqual(Buffer.from(decoded), input);
});

test("robust mode uses compatible parity profile for larger payloads", () => {
  const input = crypto.randomBytes(500);
  const { decoded } = roundTrip(input, 1);
  assert.deepEqual(Buffer.from(decoded), input);
});

test("robust mode corrects a small number of altered pixel symbols", () => {
  const input = crypto.randomBytes(120);
  const { encoded } = roundTrip(input, 1);
  const { width, height, rgb } = encoded;
  const rgba = new Uint8Array(width * height * 4);
  for (let i = 0, j = 0; i < rgb.length; i += 3, j += 4) {
    rgba[j] = rgb[i]; rgba[j + 1] = rgb[i + 1]; rgba[j + 2] = rgb[i + 2]; rgba[j + 3] = 255;
  }
  // Alter a handful of 2x2 cell/channel symbols, below the RS correction budget.
  for (const cell of [10, 31, 55, 80, 111, 140, 170, 205]) {
    const cx = (cell % (width / 2)) * 2;
    const cy = Math.floor(cell / (width / 2)) * 2;
    const offset = (cy * width + cx) * 4;
    rgba[offset] = (rgba[offset] + 85) % 256;
    rgba[offset + 1] = (rgba[offset + 1] + 85) % 256;
  }
  const decoded = codec.decode(rgba, width, height, 4);
  assert.deepEqual(Buffer.from(decoded), input);
});

test("robust mode decodes an exact 50% cell-aligned resize", () => {
  const input = crypto.randomBytes(120);
  const { encoded } = roundTrip(input, 1);
  const width = encoded.width / 2;
  const height = encoded.height / 2;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const src = ((y * 2) * encoded.width + x * 2) * 3;
      const dst = (y * width + x) * 4;
      rgba[dst] = encoded.rgb[src];
      rgba[dst + 1] = encoded.rgb[src + 1];
      rgba[dst + 2] = encoded.rgb[src + 2];
      rgba[dst + 3] = 255;
    }
  }
  const decoded = codec.decode(rgba, width, height, 4);
  assert.deepEqual(Buffer.from(decoded), input);
});

test("RS-128 corrects up to 48 damaged symbols in a codeword", () => {
  const input = crypto.randomBytes(120);
  const encoded = codec.encode(input, 1, { robustWidth: 2048, parity: 128 });
  const rgba = new Uint8Array(encoded.width * encoded.height * 4);
  for (let i = 0, j = 0; i < encoded.rgb.length; i += 3, j += 4) {
    rgba[j] = encoded.rgb[i]; rgba[j + 1] = encoded.rgb[i + 1];
    rgba[j + 2] = encoded.rgb[i + 2]; rgba[j + 3] = 255;
  }
  // Damage one 2-bit symbol in each of 48 distinct bytes in RS block zero.
  const blocks = Math.ceil((codec.HDR + input.length) / (255 - 128));
  for (let i = 0; i < 48; i++) {
    const symbol = (i * blocks) * 4;
    const cell = Math.floor(symbol / 3), channel = symbol % 3;
    const x = (cell % (encoded.width / 2)) * 2;
    const y = Math.floor(cell / (encoded.width / 2)) * 2;
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
      const off = ((y + dy) * encoded.width + x + dx) * 4 + channel;
      rgba[off] = (rgba[off] + 85) % 256;
    }
  }
  const decoded = codec.decode(rgba, encoded.width, encoded.height, 4);
  assert.deepEqual(Buffer.from(decoded), input);
});
