import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { r2Config, signR2Request, createR2Client, runR2Upload, createR2Playlist, downloadR2Carrier, validR2Carrier } from '../src/services/r2.service.js';
const account = 'a'.repeat(32);
const env = { R2_ACCOUNT_ID: account, R2_BUCKET_NAME: 'png-hls-storage', R2_ACCESS_KEY_ID: 'test-access', R2_SECRET_ACCESS_KEY: 'test-secret', R2_UPLOAD_CONCURRENCY: '2', R2_RETRIES: '3' };
const config = r2Config(env);
const job = '12345678-1234-1234-1234-123456789abc';
const names = [0,1,2].map(i => `${job}-seg_${String(i).padStart(5,'0')}.png`);
const clock = () => new Date('2026-01-02T03:04:05Z');
const data = Buffer.from('PNG bytes');
test('R2 config requires Cloudflare S3 endpoint and bucket-scoped credentials', () => {
  assert.equal(config.region, 'auto');
  assert.equal(config.endpoint, `https://${account}.r2.cloudflarestorage.com`);
  assert.equal(r2Config({...env, R2_ENDPOINT:`https://${account}.eu.r2.cloudflarestorage.com`}).endpoint, `https://${account}.eu.r2.cloudflarestorage.com`);
  for (const endpoint of ['https://example.com','http://' + account + '.r2.cloudflarestorage.com','https://' + account + '.r2.cloudflarestorage.com/path','https://'+'b'.repeat(32)+'.r2.cloudflarestorage.com']) assert.throws(() => r2Config({...env,R2_ENDPOINT:endpoint}), /endpoint/);
  assert.throws(() => r2Config({...env,R2_SECRET_ACCESS_KEY:''}), /missing/);
});
test('R2 PUT and GET SigV4 signatures match independent botocore S3SigV4Auth fixtures', () => {
  // Fixtures produced with botocore for the same credentials, payload, path and fixed UTC timestamp.
  const put = signR2Request(config,'PUT','test/object.png',data,clock());
  assert.equal(put.headers.authorization,'AWS4-HMAC-SHA256 Credential=test-access/20260102/auto/s3/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=2f2300e4ab81833f25f6b8d970586bee0064ef943c15aa5ef4f098cd4ed6197c');
  const get = signR2Request(config,'GET','test/object.png',undefined,clock());
  assert.equal(get.headers.authorization,'AWS4-HMAC-SHA256 Credential=test-access/20260102/auto/s3/aws4_request, SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature=95794592ce819511c2ffff934583ba76a47affe7c2715ad6f5f1d5d57a0fc595');
  assert.equal(put.url,config.endpoint+'/png-hls-storage/test/object.png');
});
test('R2 client retries transient errors and downloads private bytes without logging credentials', async () => {
  let attempts=0;
  const client=createR2Client(config,async (url,opts)=>{
    assert.equal(url,`${config.endpoint}/${config.bucketName}/test/object.png`);
    assert.equal(opts.redirect,'error');
    assert.match(opts.headers.authorization,/Credential=test-access\/20260102\/auto\/s3\/aws4_request/);
    if(opts.method==='PUT') {
      assert.deepEqual(opts.body,data);
      if(++attempts===1) return new Response('temporary',{status:503});
      return new Response(null,{status:200,headers:{etag:'"test-etag"'}});
    }
    return new Response(data,{headers:{'content-type':'image/png'}});
  },async()=>{},clock);
  assert.equal(await client.upload('test/object.png',data),'"test-etag"');
  assert.equal(attempts,2);
  assert.deepEqual(Buffer.from(await (await client.download('test/object.png')).arrayBuffer()),data);
  let denied=0;
  const deniedClient=createR2Client(config,async()=>{denied++;return new Response('test-secret',{status:403});},async()=>{},clock);
  await assert.rejects(deniedClient.download('test/object.png'),e=>e.status===403&&!e.message.includes('test-secret'));
  assert.equal(denied,1);
});
test('R2 checkpoint resumes, skips unchanged bytes, preserves playlist and limits downloads to manifest entries', async () => {
  const tmp=await fsp.mkdtemp(path.join(os.tmpdir(),'r2-test-'));const dir=path.join(tmp,job);
  await fsp.mkdir(dir);
  try {
    for(const name of names) await fsp.writeFile(path.join(dir,name),name);
    await fsp.writeFile(path.join(dir,'master.m3u8'),`#EXTM3U\n#EXT-X-APP-KEY:fake\n#EXT-X-TARGETDURATION:3\n${names.map(n=>`#EXTINF:2,\n/hls/${job}/${n}`).join('\n')}\n#EXT-X-ENDLIST\n`);
    const first=[];
    await assert.rejects(runR2Upload(dir,names,()=>{},{config:{...config,concurrency:1},client:{upload:async key=>{first.push(key);if(key.endsWith(names[1]))throw Error('mock failure');return 'etag';}}}),/mock failure/);
    assert.equal(first.length,2);
    const resumed=[];
    const result=await runR2Upload(dir,names,()=>{},{config,client:{upload:async key=>{resumed.push(key);return 'etag';}}});
    assert.deepEqual(resumed.sort(),names.slice(1).map(n=>`${job}/${n}`).sort());
    const playlist=await createR2Playlist(dir,{...result,uploads:[...result.uploads].reverse()});
    assert.deepEqual(playlist.split('\n').filter(l=>l.startsWith('/')),names.map(n=>`/r2-hls/${job}/${n}`));
    assert.match(playlist,/#EXT-X-APP-KEY:fake/);
    await assert.rejects(createR2Playlist(dir,{uploads:[result.uploads[0]]}),/missing|incomplete/);
    const reads=[];const client={download:async key=>{reads.push(key);return new Response('PNG');}};
    assert.equal(await (await downloadR2Carrier(dir,names[0],{config,client})).text(),'PNG');
    assert.equal(await downloadR2Carrier(dir,`${job}-seg_99999.png`,{config,client}),null);
    assert.equal(await downloadR2Carrier(dir,names[0],{config:{...config,bucketName:'other-bucket'},client}),null);
    assert.deepEqual(reads,[`${job}/${names[0]}`]);
    assert.equal(validR2Carrier(job,'../secret'),false);
    await fsp.writeFile(path.join(dir,names[0]),'changed');
    const changed=[];
    await runR2Upload(dir,names,()=>{},{config,client:{upload:async key=>{changed.push(key);return 'new-etag';}}});
    assert.deepEqual(changed,[`${job}/${names[0]}`]);
    const manifest=await fsp.readFile(path.join(dir,'r2','upload.json'),'utf8');
    assert.doesNotMatch(manifest,/test-secret|test-access/);
  } finally {await fsp.rm(tmp,{recursive:true,force:true});}
});
