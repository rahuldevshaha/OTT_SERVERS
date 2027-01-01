/** FFmpeg service configuration; execution remains invoked by the upload controller. */
export const getFFmpegExecutable = (root = process.env.PROJECT_ROOT || process.cwd()) =>
  process.env.FFMPEG_PATH || (process.platform === "win32" ? `${root}/bin/ffmpeg.exe` : "ffmpeg");
