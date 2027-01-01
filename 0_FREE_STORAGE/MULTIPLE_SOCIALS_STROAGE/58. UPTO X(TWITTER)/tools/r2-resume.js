import dotenv from 'dotenv';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runR2Upload, createR2Playlist, validR2Carrier } from '../src/services/r2.service.js';
const root = fileURLToPath(new URL('..', import.meta.url));
dotenv.config({ path: path.join(root, '.env') });
const jobId = process.argv[2] || '';
if (!validR2Carrier(jobId, `${jobId}-seg_00000.png`)) { console.error('Usage: node tools/r2-resume.js <job UUID>'); process.exit(1); }
const dir = path.join(root, 'outputs', jobId);
try {
  const source = await fsp.readFile(path.join(dir, 'master.m3u8'), 'utf8');
  const names = source.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#')).map(l => l.trim().split('/').pop());
  const result = await runR2Upload(dir, names);
  await createR2Playlist(dir, result);
  console.log(`[R2:DONE] /pages/player.html?key=${jobId}&source=r2`);
} catch (e) { console.error(e.message); process.exitCode = 1; }
