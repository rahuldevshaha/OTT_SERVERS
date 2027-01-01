import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID,createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {once} from 'node:events';
import express from 'express';
import {createMainController} from '../src/controllers/main.controller.js';
import {installXLogin} from '../src/services/x/auth.js';
import {createXApi,xVideoUrl,processing} from '../src/services/x/api.js';

const id='1895000000000000001',key='7_'+id;
const cdn='https://video.twimg.com/ext_tw_video/123/vid/demo.mp4?sig=private-test';
const fake=Buffer.concat([Buffer.from([0,0,0,24]),Buffer.from('ftypisom0000')]);
const json=data=>Response.json({data});
const fixtureEnv={X_ENABLED:'true',X_CLIENT_ID:'test-app',X_CLIENT_SECRET:'test-secret-only'};
async function listen(t,app){
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections(); server.close();});
  const base='http://127.0.0.1:'+server.address().port;
  const get=(path,opts)=>fetch(base+path,{redirect:'manual',...opts});
  const post=(path,body)=>get(path,{method:'POST',headers:{Origin:base},body});
  async function start(){
    const r=await post('/auth/x/connect');
    assert.equal(r.status,303);
    const location=new URL(r.headers.get('location'));
    assert.equal(location.origin,'https://x.com');
    const q=location.searchParams;
    assert.equal(q.get('redirect_uri'),base+'/auth/x/callback');
    assert.equal(q.get('code_challenge_method'),'S256');
    assert.doesNotMatch(q.get('scope'),/tweet.write/);
    assert.doesNotMatch(location.href,/test-secret/);
    return {q,cookie:r.headers.get('set-cookie').split(';')[0],
      path:'/auth/x/callback?code=fixture&state='+q.get('state')};
  }
  async function login(){
    const {path,cookie,q}=await start();
    const r=await get(path,{headers:{cookie}});
    assert.equal(r.headers.get('location'),'/?x_login=ok');
    return q;
  }
  return {base,get,post,start,login};
}

