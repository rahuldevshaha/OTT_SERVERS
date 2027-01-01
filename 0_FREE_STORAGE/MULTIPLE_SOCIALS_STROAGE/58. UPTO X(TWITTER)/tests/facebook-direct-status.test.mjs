import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {once} from 'node:events';
import express from 'express';
import {libraryDirectStatus,sourceFor,installDirect} from '../src/services/facebook-direct.service.js';
import {directRecord,recordAccepted,saveReference,watchReference} from '../src/services/facebook-direct-record.service.js';

const source='https://test.fbcdn.net/video.mp4?sig=keep-private';
const info={page:'123',videoId:'200',published:true,uploadedAt:'2026-01-01T00:00:00Z'};
const env={FACEBOOK_DIRECT_PAGE_ID:'123',FACEBOOK_DIRECT_PAGE_ACCESS_TOKEN:'test-credential',FACEBOOK_DIRECT_ENABLED:'false'};
const graph=data=>({get:async()=>({status:200,data})});
const ready={video_status:'ready',processing_progress:100,processing_phase:{status:'complete'},publishing_phase:{status:'complete'}};
async function job(t,videoId){
  const root=await mkdtemp(join(tmpdir(),'fb-direct-status-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const id=randomUUID(),dir=join(root,id);
  const record=await recordAccepted(dir,{...info,videoId});
  return {root,dir,id,record};
}

test('a preview URL, missing status or incomplete step cannot enable Direct playback',async()=>{
  for(const status of [undefined,{}, {video_status:'processing'}, {video_status:'unknown'},
    {...ready,processing_progress:99}, {...ready,processing_phase:{status:'in_progress'}},
    {...ready,uploading_phase:{status:'not_started'}}, {...ready,publishing_phase:{status:'pending'}}]){
    assert.deepEqual(await sourceFor(info,env,graph({status,source})),{pending:true});
  }
  assert.deepEqual(await sourceFor(info,env,graph({status:ready})),{pending:true});
  assert.deepEqual(await sourceFor(info,env,graph({status:ready,source})),{url:source});
  const unpublished={...ready,publishing_phase:{status:'not_started'}};
  assert.deepEqual(await sourceFor({...info,published:false},env,graph({status:unpublished,source})),{url:source});
});

test('the separate Graph request path also requires a ready status before resolving a source',async()=>{
  for (const done of [false,true]){
    const calls=[];
    const http={get:async(_url,{params:{fields}})=>{
      calls.push(fields);
      if(fields==='status,source')return {status:400,data:{error:{code:100}}};
      if(fields==='status')return {status:200,data:{status:done?ready:{video_status:'processing'}}};
      return {status:200,data:{source}};
    }};
    assert.deepEqual(await sourceFor(info,env,http),done?{url:source}:{pending:true});
    assert.deepEqual(calls,done?['status,source','status','source']:['status,source','status']);
  }
});

test('a saved template needs confirmation after restart, and a blocked job cannot enable a different video',async t=>{
  const a=await job(t,'301'),b=await job(t,'302');
  await saveReference(a.dir,a.record,source);
  await saveReference(b.dir,b.record,source);
  assert.deepEqual(await libraryDirectStatus(a.dir,{env}),{directUploaded:true,directState:'checking',directPlayable:false});
  let checks=0;
  const http={get:async()=>{ checks++;await delay(25);return {status:200,data:{status:ready,source}}; }};
  const answers=await Promise.all([1,2,3].map(()=>libraryDirectStatus(a.dir,{env,http,check:true})));
  for (const result of answers) assert.deepEqual(result,{directUploaded:true,directState:'ready',directPlayable:true});
  assert.equal(checks,1);
  assert.equal((await libraryDirectStatus(a.dir,{env})).directPlayable,true);
  assert.equal((await libraryDirectStatus(b.dir,{env})).directPlayable,false);
  assert.equal((await libraryDirectStatus(a.dir,{env:{...env,FACEBOOK_DIRECT_PLAY_ENABLED:'false'}})).directPlayable,false);
  assert.equal((await libraryDirectStatus(a.dir,{env:{...env,FACEBOOK_DIRECT_PAGE_ID:'999'}})).directPlayable,false);
  const result=await libraryDirectStatus(b.dir,{env,http:graph({status:{video_status:'error'},source}),check:true});
  assert.deepEqual(result,{directUploaded:true,directState:'failed',directPlayable:false});
});

test('pending checks share the existing background watcher without downloading a preview',async t=>{
  const {dir,record}=await job(t,'303');
  let release;
  const first=new Promise(resolve=>{release=resolve;});
  const waiting=watchReference(dir,record,()=>first);
  const http={get:()=>assert.fail('unexpected duplicate Graph request')};
  const result=await libraryDirectStatus(dir,{env,http,check:true});
  assert.deepEqual(result,{directUploaded:true,directState:'processing',directPlayable:false});
  assert.equal((await directRecord(dir)).streamUrl,'');
  release({url:source});
  await waiting;
});

test('status endpoint ignores client URLs and exposes only readiness fields',async t=>{
  const {root,id}=await job(t,'304');
  const app=express();
  const old=process.env;
  process.env={...old,...env,FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS:'false',FACEBOOK_DIRECT_PLAY_ENABLED:'true',FACEBOOK_DIRECT_PAGE_ID:'999'};
  try {
    installDirect(app,root,root,()=>{},()=>{});
    const server=app.listen(0,'127.0.0.1');
    t.after(()=>{server.closeAllConnections();server.close()});
    await once(server,'listening');
    const url='http://127.0.0.1:'+server.address().port+'/api/facebook-direct/';
    const response=await fetch(url+id+'/status?ready=true&url='+encodeURIComponent(source));
    assert.match(response.headers.get('cache-control'),/no-store/);
    assert.deepEqual(await response.json(),{directUploaded:true,directPlayable:false,directState:'unavailable'});
    assert.equal((await fetch(url+randomUUID()+'/status')).status,404);
    assert.equal((await fetch(url+'bad-id/status')).status,404);
  } finally {process.env=old;}
});
