import dotenv from 'dotenv';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runBackblazeUpload, createBackblazePlaylist, validBackblazeCarrier } from '../src/services/backblaze.service.js';
const root = fileURLToPath(new URL('..', import.meta.url));
dotenv.config({ path: path.join(root, '.env') });
const jobId = process.argv[2] || '';
if (!validBackblazeCarrier(jobId, `${jobId}-seg_00000.png`)) { console.error('Usage: node tools/backblaze-resume.js <job UUID>'); process.exit(1); }
const dir = path.join(root, 'outputs', jobId);
try {
  const source = await fsp.readFile(path.join(dir, 'master.m3u8'), 'utf8');
  const names = source.split(/\r?\n/).filter(l => l.trim() && !l.trim().startsWith('#')).map(l => l.trim().split('/').pop());
  const result = await runBackblazeUpload(dir, names);
  await createBackblazePlaylist(dir, result);
  console.log(`[B2:DONE] /pages/player.html?key=${jobId}&source=backblaze`);
} catch (e) { console.error(e.message); process.exitCode = 1; }
