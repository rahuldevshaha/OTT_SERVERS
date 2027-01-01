/** Job metadata helpers. Persisted job.json remains backward compatible. */
export function normalizeJobMetadata(metadata = {}) {
  return {
    ...metadata,
    status: metadata.status || "processing",
    quality: metadata.quality || "source",
    uploadedAt: metadata.uploadedAt || new Date().toISOString(),
  };
}
