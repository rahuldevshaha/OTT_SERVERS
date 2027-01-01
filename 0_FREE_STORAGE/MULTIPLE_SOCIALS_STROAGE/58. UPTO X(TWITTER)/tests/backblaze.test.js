import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createBackblazeClient, runBackblazeUpload, createBackblazePlaylist, validBackblazeCarrier } from '../src/services/backblaze.service.js';
const job = '12345678-1234-1234-1234-123456789abc';
const names = [0, 1].map(i => `${job}-seg_${String(i).padStart(5, '0')}.png`);
const config = { keyId: 'test-id', key: 'test-secret', bucketName: 'test-bucket', bucketId: 'test-bucket-id', timeout: 5000, retries: 3, concurrency: 2 };
const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
test('B2 native authentication, fresh upload URL on retry, and private download', async () => {
  let authCalls = 0, uploadUrls = 0, uploads = 0, downloads = 0;
  const data = Buffer.from('PNG test bytes');
  const hash = crypto.createHash('sha1').update(data).digest('hex');
  const objectKey = `${job}/${names[0]}`;
  const client = createBackblazeClient(config, async (url, opts) => {
    if (url.includes('b2_authorize_account')) {
      authCalls++; assert.equal(opts.headers.Authorization, 'Basic ' + Buffer.from('test-id:test-secret').toString('base64'));
      return json({ authorizationToken: 'account-token', apiInfo: { storageApi: { apiUrl: 'https://api.example.test', downloadUrl: 'https://download.example.test', allowed: { capabilities: ['readFiles','writeFiles'], buckets: [{ id: config.bucketId, name: config.bucketName }] } } } });
    }
    if (url.includes('b2_get_upload_url')) {
      uploadUrls++; assert.equal(opts.headers.Authorization, 'account-token'); assert.equal(JSON.parse(opts.body).bucketId, config.bucketId);
      return json({ uploadUrl: 'https://upload.example.test/' + uploadUrls, authorizationToken: 'upload-token' });
    }
    if (url.includes('upload.example.test')) {
      uploads++; assert.equal(opts.headers.Authorization, 'upload-token'); assert.equal(opts.headers['X-Bz-Content-Sha1'], hash); assert.equal(decodeURIComponent(opts.headers['X-Bz-File-Name']), objectKey); assert.deepEqual(opts.body, data);
      if (uploads === 1) return json({}, 503);
      return json({ fileId: 'file-id', fileName: objectKey, contentSha1: hash });
    }
    if (url.includes('download.example.test')) {
      downloads++; assert.equal(opts.headers.Authorization, 'account-token'); assert.equal(url, `https://download.example.test/file/${config.bucketName}/${objectKey}`);
      if (downloads === 1) return json({}, 401);
      return new Response(data);
    }
    throw Error('Unexpected mock request');
  }, async () => {});
  assert.equal(await client.upload(objectKey, data, hash), 'file-id');
  assert.deepEqual(Buffer.from(await (await client.download(objectKey)).arrayBuffer()), data);
  assert.equal(authCalls, 2); assert.equal(uploadUrls, 2); assert.equal(uploads, 2);
});
test('B2 checkpoint resume, stable playlist ordering and invalid path rejection', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'b2-test-')); const dir = path.join(tmp, job);
  await fsp.mkdir(dir);
  try {
    for (const name of names) await fsp.writeFile(path.join(dir, name), name);
    await fsp.writeFile(path.join(dir, 'master.m3u8'), `#EXTM3U\n#EXT-X-APP-KEY:fake\n#EXT-X-TARGETDURATION:3\n#EXTINF:2,\n/hls/${job}/${names[0]}\n#EXTINF:3,\n/hls/${job}/${names[1]}\n#EXT-X-ENDLIST\n`);
    const firstCalls = [];
    await assert.rejects(runBackblazeUpload(dir, names, () => {}, { config: { ...config, concurrency: 1 }, client: { upload: async key => { firstCalls.push(key); if (key.endsWith(names[1])) throw Error('mock failure'); return 'first-id'; } } }), /mock failure/);
    assert.equal(firstCalls.length, 2);
    const resumed = [];
    const result = await runBackblazeUpload(dir, names, () => {}, { config, client: { upload: async key => { resumed.push(key); return 'second-id'; } } });
    assert.deepEqual(resumed, [`${job}/${names[1]}`]);
    const playlist = await createBackblazePlaylist(dir, { ...result, uploads: [...result.uploads].reverse() });
    assert.deepEqual(playlist.split('\n').filter(l => l.startsWith('/')), names.map(n => `/backblaze-hls/${job}/${n}`));
    assert.match(playlist, /#EXT-X-APP-KEY:fake/);
    assert.equal(validBackblazeCarrier(job, '../secret'), false);
    await assert.rejects(createBackblazePlaylist(dir, { uploads: [result.uploads[0]] }), /missing|incomplete/);
  } finally { await fsp.rm(tmp, { recursive: true, force: true }); }
});
