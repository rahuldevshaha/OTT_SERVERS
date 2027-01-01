import fsp from "node:fs/promises";
import path from "node:path";

const log = (step, message) => console.log(`[${new Date().toLocaleString("en-GB", { hour12: false })}] [IA:${step}] ${message}`);

export async function createInternetArchivePlaylist(jobDir, archiveResult) {
  const source = await fsp.readFile(path.join(jobDir, "master.m3u8"), "utf8");
  const lines = source.split(/\r?\n/);
  const durations = lines.filter(line => line.startsWith("#EXTINF:"));
  const uploads = Array.isArray(archiveResult) ? archiveResult : archiveResult?.uploads;
  const ordered = [...(uploads || [])].sort((a, b) => Number(a.name.match(/seg_(\d+)/)?.[1] ?? -1) - Number(b.name.match(/seg_(\d+)/)?.[1] ?? -1));
  if (!ordered.length || ordered.length !== durations.length || ordered.some(row => !row?.url)) {
    throw new Error(`Internet Archive URL count ${ordered.length}/${durations.length}; refusing incomplete M3U8`);
  }
  const targetDuration = Math.ceil(Math.max(...durations.map(line => Number(line.slice(8).split(",")[0]) || 0)));
  const qualityLine = lines.find(line => line.startsWith("# QUALITY:")) || "# QUALITY: source resolution";
  const keyLine = lines.find(line => line.startsWith("#EXT-X-APP-KEY:"));
  const output = ["#EXTM3U", ...(keyLine ? [keyLine] : []), qualityLine, "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:VOD", `#EXT-X-TARGETDURATION:${targetDuration}`, "#EXT-X-MEDIA-SEQUENCE:0"];
  ordered.forEach((row, index) => { output.push(durations[index]); output.push(row.url); });
  output.push("#EXT-X-ENDLIST");
  const folder = path.join(jobDir, "internet-archive");
  await fsp.mkdir(folder, { recursive: true });
  const playlist = output.join("\n") + "\n";
  await fsp.writeFile(path.join(folder, "internet-archive-source.m3u8"), playlist);
  log("PLAYLIST", `Created internet-archive-source.m3u8 with ${ordered.length} URLs`);
  return playlist;
}
