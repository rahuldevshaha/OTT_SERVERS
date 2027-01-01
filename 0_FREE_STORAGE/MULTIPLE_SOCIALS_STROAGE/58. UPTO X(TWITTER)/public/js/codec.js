/*
 * HLP1 pixel codec (shared by Node encoder and the Service Worker decoder).
 * Data is stored in the PIXELS of the image, not in metadata, so it survives
 * hosts that strip/rewrite PNG chunks.
 *
 *  mode 0  "lossless": 1 pixel = 3 raw bytes (RGB). Exact-pixel hosts (PNG).
 *  mode 1  "robust"  : Reed-Solomon adaptive profiles (RS-128 through RS-64), 4-level 2x2 cells,
 *                      interleaving, and crop-protected tile replication.
 *
 * Stream = "HLP1"(4) | mode(1) | payloadLen u32 BE (4) | payload
 */
(function (g) {
  const MAGIC = [0x48, 0x4c, 0x50, 0x31];
  const HDR = 9;
  const W_LOSSLESS = 1024;
  const W_ROBUST = 2048; // legacy robust carrier width
  const W_CROP_TILE = 512; // 4 copies fit exactly within a 2048px-wide carrier
  const CROP_REPLICAS = 4;
  const CELL = 2;
  // Keep carrier dimensions within common browser image-decoder limits.
  // Oversized chunks use a single wide robust carrier instead of 4x4 tiling.
  const MAX_CARRIER_DIMENSION = 16000;
  // Adaptive parity: small payloads get stronger correction; larger payloads
  // use a lower overhead profile. Decoder tries both profiles for compatibility.
  const PARITY_PROFILES = [128, 112, 96, 80, 64];
  const LEVELS = [0, 85, 170, 255];

  /* ---------- GF(256) / Reed-Solomon ---------- */
  const EXP = new Uint8Array(512), LOG = new Uint8Array(256);
  (function () {
    let x = 1;
    for (let i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 256) x ^= 0x11d; }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();
  const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0);
  const inv = (a) => EXP[255 - LOG[a]];

  const generatorCache = new Map();
  function getGenerator(nsym) {
    if (generatorCache.has(nsym)) return generatorCache.get(nsym);
    let gp = [1];
    for (let i = 0; i < nsym; i++) {
      const next = new Array(gp.length + 1).fill(0);
      for (let j = 0; j < gp.length; j++) {
        next[j] ^= gp[j];
        next[j + 1] ^= mul(gp[j], EXP[i]);
      }
      gp = next;
    }
    generatorCache.set(nsym, gp);
    return gp;
  }

  function rsEncodeBlock(data, out, outOff, nsym) {
    const k = 255 - nsym;
    const gen = getGenerator(nsym);
    const buf = new Uint8Array(255);
    buf.set(data, 0);
    for (let i = 0; i < k; i++) {
      const c = buf[i];
      if (c) for (let j = 1; j < gen.length; j++) buf[i + j] ^= mul(gen[j], c);
    }
    for (let i = 0; i < k; i++) buf[i] = data[i];
    out.set(buf, outOff);
  }

  // Returns true if block was OK/corrected in place.
  function rsDecodeBlock(r, nsym) {
    const n = 255;
    const S = new Array(nsym);
    let any = false;
    for (let j = 0; j < nsym; j++) {
      let y = 0; const x = EXP[j];
      for (let i = 0; i < n; i++) y = mul(y, x) ^ r[i];
      S[j] = y; if (y) any = true;
    }
    if (!any) return true;
    let C = [1], B = [1], L = 0, m = 1, b = 1;
    for (let k = 0; k < nsym; k++) {
      let d = S[k];
      for (let i = 1; i <= L; i++) d ^= mul(C[i] || 0, S[k - i]);
      if (d === 0) { m++; continue; }
      const T = C.slice();
      const coef = mul(d, inv(b));
      while (C.length < B.length + m) C.push(0);
      for (let i = 0; i < B.length; i++) C[i + m] ^= mul(coef, B[i]);
      if (2 * L <= k) { L = k + 1 - L; B = T; b = d; m = 1; } else m++;
    }
    if (L > nsym / 2) return false;
    const pos = [];
    for (let p = 0; p < n; p++) {
      const xi = EXP[(255 - (n - 1 - p)) % 255];
      let v = 0, xp = 1;
      for (let i = 0; i <= L; i++) { v ^= mul(C[i] || 0, xp); xp = mul(xp, xi); }
      if (v === 0) pos.push(p);
    }
    if (pos.length !== L) return false;
    const omega = new Array(nsym).fill(0);
    for (let i = 0; i < nsym; i++)
      for (let j = 0; j <= L && i + j < nsym; j++) omega[i + j] ^= mul(S[i], C[j] || 0);
    for (const p of pos) {
      const Xk = EXP[n - 1 - p];
      const xi = inv(Xk);
      let num = 0, xp = 1;
      for (let i = 0; i < nsym; i++) { num ^= mul(omega[i], xp); xp = mul(xp, xi); }
      let den = 0; xp = 1;
      for (let i = 1; i <= L; i += 2) { den ^= mul(C[i] || 0, xp); xp = mul(xp, mul(xi, xi)); }
      if (!den) return false;
      r[p] ^= mul(Xk, mul(num, inv(den)));
    }
    return true;
  }


  /* ---------- helpers ---------- */
  function buildStream(payload, mode) {
    const s = new Uint8Array(HDR + payload.length);
    s.set(MAGIC, 0); s[4] = mode;
    new DataView(s.buffer).setUint32(5, payload.length, false);
    s.set(payload, HDR);
    return s;
  }
  function parseStream(s) {
    for (let i = 0; i < 4; i++) if (s[i] !== MAGIC[i]) throw new Error("HLP1: bad magic");
    const len = new DataView(s.buffer, s.byteOffset, s.byteLength).getUint32(5, false);
    if (HDR + len > s.length) throw new Error("HLP1: truncated");
    return { mode: s[4], payload: s.subarray(HDR, HDR + len), header: s.subarray(0, HDR) };
  }

  /* ---------- encode: payload -> {width,height,rgb} ---------- */
  function encode(payload, mode, options) {
    const stream = buildStream(payload, mode);
    if (mode === 0) {
      const px = Math.ceil(stream.length / 3);
      const width = W_LOSSLESS, height = Math.max(1, Math.ceil(px / width));
      const rgb = new Uint8Array(width * height * 3);
      rgb.set(stream, 0);
      return { width, height, rgb };
    }
    // robust
    const robustWidth = options && Number.isInteger(options.robustWidth) ? options.robustWidth : W_ROBUST;
    if (robustWidth < 64 || robustWidth % CELL) throw new Error("HLP1: invalid robust width");
    const cols = robustWidth / CELL;
    // Adaptive parity: more parity for small/medium payloads, less overhead for large ones.
    const requestedParity = options && PARITY_PROFILES.includes(options.parity) ? options.parity : null;
    // Select correction strength by encoded stream size. Small chunks get up to
    // 64-symbol correction; larger chunks retain lower-overhead legacy profiles.
    const nsym = requestedParity || (stream.length <= (255 - 128) ? 128
      : stream.length <= (255 - 112) ? 112
      : stream.length <= (255 - 96) ? 96
      : stream.length <= (255 - 80) ? 80 : 64);
    const kData = 255 - nsym;
    const need = Math.ceil(stream.length / kData);
    let rows = 1;
    while (Math.floor((rows * cols * 3) / (4 * 255)) < need) rows++;
    if (robustWidth === W_CROP_TILE) rows = Math.max(rows, 2); // reserve room for 4x4 sync mark
    const nb = Math.floor((rows * cols * 3) / (4 * 255));
    const padded = new Uint8Array(nb * kData); padded.set(stream, 0);
    const coded = new Uint8Array(nb * 255);
    for (let b = 0; b < nb; b++) rsEncodeBlock(padded.subarray(b * kData, (b + 1) * kData), coded, b * 255, nsym);
    // interleave: byte i of block b -> i*nb + b
    const inter = new Uint8Array(nb * 255);
    for (let b = 0; b < nb; b++) for (let i = 0; i < 255; i++) inter[i * nb + b] = coded[b * 255 + i];
    const width = robustWidth, height = rows * CELL;
    const rgb = new Uint8Array(width * height * 3);
    const symbolCount = inter.length * 4;
    const sym = (k) => (k < symbolCount ? (inter[k >> 2] >> ((3 - (k & 3)) * 2)) & 3 : 0);
    const cells = cols * rows;
    for (let c = 0; c < cells; c++) {
      const cx = (c % cols) * CELL, cy = Math.floor(c / cols) * CELL;
      for (let ch = 0; ch < 3; ch++) {
        const v = LEVELS[sym(c * 3 + ch)];
        for (let dy = 0; dy < CELL; dy++)
          for (let dx = 0; dx < CELL; dx++) rgb[((cy + dy) * width + cx + dx) * 3 + ch] = v;
      }
    }
    return { width, height, rgb };
  }

  /* ---------- decode: RGBA/RGB pixels -> payload ---------- */
  function decode(pix, width, height, channels, baseWidth) {
    channels = channels || 4;
    baseWidth = baseWidth || W_ROBUST;
    // lossless?
    const first = new Uint8Array(HDR);
    for (let i = 0; i < HDR; i++) {
      const px = Math.floor(i / 3), ch = i % 3;
      first[i] = pix[px * channels + ch];
    }
    if (first[0] === MAGIC[0] && first[1] === MAGIC[1] && first[2] === MAGIC[2] && first[3] === MAGIC[3] && first[4] === 0) {
      const len = new DataView(first.buffer).getUint32(5, false);
      const total = HDR + len;
      if (Math.ceil(total / 3) > width * height) throw new Error("HLP1: image too small");
      const s = new Uint8Array(total);
      for (let i = 0; i < total; i++) s[i] = pix[Math.floor(i / 3) * channels + (i % 3)];
      return parseStream(s).payload;
    }
    // robust
    // If a host resizes by an exact integer factor, infer the scaled cell size
    // (e.g. 2x2 authored cells become 1x1 at 50% or 4x4 at 200%).
    const cellSize = Math.max(1, Math.round(width / (baseWidth / CELL)));
    const cols = Math.floor(width / cellSize), rows = Math.floor(height / cellSize);
    const nb = Math.floor((rows * cols * 3) / (4 * 255));
    if (nb < 1) throw new Error("HLP1: image too small");
    const inter = new Uint8Array(nb * 255);
    let k = 0;
    const cells = cols * rows;
    const total = nb * 255 * 4;
    for (let c = 0; c < cells && k < total; c++) {
      const cx = (c % cols) * cellSize, cy = Math.floor(c / cols) * cellSize;
      for (let ch = 0; ch < 3 && k < total; ch++, k++) {
        let sum = 0;
        for (let dy = 0; dy < cellSize; dy++)
          for (let dx = 0; dx < cellSize; dx++) sum += pix[((cy + dy) * width + cx + dx) * channels + ch];
        let q = Math.round(sum / (cellSize * cellSize) / 85); q = q < 0 ? 0 : q > 3 ? 3 : q;
        inter[k >> 2] |= q << ((3 - (k & 3)) * 2);
      }
    }

    // Try the strongest parity profile first, then the legacy 64-symbol profile.
    // This also keeps previously generated HLP1 robust images readable.
    let lastError = null;
    for (const nsym of PARITY_PROFILES) {
      const kData = 255 - nsym;
      const data = new Uint8Array(nb * kData);
      const blk = new Uint8Array(255);
      let failed = 0;
      let needBlocks = nb;
      try {
        for (let b = 0; b < nb; b++) {
          for (let i = 0; i < 255; i++) blk[i] = inter[i * nb + b];
          if (!rsDecodeBlock(blk, nsym)) failed++;
          data.set(blk.subarray(0, kData), b * kData);
          if (b === 0) {
            for (let i = 0; i < 4; i++) if (data[i] !== MAGIC[i]) throw new Error("HLP1: unreadable image header");
            const payloadLen = new DataView(data.buffer).getUint32(5, false);
            needBlocks = Math.ceil((HDR + payloadLen) / kData);
            if (needBlocks > nb) throw new Error("HLP1: truncated");
            if (failed) throw new Error("HLP1: first block unrecoverable");
          }
          if (b + 1 >= needBlocks) break;
        }
        if (failed) throw new Error("HLP1: " + failed + " block(s) unrecoverable");
        return parseStream(data).payload;
      } catch (e) { lastError = e; }
    }
    throw lastError || new Error("HLP1: unable to decode robust payload");
  }


  /* ---------- Crop-resilient carrier (bounded, tile-based recovery) ----------
     A robust payload is encoded into a compact 512px tile and replicated 4x4.
     A small high-contrast synchronization marker is stamped at each tile origin.
     Recovery can succeed when a crop retains at least one complete tile and its
     synchronization marker. Arbitrary tiny crops cannot be guaranteed. */
  const SYNC = [
    [0, 255, 0, 255],
    [255, 0, 255, 0],
    [0, 0, 255, 255],
    [255, 255, 0, 0],
  ];

  function stampSync(rgb, width, height, x0, y0) {
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const v = SYNC[y][x];
        const off = ((y0 + y) * width + (x0 + x)) * 3;
        rgb[off] = v; rgb[off + 1] = v; rgb[off + 2] = v;
      }
    }
  }

  function encodeCropProtected(payload) {
    // Avoid first allocating a very tall 512px tile for normal-sized HLS
    // segments. Above this conservative threshold, go straight to the wide
    // single-carrier profile.
    const useSingleCarrier = payload.length > 150000;
    const tile = useSingleCarrier
      ? null
      : encode(payload, 1, { robustWidth: W_CROP_TILE, parity: 128 });
    const tiledWidth = tile ? tile.width * CROP_REPLICAS : Infinity;
    const tiledHeight = tile ? tile.height * CROP_REPLICAS : Infinity;

    // Large HLS chunks make 512px tiles extremely tall. A 4x4 replica would
    // exceed browser PNG dimension limits and create huge decode allocations.
    // For those chunks, switch to one 2048px-wide RS carrier (still robust to
    // moderate pixel noise/compression, but without crop replication).
    if (useSingleCarrier || Math.max(tiledWidth, tiledHeight) > MAX_CARRIER_DIMENSION) {
      const single = encode(payload, 1, { robustWidth: W_ROBUST });
      if (Math.max(single.width, single.height) > MAX_CARRIER_DIMENSION) {
        throw new Error(
          `HLP1: payload too large for one browser-safe carrier (${single.width}x${single.height}); split the HLS segment further`
        );
      }
      return {
        ...single,
        cropProtected: false,
        replicas: 1,
        tileWidth: single.width,
        tileHeight: single.height,
      };
    }

    const width = tiledWidth;
    const height = tiledHeight;
    const rgb = new Uint8Array(width * height * 3);
    for (let ty = 0; ty < CROP_REPLICAS; ty++) {
      for (let tx = 0; tx < CROP_REPLICAS; tx++) {
        for (let y = 0; y < tile.height; y++) {
          const src = y * tile.width * 3;
          const dst = ((ty * tile.height + y) * width + tx * tile.width) * 3;
          rgb.set(tile.rgb.subarray(src, src + tile.width * 3), dst);
        }
        stampSync(rgb, width, height, tx * tile.width, ty * tile.height);
      }
    }
    return { width, height, rgb, tileWidth: tile.width, tileHeight: tile.height, replicas: CROP_REPLICAS, cropProtected: true };
  }

  function markerMatches(pix, width, height, channels, x0, y0, scale) {
    const tolerance = 105;
    for (let y = 0; y < 4; y++) {
      for (let x = 0; x < 4; x++) {
        const px = x0 + Math.min(width - x0 - 1, Math.max(0, Math.round((x + 0.5) * scale - 0.5)));
        const py = y0 + Math.min(height - y0 - 1, Math.max(0, Math.round((y + 0.5) * scale - 0.5)));
        const off = (py * width + px) * channels;
        const gray = (pix[off] * 3 + pix[off + 1] * 6 + pix[off + 2]) / 10;
        if (Math.abs(gray - SYNC[y][x]) > tolerance) return false;
      }
    }
    return true;
  }

  function copyRegion(pix, width, height, channels, x0, y0, rw, rh) {
    const out = new Uint8Array(rw * rh * channels);
    for (let y = 0; y < rh; y++) {
      const src = ((y0 + y) * width + x0) * channels;
      out.set(pix.subarray(src, src + rw * channels), y * rw * channels);
    }
    return out;
  }

  // Normalize a detected proportional-resize tile back to the authored 512px
  // grid before symbol decoding. Nearest-neighbour avoids inventing blended
  // levels; RS handles residual sampling errors.
  function normalizeTile(pix, width, height, channels) {
    if (width === W_CROP_TILE) return { pix, width, height };
    const outW = W_CROP_TILE;
    const outH = Math.max(2, Math.round(height * outW / width));
    const out = new Uint8Array(outW * outH * channels);
    for (let y = 0; y < outH; y++) {
      const sy = Math.min(height - 1, Math.floor(y * height / outH));
      for (let x = 0; x < outW; x++) {
        const sx = Math.min(width - 1, Math.floor(x * width / outW));
        const src = (sy * width + sx) * channels;
        const dst = (y * outW + x) * channels;
        for (let c = 0; c < channels; c++) out[dst + c] = pix[src + c];
      }
    }
    return { pix: out, width: outW, height: outH };
  }

  function decodeCropProtected(pix, width, height, channels) {
    channels = channels || 4;
    // Large-payload fallback carriers are encoded once at 2048px width.
    // Decode them directly; trying to interpret them as a 4x4 tile grid
    // would divide the carrier into invalid fragments.
    if (width >= W_ROBUST * 0.75 && width <= W_ROBUST * 1.25) {
      try {
        return decode(pix, width, height, channels, W_ROBUST);
      } catch (_) {
        // It may be a resized/cropped tiled carrier; continue with recovery.
      }
    }
    // Try the known 4x tiled grid first, including aligned crops retaining 1–4 tiles.
    for (const ny of [CROP_REPLICAS, CROP_REPLICAS - 1, CROP_REPLICAS - 2, 1]) {
      if (height / ny < 2) continue;
      for (const nx of [CROP_REPLICAS, CROP_REPLICAS - 1, CROP_REPLICAS - 2, 1]) {
        if (width / nx < 64) continue;
        for (let ty = 0; ty < ny; ty++) {
          const y0 = Math.round(ty * height / ny);
          const y1 = Math.round((ty + 1) * height / ny);
          const tileH = y1 - y0;
          for (let tx = 0; tx < nx; tx++) {
            const x0 = Math.round(tx * width / nx);
            const x1 = Math.round((tx + 1) * width / nx);
            const tileW = x1 - x0;
            if (tileW < 64 || tileH < 2) continue;
            try {
              const region = copyRegion(pix, width, height, channels, x0, y0, tileW, tileH);
              const normalized = normalizeTile(region, tileW, tileH, channels);
              return decode(normalized.pix, normalized.width, normalized.height, channels, W_CROP_TILE);
            } catch (_) {}
          }
        }
      }
    }

    // Fallback: locate a surviving sync marker after an offset crop. Candidate
    // scales cover common proportional resizes; decoding verifies the candidate.
    const scales = [0.5, 0.625, 0.75, 0.875, 1, 1.125, 1.25, 1.5, 1.75, 2];
    for (const scale of scales) {
      const markerSize = Math.max(2, Math.round(4 * scale));
      const tileW = Math.round(W_CROP_TILE * scale);
      if (tileW < 64 || tileW > width) continue;
      const step = Math.max(1, Math.floor(scale));
      for (let y0 = 0; y0 + markerSize <= height; y0 += step) {
        for (let x0 = 0; x0 + markerSize <= width - tileW + markerSize; x0 += step) {
          if (!markerMatches(pix, width, height, channels, x0, y0, scale)) continue;
          const rw = Math.min(tileW, width - x0);
          if (rw !== tileW) continue;
          // A full carrier has four vertical replicas. Try one tile-height first,
          // then the remaining crop height for inputs that contain only one row.
          const tileHeightGuess = Math.max(2, Math.round(height / CROP_REPLICAS));
          const heights = [...new Set([tileHeightGuess, height - y0])].filter(h => h >= 2 && y0 + h <= height);
          for (const rh of heights) {
            try {
              const region = copyRegion(pix, width, height, channels, x0, y0, rw, rh);
              const normalized = normalizeTile(region, rw, rh, channels);
              return decode(normalized.pix, normalized.width, normalized.height, channels, W_CROP_TILE);
            } catch (_) {}
          }
        }
      }
    }
    throw new Error("HLP1: no complete synchronized recovery tile found");
  }

  g.HLPCodec = { encode, decode, encodeCropProtected, decodeCropProtected, HDR, MAGIC, W_CROP_TILE, CROP_REPLICAS };
})(typeof self !== "undefined" ? self : globalThis);
