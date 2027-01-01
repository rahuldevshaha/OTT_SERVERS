import path from "node:path";
const root = process.env.PROJECT_ROOT || process.cwd();
export const paths = Object.freeze({
  root,
  public: path.join(root, "public"),
  outputs: path.join(root, "outputs"),
  temp: path.join(root, "tmp"),
  ffmpeg: process.env.FFMPEG_PATH || (process.platform === "win32" ? path.join(root, "bin", "ffmpeg.exe") : "ffmpeg"),
});
