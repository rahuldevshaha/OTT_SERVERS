import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createInternetArchivePlaylist } from "../src/services/internet-archive-playlist.service.js";

test("Internet Archive M3U8 keeps segment order, durations, key and archive URLs", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ia-playlist-"));
  try {
    await fs.writeFile(path.join(dir, "master.m3u8"), [
      "#EXTM3U", "#EXT-X-APP-KEY:ZmFrZWtleQ==", "# QUALITY: 720p",
      "#EXTINF:2.000,", "seg_00000.ts", "#EXTINF:3.000,", "seg_00001.ts", "#EXT-X-ENDLIST", ""
    ].join("\n"));
    const manifest = {
      identifier: "png-hls-test-job",
      uploads: [
        { name: "job-seg_00001.png", url: "https://archive.org/download/png-hls-test-job/job-seg_00001.png" },
        { name: "job-seg_00000.png", url: "https://archive.org/download/png-hls-test-job/job-seg_00000.png" },
      ]
    };
    const playlist = await createInternetArchivePlaylist(dir, manifest);
    const urls = playlist.split(/\r?\n/).filter(line => /^https?:/.test(line));
    assert.deepEqual(urls, [
      "https://archive.org/download/png-hls-test-job/job-seg_00000.png",
      "https://archive.org/download/png-hls-test-job/job-seg_00001.png"
    ]);
    assert.match(playlist, /#EXT-X-APP-KEY:ZmFrZWtleQ==/);
    assert.match(playlist, /#EXTINF:2\.000,/);
    assert.match(playlist, /#EXTINF:3\.000,/);
    assert.equal(await fs.readFile(path.join(dir, "internet-archive", "internet-archive-source.m3u8"), "utf8"), playlist);
  } finally { await fs.rm(dir, { recursive: true, force: true }); }
});
