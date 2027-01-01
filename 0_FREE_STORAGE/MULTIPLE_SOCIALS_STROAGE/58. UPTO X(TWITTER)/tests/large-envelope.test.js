import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import "../public/js/codec.js";
import embedPayload from "../src/services/media/embed.service.js";

function ffmpeg(args) {
  const result = spawnSync("ffmpeg", args, { maxBuffer: 256 * 1024 * 1024 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr?.toString() || "ffmpeg failed");
  return result.stdout;
}

test("large 1.16MB HLS chunk embeds into browser-safe PNG and decrypts exactly", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hlp-large-envelope-"));
  try {
    const original = crypto.randomBytes(1_160_524);
    const key = crypto.randomBytes(32);
    const source = path.join(dir, "seg_00001.ts");
    const imagePath = path.join(dir, "seg_00001.png");
    fs.writeFileSync(source, original);

    const png = embedPayload(source, { key, mode: 1, index: 1 });
    fs.writeFileSync(imagePath, png);
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    assert.equal(width, 2048);
    assert.ok(height <= 16000, `PNG height exceeded safe limit: ${height}`);

    const raw = ffmpeg(["-v", "error", "-i", imagePath, "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1"]);
    const rgba = new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
    const encrypted = globalThis.HLPCodec.decodeCropProtected(rgba, width, height, 4);

    const aad = Buffer.alloc(9);
    Buffer.from(globalThis.HLPCodec.MAGIC).copy(aad, 0);
    aad[4] = 1;
    aad.writeUInt32BE(encrypted.length, 5);
    const decipher = crypto.createDecipheriv("aes-256-gcm", key, encrypted.subarray(0, 12));
    decipher.setAAD(aad);
    decipher.setAuthTag(encrypted.subarray(-16));
    const envelope = Buffer.concat([
      decipher.update(encrypted.subarray(12, -16)),
      decipher.final()
    ]);

    assert.equal(envelope.subarray(0, 4).toString("ascii"), "HVC1");
    assert.equal(envelope.readUInt32BE(4), 1);
    const recovered = envelope.subarray(40);
    assert.deepEqual(recovered, original);
    assert.deepEqual(
      crypto.createHash("sha256").update(recovered).digest(),
      envelope.subarray(8, 40)
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
