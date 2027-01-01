import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {once} from 'node:events';
import {registerDirectPlayback} from '../src/services/facebook-direct-playback.service.js';

const id='434f27ea-7f39-48da-bdc7-fecea6d6a3e0';
const cdn='https://example.fbcdn.net/media.mp4?sig=keep-private';
const video={page:'123',videoId:'456'};
const content={'Content-Type':'video/mp4','Cross-Origin-Resource-Policy':'same-origin'};
async function serve(t,fetchMedia,options={}){
  const app=express();
  registerDirectPlayback(app,{
    enabled:true,outputs:'/fixture',
    readRecord:async dir=>dir.endsWith(id)?video:null,
    resolveSource:async()=>({url:cdn}),fetchMedia,...options
  });
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>{server.closeAllConnections();server.close()});
  return 'http://127.0.0.1:'+server.address().port+'/api/facebook-direct/'+id;
}
test('same-origin playback keeps signed URL and cookies off the client and supports seek, HEAD and full body',async t=>{
  let calls=0;
  const base=await serve(t,async(url,init)=>{
    assert.equal(url,cdn);
    assert.equal(init.redirect,'manual');
    assert.deepEqual(Object.keys(init.headers).sort(),init.headers.Range?['Accept-Encoding','Range']:['Accept-Encoding']);
    const headers={...content,'Set-Cookie':'fake=123','Accept-Ranges':'bytes'};
    if(init.headers.Range){
      assert.equal(init.headers.Range,'bytes=3-5');
      return new Response('def',{status:206,headers:{...headers,'Content-Length':'3','Content-Range':'bytes 3-5/8'}});
    }
    return new Response('abcdefgh',{headers:{...headers,'Content-Length':'8'}});
  },{resolveSource:async()=>{calls++;return {url:cdn}}});
  const link=await (await fetch(base+'/source')).json();
  assert.deepEqual(link,{url:'/api/facebook-direct/'+id+'/video.mp4'});
  const path=new URL(link.url,base);
  const full=await fetch(path);
  assert.equal(full.status,200);
  assert.equal(full.headers.get('content-type'),'video/mp4');
  assert.equal(full.headers.get('set-cookie'),null);
  assert.equal(full.headers.get('x-video-source'),'Facebook-Direct');
  assert.equal(await full.text(),'abcdefgh');
  const head=await fetch(path,{method:'HEAD'});
  assert.equal(head.headers.get('content-length'),'8');
  assert.equal(await head.text(),'');
  const part=await fetch(path,{headers:{Range:'bytes=3-5',Cookie:'app=local',Authorization:'Bearer test'}});
  assert.equal(part.status,206);
  assert.equal(part.headers.get('content-range'),'bytes 3-5/8');
  assert.equal(part.headers.get('accept-ranges'),'bytes');
  assert.equal(await part.text(),'def');
  assert.equal(calls,1);
});
test('pending, expiration and signed URL renewal preserve the seek range',async t=>{
  let calls=0,attempts=0;
  const base=await serve(t,async(url,options)=>{
    attempts++;
    assert.equal(options.headers.Range,'bytes=5-');
    if(url===cdn)return new Response('expired',{status:403});
    assert.equal(url,cdn+'2');
    return new Response('fgh',{status:206,headers:{...content,'Content-Range':'bytes 5-7/8'}});
  },{resolveSource:async()=>[ {pending:true},{url:cdn},{url:cdn+'2'} ][calls++]});
  assert.equal((await fetch(base+'/source')).status,202);
  const r=await fetch(base+'/video.mp4',{headers:{Range:'bytes=5-'}});
  assert.equal(r.status,206);
  assert.equal(await r.text(),'fgh');
  assert.equal(attempts,2);
  assert.equal(calls,3);
});
test('wrong job, invalid range and unavailable bytes',async t=>{
  let calls=0;
  const base=await serve(t,async()=>{
    calls++;
    return new Response(null,{status:416,headers:{'Content-Range':'bytes */8'}});
  });
  assert.equal((await fetch(base.replace(id,'0'.repeat(36))+'/video.mp4')).status,404);
  assert.equal((await fetch(base+'/video.mp4',{headers:{Range:'bytes=3-5,7-8'}})).status,416);
  const r=await fetch(base+'/video.mp4',{headers:{Range:'bytes=90-'}});
  assert.equal(r.status,416);
  assert.equal(r.headers.get('content-range'),'bytes */8');
  assert.equal(calls,1);
});
test('no open redirect or browser-controlled CDN URL',async t=>{
  let calls=0;
  const base=await serve(t,async url=>{
    assert.equal(url,cdn);
    calls++;
    return new Response(null,{status:302,headers:{location:'https://notallowed.invalid/f.mp4'}});
  });
  const r=await fetch(base+'/video.mp4?url=https://user.invalid');
  assert.equal(r.status,502);
  assert.doesNotMatch(await r.text(),/keep-private|notallowed/);
  assert.equal(calls,1);
});
test('playback switch applies to both endpoints',async t=>{
  const base=await serve(t,async()=>assert.fail(),{enabled:false});
  for(const path of ['/source','/video.mp4'])assert.equal((await fetch(base+path)).status,404);
});
test('reject non-video and broken partial response without leaking upstream error',async t=>{
  const base=await serve(t,async(url,{headers})=>headers.Range
    ?new Response('bad',{status:206,headers:content})
    :new Response('secret error',{headers:{'Content-Type':'text/html'}}));
  for (const headers of [{},{Range:'bytes=4-'}]){
    const result=await fetch(base+'/video.mp4',{headers});
    assert.equal(result.status,502);
    assert.doesNotMatch(await result.text(),/secret error/);
  }
});