async function temp(t){
  const root=await mkdtemp(join(tmpdir(),'framevault-x-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  return root;
}

async function fixture(t,env={},args={}){
  const root=await temp(t),orig=process.env;
  process.env={...orig,PROJECT_ROOT:root};
  for(const name of Object.keys(process.env))if(name.endsWith('_ENABLED'))process.env[name]='false';
  t.after(()=>{process.env=orig;});
  const app=express();
  const calls=[],chunks=[],ranges=[];
  let clock=Date.now(),checks=0;
  const now=()=>clock, advance=ms=>clock+=ms;
  const request=async(url,opts)=>{
    const u=new URL(url);
    calls.push(u.pathname+u.search);
    if(u.origin!=='https://api.x.com'||opts.redirect!=='error')throw Error('unexpected origin');
    if(u.pathname==='/2/oauth2/token')return Response.json({access_token:'test-oauth',refresh_token:'test-refresh',expires_in:7200});
    if(opts.headers.Authorization!=='Bearer test-oauth')throw Error('missing user token');
    switch(u.pathname){
      case '/2/users/me':return json({id:args.owner||'919',username:'demo'});
      case '/2/media/upload/initialize':
        if(args.failure)return Response.json({detail:'test-oauth test-refresh'}, {status:args.failure});
        return json({id,media_key:key,expires_after_secs:3600});
      case '/2/media/upload/'+id+'/append':
        chunks.push(JSON.parse(opts.body));return json({expires_at:5000});
      case '/2/media/upload/'+id+'/finalize':
        return json({id,media_key:key,processing_info:{state:'pending',check_after_secs:args.time??2}});
      case '/2/media/upload':
        checks++;
        if(u.searchParams.get('media_id')!==id||u.searchParams.get('command')!=='STATUS')throw Error('bad media ID');
        return json({id,media_key:key,processing_info:{state:args.state||'succeeded',check_after_secs:2}});
      case '/2/media/library':
        if(args.libraryFailure)throw Error('test-secret-only');
        return json({media_key:key});
      case '/2/media/'+key:
        return json({media_key:key,type:'video',variants:args.noMP4?[]:[
          {content_type:'video/mp4',bit_rate:1000,url:'https://bad.example/clip.mp4'},
          {content_type:'video/mp4',bit_rate:1,url:'https://video.twimg.com/low.mp4'},
          {content_type:'video/mp4',bit_rate:999,url:cdn}
        ]});
      default:throw Error('Unexpected API request');
    }
  };
  const fetchMedia=async(url,{headers})=>{
    ranges.push({url,headers});
    if(args.redirect)return new Response(null,{status:302,headers:{location:'http://127.0.0.1:9/forbidden'}});
    if(args.stale&&ranges.length===1)return new Response(null,{status:403});
    return new Response('abc',{status:206,headers:{'content-type':'video/mp4','content-range':'bytes 2-4/7','content-length':'3'}});
  };
  createMainController(app,{xDependencies:{env:{...fixtureEnv,...env},request,fetchMedia,wait:async ms=>advance(ms),now}});
  const http=await listen(t,app);
  async function upload(bytes=fake,workflow='x',job=randomUUID(),name='test.mp4'){
    const form=new FormData();
    form.append('jobId',job);
    form.append('video',new Blob([bytes],{type:'video/mp4'}),name);
    const res=await http.post('/upload?workflow='+workflow,form);
    return {res,job,dir:join(root,'outputs',job),endpoint:'/api/x/'+job};
  }
  return {...http,root,calls,chunks,ranges,advance,upload,get checks(){return checks;}};
}

test('disabled X has no upload/auth activity and leaves standard and Facebook options alone',async t=>{
  const f=await fixture(t,{X_ENABLED:'false'});
  assert.deepEqual(await (await f.get('/api/x/options')).json(),{enabled:false});
  assert.equal((await f.post('/auth/x/connect')).status,404);
  assert.equal((await f.upload()).res.status,404);
  assert.equal((await f.get('/api/facebook-direct/options')).status,200);
  assert.equal((await f.post('/upload?workflow=standard',new FormData())).status,400);
  assert.equal(f.calls.length,0);
});

test('OAuth state is one-use, bound to the initiating browser, and cross-origin mutations are rejected',async t=>{
  const f=await fixture(t);
  assert.equal((await f.get('/auth/x/connect',{method:'POST',headers:{Origin:'https://outside.invalid'}})).status,403);
  assert.equal((await f.get('/upload?workflow=x',{method:'POST',headers:{'Sec-Fetch-Site':'cross-site'}})).status,403);
  assert.equal((await f.upload()).res.status,422);
  const {path,cookie}=await f.start();
  assert.equal((await f.get(path)).headers.get('location'),'/?x_login=state');
  assert.equal(f.calls.length,0);
  assert.equal((await f.get(path,{headers:{cookie}})).headers.get('location'),'/?x_login=ok');
  assert.equal((await f.get(path,{headers:{cookie}})).headers.get('location'),'/?x_login=state');
  const options=await (await f.get('/api/x/options')).text();
  assert.equal(JSON.parse(options).name,'demo');
  assert.doesNotMatch(options,/test-oauth|test-secret|test-refresh/);
  assert.equal((await f.post('/auth/x/disconnect')).status,204);
  assert.equal((await f.upload()).res.status,422);
});

test('PKCE, encrypted persistence and one refresh for concurrent callers including rotated refresh tokens',async t=>{
  const root=await temp(t),requests=[];
  let time=Date.now();
  const request=async(url,opts)=>{
    if(url.endsWith('/users/me'))return json({id:'42',username:'tester'});
    requests.push(opts);
    return Response.json({access_token:'fake-access-'+requests.length,refresh_token:'fake-refresh-'+requests.length,expires_in:90});
  };
  const install=app=>installXLogin(app,{root,env:fixtureEnv,enabled:true,saveLibrary:false,request,now:()=>time});
  const app=express();const auth=install(app);
  const q=await (await listen(t,app)).login();
  assert.equal(q.get('code_challenge'),createHash('sha256').update(requests[0].body.get('code_verifier')).digest('base64url'));
  assert.equal(requests[0].headers.Authorization,'Basic '+Buffer.from('test-app:test-secret-only').toString('base64'));
  assert.equal(await auth.access(),'fake-access-1');
  time+=91000;
  assert.deepEqual(await Promise.all([auth.access(),auth.access()]),['fake-access-2','fake-access-2']);
  assert.equal(requests.length,2);
  assert.equal(requests[1].body.get('refresh_token'),'fake-refresh-1');
  assert.doesNotMatch(await readFile(join(root,'.private','x','login.enc'),'utf8'),/fake-access|fake-refresh/);
  const restarted=install(express());
  assert.equal(await restarted.access('fake-access-2'),'fake-access-3');
  assert.equal(requests[2].body.get('refresh_token'),'fake-refresh-2');
});

test('chunked upload preserves original bytes and full precision IDs and never publishes a post',async t=>{
  const f=await fixture(t,{X_SAVE_TO_LIBRARY:'true'});
  const q=await f.login();
  assert.match(q.get('scope'),/media.library.write/);
  const bytes=Buffer.concat([fake,Buffer.alloc(4000002,88)]);
  const {res,dir,job,endpoint}=await f.upload(bytes);
  const reply=await res.json();
  assert.equal(reply.xPlayable,true);
  assert.equal(reply.xLibrary,'saved');
  assert.equal(f.checks,1);
  assert.deepEqual(f.chunks.map(c=>c.segment_index),[0,1]);
  assert.deepEqual(Buffer.concat(f.chunks.map(c=>Buffer.from(c.media,'base64'))),bytes);
  const saved=await readFile(join(dir,'x','upload.json'),'utf8');
  assert.equal(JSON.parse(saved).id,id);
  assert.deepEqual((await readdir(dir)).sort(),['job.json','x']);
  const before=f.calls.length;
  const videos=await (await f.get('/api/videos')).text();
  const source=await (await f.get(endpoint+'/source')).text();
  const state=await (await f.get(endpoint+'/status')).text();
  assert.equal(JSON.parse(state).xState,'ready');
  assert.equal(JSON.parse(videos).videos[0].localReady,false);
  assert.equal(JSON.parse(source).url,endpoint+'/video.mp4');
  assert.doesNotMatch(videos+source+state+saved,/private-test|video\.twimg|test-oauth|test-refresh|test-secret/);
  assert.equal(f.calls.length,before);
  assert.equal((await f.upload(fake,'x',job)).res.status,409);
  assert.equal((await f.upload(fake,'x-both',job)).res.status,409);
  assert.equal(f.calls.some(c=>c.includes('/tweets')),false);
  assert.equal(f.calls.filter(c=>c==='/2/media/library').length,1);
  assert.equal((await (await f.get('/api/progress/'+job)).json()).percent,100);
});

test('X streams a validated high bitrate variant and renews on a rejected range with no browser credentials',async t=>{
  const f=await fixture(t,{},{stale:true});
  await f.login();
  const {endpoint}=await f.upload();
  const url=endpoint+'/video.mp4';
  assert.equal((await f.get(url,{headers:{Range:'bytes=0-3,8-9'}})).status,416);
  const r=await f.get(url,{headers:{Range:'bytes=2-4',Cookie:'private',Authorization:'Bearer example'}});
  assert.equal(r.status,206);
  assert.equal(r.headers.get('content-range'),'bytes 2-4/7');
  assert.equal(await r.text(),'abc');
  assert.equal(f.ranges.length,2);
  for(const req of f.ranges){
    assert.equal(req.url,cdn);
    assert.deepEqual(req.headers,{'Accept-Encoding':'identity',Range:'bytes=2-4'});
  }
  await f.post('/auth/x/disconnect');
  assert.equal((await f.get(url)).status,404);
});

test('non-X redirects, credential URLs and invalid media responses are rejected',async t=>{
  for(const val of ['https://video.twimg.com.evil.test/m','http://video.twimg.com/file','https://me@video.twimg.com/file',
    'https://video.twimg.com:8080/file','https://video.twimg.com/file?access_token=x'])
    assert.throws(()=>xVideoUrl(val));
  const f=await fixture(t,{},{redirect:true});
  await f.login();
  const {endpoint}=await f.upload();
  const r=await f.get(endpoint+'/video.mp4');
  assert.equal(r.status,502);
  assert.doesNotMatch(await r.text(),/private-test|127.0.0.1/);
  assert.equal(f.ranges.length,1);
  assert.throws(()=>processing({id:'2',processing_info:{state:'succeeded'}},{id},1));
  assert.throws(()=>processing({id},{id},1));
  assert.equal(processing({id},{id},1,true).state,'succeeded');
});

test('pending upload survives the initial poll budget, observes check_after_secs, then expires',async t=>{
  const f=await fixture(t,{},{time:100});
  await f.login();
  const {endpoint,res}=await f.upload();
  assert.equal((await res.json()).xState,'pending');
  assert.equal((await (await f.post(endpoint+'/check')).json()).xState,'pending');
  assert.equal(f.checks,0);
  f.advance(100001);
  assert.equal((await (await f.post(endpoint+'/check')).json()).xState,'ready');
  assert.equal(f.checks,1);
  f.advance(3600000);
  assert.equal((await (await f.get(endpoint+'/status')).json()).xState,'expired');
  assert.equal((await f.get(endpoint+'/source')).status,404);
});

test('unsupported input, X API billing error and provider text never enter public error details',async t=>{
  const f=await fixture(t,{X_MAX_MB:'1'},{failure:402});
  await f.login();
  assert.equal((await f.upload(Buffer.alloc(15))).res.status,400);
  assert.equal((await f.upload(fake,'x',randomUUID(),'example.mov')).res.status,400);
  assert.equal((await f.upload(Buffer.alloc(1048577))).res.status,413);
  assert.equal(f.calls.length,2);
  const failed=await f.upload();
  assert.equal(failed.res.status,402);
  const text=await failed.res.text();
  assert.match(text,/credits/);
  assert.doesNotMatch(text,/test-oauth|test-refresh/);
});

test('a missing MP4 and a library save timeout preserve acceptance without false playback or duplicate writes',async t=>{
  const f=await fixture(t,{X_SAVE_TO_LIBRARY:'true'},{noMP4:true,libraryFailure:true});
  await f.login();
  const {res,endpoint}=await f.upload();
  const reply=await res.json();
  assert.equal(reply.xLibrary,'unconfirmed');
  assert.equal(reply.xState,'unavailable');
  assert.equal(reply.xPlayable,false);
  f.advance(20000);
  await f.post(endpoint+'/check');
  assert.equal(f.calls.filter(c=>c==='/2/media/library').length,1);
});

test('processing failure blocks playback',async t=>{
  const f=await fixture(t,{},{state:'failed'});
  await f.login();
  const {res,endpoint}=await f.upload();
  assert.equal(res.status,422);
  assert.equal((await (await f.get(endpoint+'/status')).json()).xState,'failed');
  assert.equal((await f.get(endpoint+'/source')).status,404);
});

test('one 401 refresh retry per request with a fixed API host',async t=>{
  const tokens=[],hits=[];
  const api=createXApi({auth:{owner:()=> '42',access:async old=>{tokens.push(old);return old?'second':'first';}},
    request:async(url,opts)=>{
      hits.push([url,opts.headers.Authorization]);
      return hits.length===1?new Response(null,{status:401}):json({id,processing_info:{state:'succeeded'}});
    }});
  assert.equal((await api.check({owner:'42',id})).state,'succeeded');
  assert.deepEqual(tokens,[undefined,'first']);
  assert.equal(hits[1][1],'Bearer second');
  assert.ok(hits.every(([url])=>url.startsWith('https://api.x.com/2/media/')));
});

test('real FFmpeg combined workflow retains HLS when X succeeds or fails, and Standard skips X',async t=>{
  const args={},f=await fixture(t,{},args);
  await f.login();
  const path=join(f.root,'short.mp4');
  const ff=process.env.FFMPEG_PATH||(existsSync('bin/ffmpeg.exe')?join(process.cwd(),'bin','ffmpeg.exe'):'ffmpeg');
  process.env.FFMPEG_PATH=ff;
  execFileSync(ff,['-hide_banner','-loglevel','error','-f','lavfi','-i',
    'color=c=blue:s=160x90:r=10','-t','1','-an','-c:v','libx264','-pix_fmt','yuv420p',path]);
  const bytes=await readFile(path);
  const combined=await f.upload(bytes,'x-both');
  assert.equal(combined.res.status,200);
  assert.deepEqual(Buffer.from(f.chunks[0].media,'base64'),bytes);
  args.failure=403;
  const rejected=await f.upload(bytes,'x-both');
  assert.equal(rejected.res.status,200);
  const count=f.calls.length;
  const standard=await f.upload(bytes,'standard');
  assert.equal(standard.res.status,200);
  const {videos}=await (await f.get('/api/videos')).json();
  assert.equal(f.calls.length,count);
  assert.equal(videos.find(v=>v.id===combined.job).xPlayable,true);
  assert.match(videos.find(v=>v.id===rejected.job).xError,/403/);
  assert.equal(videos.length,3);
  assert.ok(videos.every(v=>v.localReady));
  for(const {dir} of [combined,rejected,standard])assert.match(await readFile(join(dir,'master.m3u8'),'utf8'),/#EXTM3U/);
});

test('a different connected account cannot reuse an earlier cached X playback URL',async t=>{
  const args={},f=await fixture(t,{},args);
  await f.login();
  const {endpoint}=await f.upload();
  assert.equal((await f.get(endpoint+'/source')).status,200);
  args.owner='1009';
  await f.login();
  assert.equal((await (await f.get(endpoint+'/status')).json()).xState,'account');
  assert.equal((await f.get(endpoint+'/source')).status,404);
  assert.equal((await f.get(endpoint+'/video.mp4')).status,404);
  assert.equal((await f.post(endpoint+'/check')).status,403);
  assert.equal(f.ranges.length,0);
});

test('in-progress X work is bounded, manual checks coalesce and the card can become playable later',async t=>{
  const args={state:'in_progress'},f=await fixture(t,{},args);
  await f.login();
  const {res,endpoint}=await f.upload();
  assert.equal((await res.json()).xState,'in_progress');
  assert.equal(f.checks,10);
  f.advance(10000);
  args.state='succeeded';
  const checks=await Promise.all([f.post(endpoint+'/check'),f.post(endpoint+'/check')]);
  for(const response of checks)assert.equal((await response.json()).xState,'ready');
  assert.equal(f.checks,11);
});
