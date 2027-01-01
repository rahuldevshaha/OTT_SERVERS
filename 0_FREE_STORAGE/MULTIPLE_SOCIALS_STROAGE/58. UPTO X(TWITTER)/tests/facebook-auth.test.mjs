import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,readdir,rm,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHmac,randomUUID} from 'node:crypto';
import {once} from 'node:events';
import express from 'express';
import {installFacebookAuth} from '../src/services/facebook/facebook-auth.service.js';
import {sendDirect,sourceFor,directConfigError} from '../src/services/facebook-direct.service.js';
import {uploadFacebook} from '../src/services/facebook/facebook.service.js';
import {encodeRgbPng} from '../src/services/media/embed.service.js';

const scopes=['pages_show_list','pages_read_engagement','pages_manage_posts'];
const secret='only-used-in-the-test-suite';
const proof=t=>createHmac('sha256',secret).update(t).digest('hex');
async function fixture(t, overrides={}, root) {
  if(!root){
    root=await mkdtemp(join(tmpdir(),'studio-auth-'));
    t.after(()=>rm(root,{recursive:true,force:true}));
  }
  const app=express();
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(resolve=>{server.close(resolve);server.closeAllConnections()}));
  const origin='http://127.0.0.1:'+server.address().port;
  const env={FACEBOOK_APP_SECRET:secret,FACEBOOK_APP_ID:'111',FACEBOOK_PAGE_ID:'222',
    FACEBOOK_AUTH_ENABLED:'true',FACEBOOK_AUTH_ORIGIN:origin,FACEBOOK_DIRECT_ENABLED:'true',
    FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS:'true',FACEBOOK_PAGE_ACCESS_TOKEN:'stale-manual',...overrides};
  const meta={calls:[],clock:1799700000000,page:'mock-page-key',target:'222',scopes,tasks:['CREATE_CONTENT']};
  const request=async(input,{headers,redirect})=>{
    const url=new URL(input), path=url.pathname.replace('/v27.0/',''), q=url.searchParams;
    assert.equal(url.origin,'https://graph.facebook.com');
    assert.equal(redirect,'error');
    meta.calls.push(path);
    if(meta.outage)throw Error('private network detail '+meta.page);
    if(path==='oauth/access_token'){
      assert.equal(q.get('client_id'),'111');
      assert.equal(q.get('client_secret'),secret);
      if(q.has('code')){
        assert.equal(q.get('redirect_uri'),origin+'/auth/facebook/callback');
        assert.equal(q.get('code'),'sample');
        return Response.json({access_token:'mock-short'});
      }
      assert.equal(q.get('grant_type'),'fb_exchange_token');
      assert.equal(q.get('fb_exchange_token'),'mock-short');
      return Response.json({access_token:'mock-long'});
    }
    const auth=headers.Authorization.slice(7);
    assert.equal(q.get('appsecret_proof'),proof(auth));
    if(path==='debug_token'){
      assert.equal(auth,'111|'+secret);
      const user=q.get('input_token')==='mock-long';
      if(!user)assert.equal(q.get('input_token'),meta.page);
      return Response.json({data:{is_valid:!meta.revoke,app_id:meta.appId||'111',type:user?'USER':'PAGE',
        scopes:meta.scopes,expires_at:0,data_access_expires_at:meta.until||0,granular_scopes:meta.grants}});
    }
    if(path==='me/accounts'){
      assert.equal(auth,'mock-long');
      if(q.get('after')!=='p2')return Response.json({data:[{id:'999',access_token:'other'}],
        paging:{next:'https://invalid.example/do-not-follow',cursors:{after:'p2'}}});
      return Response.json({data:[{id:meta.target,access_token:meta.page,tasks:meta.tasks}]});
    }
    assert.equal(path,'me');
    assert.equal(auth,meta.page);
    return Response.json({id:meta.me||'222',name:'Demo studio'});
  };
  const manager=installFacebookAuth(app,root,env,{request,now:()=>meta.clock});
  const call=(path,method='GET',headers={})=>fetch(origin+path,{method,redirect:'manual',headers:{Origin:origin,...headers}});
  const status=async(action='status')=>{
    const r=await call('/auth/facebook/'+action,action==='status'?'GET':'POST');
    const s=await r.text();
    assert.equal(r.headers.get('cache-control'),'no-store');
    assert.doesNotMatch(s,/mock-page-key|mock-short|mock-long|stale-manual|only-used-in/);
    return JSON.parse(s);
  };
  async function start(){
    const r=await call('/auth/facebook/connect','POST');
    assert.equal(r.status,303);
    const url=new URL(r.headers.get('location')), cookie=r.headers.get('set-cookie');
    assert.equal(url.origin,'https://www.facebook.com');
    assert.equal(url.searchParams.get('redirect_uri'),origin+'/auth/facebook/callback');
    assert.match(cookie,/HttpOnly/);
    assert.match(cookie,/SameSite=Lax/);
    assert.ok(!url.href.includes(secret));
    return {cookie:cookie.split(';')[0],state:url.searchParams.get('state'),params:url.searchParams};
  }
  async function finish({cookie,state},suffix='&code=sample'){
    const r=await call('/auth/facebook/callback?state='+state+suffix,'GET',{Cookie:cookie});
    assert.equal(r.status,303);
    return r.headers.get('location').split('=')[1].split('#')[0];
  }
  const login=async()=>finish(await start());
  const file=join(root,'.private','facebook','111-222.enc');
  return {call,start,finish,login,meta,env,manager,root,status,file};
}

