import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createCustomServerPlaylist } from "../src/services/custom-server-playlist.service.js";

test("Custom Server M3U8 keeps segment order, durations, key and returned URLs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "custom-server-playlist-"));
  try {
    await fs.writeFile(path.join(dir, "master.m3u8"), [
      "#EXTM3U", "#EXT-X-APP-KEY:ZmFrZWtleQ==", "# QUALITY: 720p",
      "#EXTINF:2.000,", "seg_00000.ts", "#EXTINF:3.000,", "seg_00001.ts", "#EXT-X-ENDLIST", ""
    ].join("\n"));
    const uploads = [
      { name: "job-seg_00001.png", url: "https://cdn.example/one.png" },
      { name: "job-seg_00000.png", url: "https://cdn.example/zero.png" },
    ];
    const playlist = await createCustomServerPlaylist(dir, uploads);
    const urls = playlist.split(/\r?\n/).filter(line => /^https?:/.test(line));
    assert.deepEqual(urls, ["https://cdn.example/zero.png", "https://cdn.example/one.png"]);
    assert.match(playlist, /#EXT-X-APP-KEY:ZmFrZWtleQ==/);
    assert.match(playlist, /#EXTINF:2\.000,/);
    assert.match(playlist, /#EXTINF:3\.000,/);
    assert.equal((await fs.readFile(path.join(dir, "custom-server", "custom-source.m3u8"), "utf8")), playlist);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
