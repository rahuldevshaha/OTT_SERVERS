import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import "../public/js/codec.js";
import { saveLocally } from "../src/services/media/embed.service.js";
import { decodeTikTokCarrier } from "../src/services/tiktok/tiktok-carrier-decoder.service.js";

test("saveLocally keeps the app carrier playlist and removes temporary TS after encoding", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "hlp-manifest-"));
  try {
    const chunk = crypto.randomBytes(256);
    await fs.writeFile(path.join(dir, "seg_00000.ts"), chunk);
    await fs.writeFile(path.join(dir, "master.m3u8"), "#EXTM3U\n#EXTINF:4.0,\nseg_00000.ts\n#EXT-X-ENDLIST\n");
    const key = crypto.randomBytes(32);
    await saveLocally(dir, { key, mode: 1 });
    await assert.rejects(fs.access(path.join(dir, "seg_00000.ts")), { code: "ENOENT" });
    await assert.rejects(fs.access(path.join(dir, "manifest.json")), { code: "ENOENT" });
    const playlist = await fs.readFile(path.join(dir, "master.m3u8"), "utf8");
    assert.match(playlist, /-seg_00000\.png/);
    const pngPath = path.join(dir, `${path.basename(dir)}-seg_00000.png`);
    assert.equal(await fs.stat(pngPath).then(s => s.isFile()), true);
    const decoded = await decodeTikTokCarrier(await fs.readFile(pngPath), key, 0, process.env.FFMPEG_PATH || "ffmpeg");
    assert.deepEqual(decoded, chunk);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
