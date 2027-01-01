import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {directConfigError,sendDirect} from '../src/services/facebook-direct.service.js';

const base={
  FACEBOOK_DIRECT_ENABLED:'true', FACEBOOK_DIRECT_PAGE_ID:'123',
  FACEBOOK_DIRECT_PAGE_ACCESS_TOKEN:'test-token', FACEBOOK_DIRECT_UPLOAD_MODE:'resumable',
  FACEBOOK_DIRECT_TRANSFER_RETRIES:'0', FACEBOOK_DIRECT_TARGETING_JSON:'{"age_min":18}'
};
const bytes=Buffer.concat([Buffer.from('000000146674797069736f6d','hex'),Buffer.from([0,1,2,255,0,13,10,22])]);
const response=data=>({status:200,data});
const windowAt=(start,end)=>({start_offset:String(start),end_offset:String(end)});
const start=response({upload_session_id:'9876543210987654321',video_id:'456',...windowAt(0,8)});
const done=response(windowAt(bytes.length,bytes.length));
const finish=response({success:true});
const tooLarge={status:413,data:'Error page with a private URL'};
async function setup(t,replies,options={}) {
  const dir=await mkdtemp(join(tmpdir(),'mp4-upload-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file={path:join(dir,'source'),size:bytes.length,originalname:'video.mp4'};
  await writeFile(file.path,bytes);
  const sent=[], progress=[];
  const http={post:async(url,form,config)=>{
    const chunks=[];
    await new Promise((resolve,reject)=>{
      form.on('data',part=>chunks.push(Buffer.from(part)));
      form.on('error',reject);form.on('end',resolve);form.resume();
    });
    const buf=Buffer.concat(chunks);
    const data=await new Response(buf,{headers:form.getHeaders()}).formData();
    sent.push({url,data,config,length:buf.length});
    const reply=replies[sent.length-1];
    if(reply instanceof Error)throw reply;
    return reply;
  }};
  const run=()=>sendDirect(file,dir,p=>progress.push(p),{...base,...options},http);
  const phases=()=>sent.map(s=>s.data.get('upload_phase')||'single');
  return {dir,run,sent,progress,phases};
}
async function readPart(request) {
  return Buffer.from(await request.data.get('video_file_chunk').arrayBuffer());
}

test('413 on a single POST switches once to a Page session with the complete MP4 and one finish',async t=>{
  const {dir,sent,progress,phases,run}=await setup(t,[tooLarge,start,response(windowAt(8,13)),response(windowAt(13,20)),done,finish],{FACEBOOK_DIRECT_UPLOAD_MODE:'auto',FACEBOOK_DIRECT_PUBLISH:'true'});
  const info=await run();
  assert.equal(info.videoId,'456');
  assert.deepEqual(phases(),['single','start','transfer','transfer','transfer','finish']);
  assert.equal(sent[1].data.get('file_size'),'20');
  for(const {url,config,length,data} of sent) {
    assert.equal(url,'https://graph-video.facebook.com/v27.0/123/videos');
    assert.equal(config.headers.Authorization,'Bearer test-token');
    assert.equal(config.headers['Content-Length'],length);
    assert.equal(config.maxRedirects,0);
    assert.equal(data.has('access_token'),false);
  }
  for(const {data} of sent.slice(2))assert.equal(data.get('upload_session_id'),'9876543210987654321');
  assert.deepEqual(sent.slice(2,5).map(s=>s.data.get('start_offset')),['0','8','13']);
  assert.deepEqual(Buffer.concat(await Promise.all(sent.slice(2,5).map(readPart))),bytes);
  assert.equal(sent[5].data.get('published'),'true');
  assert.equal(sent[5].data.get('targeting'),'{"age_min":18}');
  assert.equal(progress.at(-1),100);
  assert.deepEqual(progress,[...progress].sort((a,b)=>a-b));
  const saved=JSON.parse(await readFile(join(dir,'facebook-direct','upload.json'),'utf8'));
  assert.deepEqual(saved,info);
  assert.deepEqual(Object.keys(saved).sort(),['page','published','streamUrl','uploadedAt','urlStructure','videoId']);
  assert.deepEqual((await readdir(dir)).sort(),['facebook-direct','source']);
});

test('only a transient range is retried, replaying exactly those bytes',async t=>{
  const {sent,phases,run}=await setup(t,[start,{status:503},response(windowAt(8,20)),done,finish],{FACEBOOK_DIRECT_TRANSFER_RETRIES:'1'});
  await run();
  assert.deepEqual(phases(),['start','transfer','transfer','transfer','finish']);
  assert.deepEqual(await readPart(sent[1]),await readPart(sent[2]));
  assert.equal(sent[4].data.get('published'),'false');
});

test('an offset correction after a lost acknowledgement must match the exact next byte',async t=>{
  const correct={status:400,data:{error:{error_subcode:1363037,error_data:windowAt(8,20)}}};
  const {sent,phases,run}=await setup(t,[start,correct,done,finish]);
  await run();
  assert.deepEqual(phases(),['start','transfer','transfer','finish']);
  assert.deepEqual(await readPart(sent[2]),bytes.subarray(8));
});

for (const [name,replies,mode,match] of [
  ['single mode keeps the actual 413',[tooLarge],'single',/413/],
  ['non-413 responses never trigger fallback',[{status:400,data:{error:{code:190}}}],'auto',/Graph 190/],
  ['lost single response never triggers fallback',[new Error('private URL')],'auto',/interrupted/],
  ['a session 413 is final',[start,tooLarge], 'resumable',/413/],
  ['invalid start ID',[response({video_id:'456',...windowAt(0,8)})],'resumable',/session/],
  ['wrong start offset',[start,response(windowAt(10,20))],'resumable',/offsets/],
  ['early completion',[start,response(windowAt(8,8))],'resumable',/offsets/],
  ['no progress',[start,response(windowAt(0,8))],'resumable',/offsets/],
  ['out of bounds',[start,response(windowAt(8,21))],'resumable',/offsets/],
  ['missing offsets',[start,response({})],'resumable',/offsets/],
  ['finish failure',[start,response(windowAt(8,20)),done,response({success:false})],'resumable',/finish/],
  ['lost finish response',[start,response(windowAt(8,20)),done,new Error('private URL')],'resumable',/interrupted/]
]){
  test(name+' leaves no playable record or false success',async t=>{
    const {dir,run,sent,progress}=await setup(t,replies,{FACEBOOK_DIRECT_UPLOAD_MODE:mode});
    await assert.rejects(run,e=>{
      assert.match(e.message,match);
      assert.doesNotMatch(e.message,/private URL|test-token/);
      if(e.message.includes('413'))assert.equal(e.status,413);
      return true;
    });
    assert.equal(sent.length,replies.length);
    assert.deepEqual(await readdir(dir),['source']);
    assert.ok(!progress.includes(100));
  });
}

test('invalid transport flags are caught by local checks',()=>{
  for(const field of ['UPLOAD_MODE','TRANSFER_RETRIES','RESUMABLE_THRESHOLD_MB']){
    const key='FACEBOOK_DIRECT_'+field;
    assert.match(directConfigError({...base,[key]:'bad'}),new RegExp(key));
  }
});
