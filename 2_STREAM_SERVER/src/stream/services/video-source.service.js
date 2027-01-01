async function resolveVideoSource(videoId, FSV = []) {
  const baseUrl = process.env.RESOLVER_URL.replace(/\/$/, "");

  const response = await fetch(
      `${baseUrl}/${encodeURIComponent(videoId)}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ FSV }),
        signal: AbortSignal.timeout(
            Number(process.env.RESOLVER_TIMEOUT || 30000)
        )
      }
  );

  if (response.status === 404) {
    return null;
  }

  if (!response.ok) {
    throw new Error("Resolver API request failed");
  }

  const result = await response.json();

  if (!result.success || !result.data?.src) {
    return null;
  }

  return {
    sourceId: result.data.sourceId,
    originalUrl: result.data.src,
    srcType: result.data.type
  };
}

module.exports = { resolveVideoSource };