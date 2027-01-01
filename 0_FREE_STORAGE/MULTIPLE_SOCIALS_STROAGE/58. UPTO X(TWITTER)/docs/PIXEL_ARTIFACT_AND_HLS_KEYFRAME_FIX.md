# Pixel artifacts / HLS segment-boundary fix

## What changed
- H.264 stream-copy is opt-in via `STREAM_COPY_H264=true`; default is re-encode so segment boundaries can be aligned to IDR keyframes.
- Re-encoded H.264 now uses closed GOP (`open-gop=0`), disables scenecut GOP changes, and forces a keyframe at each configured HLS segment boundary.
- GOP sizing no longer assumes 6 fps; it is sized conservatively for high-frame-rate sources.
- `independent_segments` is only advertised for re-encoded segments; stream-copy mode does not falsely claim every segment is independent.
- Carrier payload SHA-256 and AES-GCM authentication remain unchanged. TikTok and ImgBB upload services and their parallel orchestration are untouched.

## Recommended setting
`STREAM_COPY_H264=false` (default). This uses more CPU than stream-copy but creates safer seekable HLS boundaries. Keep `FFMPEG_CRF=18` or lower (lower CRF means higher quality/larger files). Avoid low manual bitrate settings if visible blockiness is a concern.

## Note
This fixes a concrete GOP/segment-boundary risk. Actual visual quality still depends on source quality and selected bitrate/CRF; test with a newly uploaded video because existing outputs are already encoded.
