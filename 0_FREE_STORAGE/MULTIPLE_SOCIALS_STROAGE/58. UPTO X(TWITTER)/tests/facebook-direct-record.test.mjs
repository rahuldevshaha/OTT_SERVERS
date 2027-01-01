import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, writeFile, rm, readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {sourceFor} from '../src/services/facebook-direct.service.js';
import {directRecord,recordAccepted,saveReference,referenceUrl,watchReference} from '../src/services/facebook-direct-record.service.js';
import {inspectDirectInput} from '../src/services/facebook-direct-probe.service.js';

const info = {page:'12',videoId:'34',published:true,uploadedAt:'2026-01-01T00:00:00.000Z'};
const env={FACEBOOK_DIRECT_PAGE_ID:'12',FACEBOOK_DIRECT_PAGE_ACCESS_TOKEN:'only-for-testing'};
const path='https://scontent.example.fbcdn.net/o1/video/Media%20File.mp4';
const template='https://scontent.example.fbcdn.net/o1/video/{SIGNED_TOKEN}.mp4';
const source=path+'?tag=preview&oe=expiry&oh=private&opaque=never-write-me#secret';
const fake=body=>sourceFor(info,env,{get:async()=>({status:200,data:body})});
async function folder(t) {
  const dir=await mkdtemp(join(tmpdir(),'facebook-direct-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}

test('reference keeps the CDN directory and masks the filename, query and fragment',async t=>{
  const dir=await folder(t);
  const saved=await recordAccepted(dir,{...info,access_token:'private'},async()=>({url:source}));
  assert.equal(saved.streamUrl,template);
  assert.equal(saved.urlStructure,'https://{domain}/{path}?{temporary_signed_query}');
  assert.deepEqual(Object.keys(saved),['page','videoId','published','streamUrl','urlStructure','uploadedAt']);
  assert.deepEqual(await directRecord(dir),saved);
  assert.deepEqual(await readdir(join(dir,'facebook-direct')),['upload.json']);
  const raw=await readFile(join(dir,'facebook-direct','upload.json'),'utf8');
  assert.doesNotMatch(raw,/Media|File|private|expiry|never-write-me|secret|tag=|preview/);
  for(const u of ['http://s.fbcdn.net/video','https://s.fbcdn.net@evil.example/file','https://a.fbcdn.net/path?Access_Token=x',
      'https://s.fbcdn.net/path?appsecret_proof=secret','https://a.fbcdn.net/path%3Ftoken%3Dsecret','https://s.fbcdn.net/token=secret']){
    assert.throws(()=>referenceUrl(u));
  }
});

test('the reference masks rotating filenames and keeps the literal placeholder',()=>{
  const base='https://scontent.fdac165-1.fna.fbcdn.net/o1/v/t2/f2/m366/';
  const expected=base+'{SIGNED_TOKEN}.mp4';
  for(const name of ['AQO-example.mp4?oe=expiry&oh=signature#fragment','another.MP4','opaque','part%2Fencoded.mp4','filename.mp4/','{SIGNED_TOKEN}.mp4']) {
    assert.equal(referenceUrl(base+name),expected);
  }
  assert.equal(referenceUrl(base+'a%20b/video.mp4'),base+'a%20b/{SIGNED_TOKEN}.mp4');
  assert.throws(()=>referenceUrl('https://example.fbcdn.net/'));
});

test('playing a v55 record replaces only the stored filename and preserves the rest',async t=>{
  const dir=await folder(t);
  const original={...await recordAccepted(dir,info),streamUrl:path};
  await writeFile(join(dir,'facebook-direct','upload.json'),JSON.stringify(original));
  await saveReference(dir,original,source);
  assert.deepEqual(await directRecord(dir),{...original,streamUrl:template});
});

test('a processing preview is never treated as the final MP4',async()=>{
  for(const status of [{video_status:'processing'},{video_status:'UPLOADING'},
      {video_status:'ready',processing_phase:{status:'in_progress'}}]) {
    assert.deepEqual(await fake({status,source}),{pending:true});
  }
  await assert.rejects(fake({status:{processing_phase:{status:'error'}},source}),/processing failed/);
  assert.deepEqual(await fake({status:{video_status:'ready',processing_phase:{status:'complete'}},source}),{url:source});
  await assert.rejects(fake({status:{video_status:'ready'},source:'https://s.fbcdn.net/only-for-testing.mp4'}),/Unexpected/);
});

test('background checks resume by video ID, coalesce and fill a delayed reference without playback',async t=>{
  const dir=await folder(t);
  const pending=await recordAccepted(dir,info);
  assert.equal(pending.streamUrl,'');
  let count=0;
  const check=async()=>++count===1?{pending:true}:{url:source};
  let delays=0;
  const task=watchReference(dir,pending,check,{delay:async()=>{delays++}});
  assert.equal(watchReference(dir,pending,check),task);
  const saved=await task;
  assert.equal(delays,1);
  assert.equal(count,2);
  assert.equal(saved.streamUrl,template);
  assert.deepEqual(await directRecord(dir),saved);
  assert.equal(watchReference(dir,saved,check),undefined);
});

test('a failed lookup leaves the accepted job intact and does not change publication settings',async t=>{
  const dir=await folder(t);
  const pending=await recordAccepted(dir,{...info,published:false});
  let calls=0;
  await watchReference(dir,pending,async()=>{calls++;throw Error('confidential');},{delay:async()=>{}});
  assert.equal(calls,3);
  assert.deepEqual(await directRecord(dir),pending);
  await saveReference(dir,pending,source);
  const saved=await directRecord(dir);
  assert.equal(saved.published,false);
  assert.equal(saved.uploadedAt,info.uploadedAt);
  assert.equal(saved.streamUrl,template);
});

test('refreshes a legacy record in place and ignores a stale response for a replaced video',async t=>{
  const dir=await folder(t);
  await recordAccepted(dir,info);
  await writeFile(join(dir,'facebook-direct','upload.json'),JSON.stringify(info));
  await saveReference(dir,info,source);
  assert.equal((await directRecord(dir)).streamUrl,template);
  await saveReference(dir,info,'https://cdn.fbcdn.net/new.mp4?sig=private');
  assert.equal((await directRecord(dir)).streamUrl,'https://cdn.fbcdn.net/{SIGNED_TOKEN}.mp4');
  const replacement=await recordAccepted(dir,{...info,videoId:'56'});
  await saveReference(dir,info,source);
  assert.deepEqual(await directRecord(dir),replacement);
});

test('missing ffprobe does not prevent an MP4 upload',async t=>{
  const dir=await folder(t);
  assert.equal(await inspectDirectInput(join(dir,'missing'),{FFPROBE_PATH:join(dir,'missing-tool')}),null);
});
