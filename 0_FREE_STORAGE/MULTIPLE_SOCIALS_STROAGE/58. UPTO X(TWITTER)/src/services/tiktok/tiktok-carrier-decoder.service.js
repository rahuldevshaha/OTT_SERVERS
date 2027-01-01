import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import '../../../public/js/codec.js';

const MAX_RAW_BYTES = Number(process.env.TIKTOK_MAX_DECODE_BYTES || 180 * 1024 * 1024);

function decodePngPixels(pngBytes, ffmpegPath = process.env.FFMPEG_PATH || 'ffmpeg') {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      '-hide_banner', '-loglevel', 'info', '-i', 'pipe:0',
      '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1'
    ], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    let stderr = '';
    let total = 0;
    child.stdout.on('data', chunk => {
      total += chunk.length;
      if (total > MAX_RAW_BYTES) {
        child.kill('SIGKILL');
        reject(new Error(`Carrier decode exceeds memory safety limit (${MAX_RAW_BYTES} bytes)`));
        return;
      }
      chunks.push(chunk);
    });
    child.stderr.on('data', chunk => { stderr += chunk.toString(); });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) return reject(new Error(`FFmpeg PNG decode failed (${code}): ${stderr.slice(-1200)}`));
      const videoLine = stderr.split(/\r?\n/).find(line => /Video:.*\d{2,5}x\d{2,5}/.test(line));
      const match = videoLine?.match(/,\s*(\d{2,5})x(\d{2,5})(?:\s|,|$)/);
      if (!match) return reject(new Error('Could not detect TikTok carrier image dimensions'));
      const width = Number(match[1]);
      const height = Number(match[2]);
      const pixels = Buffer.concat(chunks, total);
      if (pixels.length !== width * height * 3) return reject(new Error('Incomplete PNG pixel decode'));
      resolve({ pixels, width, height });
    });
    child.stdin.on('error', () => {});
    child.stdin.end(pngBytes);
  });
}

function modeFromPixels(pixels) {
  const magic = [0x48, 0x4c, 0x50, 0x31];
  return pixels[0] === magic[0] && pixels[1] === magic[1] && pixels[2] === magic[2] &&
    pixels[3] === magic[3] && pixels[4] === 0 ? 0 : 1;
}

export async function decodeTikTokCarrier(pngBytes, keyBytes, expectedIndex, ffmpegPath) {
  if (!Buffer.isBuffer(pngBytes) || pngBytes.length < 32 || pngBytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') {
    throw new Error('TikTok CDN did not return a PNG carrier');
  }
  if (!Buffer.isBuffer(keyBytes) || keyBytes.length !== 32) throw new Error('Invalid per-job AES-256 key');
  const { pixels, width, height } = await decodePngPixels(pngBytes, ffmpegPath);
  let decodedPixels;
  try { decodedPixels = globalThis.HLPCodec.decodeCropProtected(new Uint8Array(pixels), width, height, 3); }
  catch { decodedPixels = globalThis.HLPCodec.decode(new Uint8Array(pixels), width, height, 3); }
  const payload = Buffer.from(decodedPixels);
  if (payload.length < 28) throw new Error('Encrypted carrier payload is truncated');
  const mode = modeFromPixels(pixels);
  const aad = Buffer.alloc(9);
  aad.write('HLP1', 0, 'ascii');
  aad[4] = mode;
  aad.writeUInt32BE(payload.length, 5);
  const iv = payload.subarray(0, 12);
  const authTag = payload.subarray(payload.length - 16);
  const ciphertext = payload.subarray(12, payload.length - 16);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBytes, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  if (decrypted.length >= 40 && decrypted.subarray(0, 4).toString('ascii') === 'HVC1') {
    const chunkIndex = decrypted.readUInt32BE(4);
    if (Number.isInteger(expectedIndex) && chunkIndex !== expectedIndex) throw new Error(`Carrier order mismatch: expected ${expectedIndex}, got ${chunkIndex}`);
    const expectedHash = decrypted.subarray(8, 40);
    const ts = decrypted.subarray(40);
    const actualHash = crypto.createHash('sha256').update(ts).digest();
    if (!crypto.timingSafeEqual(expectedHash, actualHash)) throw new Error('Decoded TS SHA-256 verification failed');
    return Buffer.from(ts);
  }
  return decrypted;
}
