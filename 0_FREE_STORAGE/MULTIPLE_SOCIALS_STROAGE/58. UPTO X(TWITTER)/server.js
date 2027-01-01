import app from "./app.js";

const PORT = Number(process.env.PORT || 3002);
const server = app.listen(PORT, () => {
  console.log(`[SERVER] Main server listening at http://localhost:${PORT}`);
  console.log(`[READY] Open http://localhost:${PORT}/ to upload a video`);
});

// Allow long inbound MP4 transfers only when the optional direct provider is on.
if (String(process.env.FACEBOOK_DIRECT_ENABLED).trim().toLowerCase() === "true") {
  const ms = Number(process.env.FACEBOOK_DIRECT_TIMEOUT_MS || 21600000);
  if (Number.isSafeInteger(ms) && ms > server.requestTimeout && ms <= 2147483647) server.requestTimeout = ms;
}

if (String(process.env.X_ENABLED).trim().toLowerCase() === "true") {
  server.requestTimeout = Math.max(server.requestTimeout, 6 * 60 * 60 * 1000);
}

server.on("error", (err) => {
  if (err.code === "EADDRINUSE") console.error(`Port ${PORT} already in use. Close the old server or set PORT=3001.`);
  else console.error(err);
  process.exit(1);
});