test('disabled is compatible, enabled requires configured credentials and same origin',async t=>{
  const legacy=await fixture(t,{FACEBOOK_AUTH_ENABLED:'false'});
  assert.deepEqual(await legacy.status(),{enabled:false});
  assert.equal(directConfigError(legacy.env),null);
  const f=await fixture(t,{FACEBOOK_APP_SECRET:''});
  assert.equal((await f.status()).configured,false);
  assert.match(directConfigError(f.env),/FACEBOOK_APP_SECRET/);
  assert.equal((await f.call('/auth/facebook/connect','POST')).status,422);
  for(const path of ['/auth/facebook/connect','/auth/facebook/disconnect','/auth/facebook/check','/upload?workflow=direct']){
    assert.equal((await f.call(path,'POST',{Origin:'https://other.example'})).status,403);
  }
  assert.equal(f.meta.calls.length,0);
});

test('login requires both state and cookie, rejects replay, cancellation and timeout',async t=>{
  const f=await fixture(t);
  const flow=await f.start();
  assert.deepEqual(flow.params.get('scope').split(','),scopes);
  assert.equal(await f.finish({...flow,cookie:'fv_fb_login=wrong'}),'state');
  assert.equal(await f.finish({...flow,state:'invalid'}),'state');
  assert.equal(await f.finish(flow,'&error=access_denied'),'cancelled');
  assert.equal(await f.finish(flow),'state');
  const late=await f.start();
  f.meta.clock+=600001;
  assert.equal(await f.finish(late),'state');
  assert.equal(f.meta.calls.length,0);
  const business=await fixture(t,{FACEBOOK_LOGIN_CONFIG_ID:'457'});
  const {params}=await business.start();
  assert.equal(params.get('config_id'),'457');
  assert.equal(params.has('scope'),false);
});

test('enforces configured app, selected Page, publish tasks, permissions and Page identity',async t=>{
  for(const [bad,reason] of [[{target:'333'},'page'],[{me:'111'},'page'],[{tasks:['ANALYZE']},'permissions'],
    [{scopes:scopes.slice(0,2)},'permissions'],[{appId:'987'},'expired'],
    [{grants:[{scope:'pages_manage_posts',target_ids:['999']}]},'page']]){
    const f=await fixture(t);
    Object.assign(f.meta,bad);
    assert.equal(await f.login(),reason);
    assert.equal((await f.status()).connected,false);
    await assert.rejects(f.manager.access());
    await assert.rejects(readFile(f.file),{code:'ENOENT'});
  }
});

test('one-time exchange, encrypted Page-only storage, restart, force verify and disconnect',async t=>{
  const f=await fixture(t);
  assert.match(directConfigError(f.env),/Connect Facebook/);
  const flow=await f.start();
  assert.equal(await f.finish(flow),'connected');
  assert.equal(await f.finish(flow),'state');
  assert.deepEqual(f.meta.calls,['oauth/access_token','oauth/access_token','debug_token','me/accounts','me/accounts','debug_token','me']);
  assert.equal(directConfigError(f.env),null);
  const sealed=await readFile(f.file);
  assert.equal(sealed.length,44+Buffer.byteLength(f.meta.page));
  assert.ok(!sealed.includes(f.meta.page));
  assert.deepEqual(await readdir(join(f.root,'.private','facebook')),['111-222.enc']);
  const again=await fixture(t,{},f.root);
  const s=await again.status();
  assert.ok(s.connected && s.saved);
  assert.equal(s.name,'Demo studio');
  assert.deepEqual(again.meta.calls,['debug_token','me']);
  assert.equal((await again.manager.access()).token,f.meta.page);
  again.meta.outage=true;
  const offline=await again.status('check');
  assert.equal(offline.state,'unavailable');
  assert.ok(offline.saved);
  again.meta.outage=false;
  assert.equal((await again.status('check')).connected,true);
  const pending=await again.start();
  assert.equal((await again.status('disconnect')).saved,false);
  assert.equal(await again.finish(pending),'state');
  await assert.rejects(readFile(f.file),{code:'ENOENT'});
  await assert.rejects(again.manager.access(),/Connect Facebook/);
  assert.equal((await again.call('/api/facebook-direct/123/video.mp4')).status,401);
  assert.equal((await again.call('/facebook-ts/123/one.ts')).status,401);
});

