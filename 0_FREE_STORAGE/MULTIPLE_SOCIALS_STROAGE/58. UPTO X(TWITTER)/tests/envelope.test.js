import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import "../public/js/codec.js";
import embedPayload from "../src/services/media/embed.service.js";

function run(bin, args) {
  const r = spawnSync(bin, args, { maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  if (r.status !== 0) throw new Error(r.stderr?.toString() || `${bin} failed`);
  return r.stdout;
}

test("embedded video chunk includes index and SHA-256 integrity envelope", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hlp-envelope-"));
  try {
    const source = crypto.randomBytes(4096);
    const key = crypto.randomBytes(32);
    const input = path.join(dir, "chunk.ts");
    fs.writeFileSync(input, source);
    const png = embedPayload(input, { key, mode: 1, index: 7 });
    const image = path.join(dir, "carrier.png");
    fs.writeFileSync(image, png);
    const width = png.readUInt32BE(16), height = png.readUInt32BE(20);
    const rgba = run("ffmpeg", ["-v", "error", "-i", image, "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]);
    const encrypted = globalThis.HLPCodec.decodeCropProtected(new Uint8Array(rgba.buffer, rgba.byteOffset, rgba.length), width, height, 4);
    const aad = Buffer.alloc(9);
    Buffer.from(globalThis.HLPCodec.MAGIC).copy(aad, 0);
    aad[4] = 1;
    aad.writeUInt32BE(encrypted.length, 5);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, encrypted.subarray(0, 12));
    decipher.setAAD(aad);
    decipher.setAuthTag(encrypted.subarray(encrypted.length - 16));
    const envelope = Buffer.concat([decipher.update(encrypted.subarray(12, -16)), decipher.final()]);
    assert.equal(envelope.subarray(0, 4).toString("ascii"), "HVC1");
    assert.equal(envelope.readUInt32BE(4), 7);
    const expected = envelope.subarray(8, 40);
    const recovered = envelope.subarray(40);
    assert.deepEqual(recovered, source);
    assert.deepEqual(crypto.createHash("sha256").update(recovered).digest(), expected);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