test('tampered credentials, revocation and access deadlines never fall back to an env token',async t=>{
  const f=await fixture(t);
  f.meta.until=f.meta.clock/1000+10;
  assert.equal(await f.login(),'connected');
  f.meta.clock+=10001;
  assert.equal((await f.status()).state,'expired');
  await assert.rejects(f.manager.access(),/Reconnect/);
  f.meta.until=0;
  assert.equal(await f.login(),'connected');
  f.meta.revoke=true;
  assert.equal((await f.status('check')).saved,false);
  f.meta.revoke=false;
  assert.equal(await f.login(),'connected');
  const data=await readFile(f.file);
  data[30]^=1;
  await writeFile(f.file,data);
  const again=await fixture(t,{},f.root);
  assert.equal((await again.status()).state,'storage');
  assert.equal(again.meta.calls.length,0);
  await assert.rejects(again.manager.access(),/Reconnect/);
});

test('resumable 190/463 stops at start, login fixes MP4 and playback without restarting',async t=>{
  const f=await fixture(t,{FACEBOOK_DIRECT_UPLOAD_MODE:'resumable'});
  const file={path:join(f.root,'test.mp4'),originalname:'test.mp4',size:12};
  await writeFile(file.path,'0000ftypisom');
  assert.equal(await f.login(),'connected');
  let count=0;
  const http={post:async(url,form,opts)=>{
    count++;
    assert.equal(opts.headers.Authorization,'Bearer '+f.meta.page);
    assert.ok(form.getBuffer().includes(proof(f.meta.page)));
    return {status:401,data:{error:{code:190,error_subcode:463,message:'private detail'}}};
  }};
  await assert.rejects(sendDirect(file,f.root,()=>{},f.env,http),/Reconnect/);
  assert.equal(count,1);
  assert.equal((await f.status()).state,'expired');
  await assert.rejects(sendDirect(file,f.root,()=>{},f.env,http),/Reconnect/);
  assert.equal(count,1);
  f.meta.page='mock-page-key-2';
  assert.equal(await f.login(),'connected');
  f.env.FACEBOOK_DIRECT_UPLOAD_MODE='single';
  let received=false;
  http.post=async(url,form,opts)=>{
    received=opts.headers.Authorization==='Bearer '+f.meta.page;
    await new Promise((resolve,reject)=>{form.on('error',reject);form.on('end',resolve);form.resume()});
    return {status:200,data:{id:'321'}};
  };
  const info=await sendDirect(file,f.root,()=>{},f.env,http);
  assert.ok(received);
  assert.ok(!JSON.stringify(info).includes(f.meta.page));
  const src=await sourceFor(info,f.env,{get:async(url,opts)=>{
    assert.equal(opts.headers.Authorization,'Bearer '+f.meta.page);
    assert.equal(opts.params.appsecret_proof,proof(f.meta.page));
    return {status:200,data:{status:{video_status:'ready'},source:'https://demo.fbcdn.net/test.mp4'}};
  }});
  assert.equal(src.url,'https://demo.fbcdn.net/test.mp4');
});

test('photo uploads use the same verified Page without changing a separate Direct login',async t=>{
  const f=await fixture(t,{FACEBOOK_UPLOAD_ENABLED:'true',FACEBOOK_INTERVAL_MS:'0',
    FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS:'false',FACEBOOK_DIRECT_PAGE_ID:'333',FACEBOOK_DIRECT_PAGE_ACCESS_TOKEN:'other-direct'});
  assert.equal(directConfigError(f.env),null);
  assert.equal(await f.login(),'connected');
  const jobId=randomUUID(), dir=join(f.root,jobId), file=jobId+'-seg_00000.png';
  await mkdir(dir);
  await writeFile(join(dir,file),encodeRgbPng(Buffer.alloc(6144*16),2048,16));
  await writeFile(join(dir,'master.m3u8'),['#EXTM3U','#EXT-X-APP-KEY:demo','#EXTINF:3,',file,'#EXT-X-ENDLIST'].join('\n'));
  const old=global.fetch;
  let calls=0;
  try{
    global.fetch=async(input,{body,headers})=>{
      calls++;
      assert.equal(headers.Authorization,'Bearer '+f.meta.page);
      if(body){
        assert.equal(body.get('appsecret_proof'),proof(f.meta.page));
        return Response.json({id:'808'});
      }
      assert.equal(new URL(input).searchParams.get('appsecret_proof'),proof(f.meta.page));
      return Response.json({images:[{source:'https://demo.fbcdn.net/file.jpg'}]});
    };
    assert.ok((await uploadFacebook({jobId,outputs:f.root,env:f.env})).file);
  }finally{global.fetch=old}
  assert.equal(calls,2);
});
