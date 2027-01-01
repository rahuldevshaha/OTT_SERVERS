import {randomBytes, createHash} from 'node:crypto';
import {join} from 'node:path';
import {credentialStore} from '../credential-store.js';

export class XError extends Error {
  constructor(message,status=502) { super(message); this.status=status; }
}
export const safeMessage = e => e instanceof XError ? e.message : 'Could not complete the X operation. Check local files and disk space.';
const nonce=()=>randomBytes(32).toString('base64url');
const valid=v=>typeof v==='string' && v.length>0 && !/\s/.test(v);
const reconnect=()=>new XError('Reconnect X on the upload page.',401);

// The dashboard is a single-user application. Keep billable operations on loopback
// unless an operator explicitly supplies a protected HTTPS origin.
export function allowedOrigin(req,configured) {
  const host=req.get('host');
  if(configured){
    try{
      const url=new URL(configured);
      if(url.protocol==='https:' && url.host===host && url.origin===configured) return configured;
    }catch{}
    return null;
  }
  if(!/^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/.test(host||''))return null;
  if(!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress))return null;
  return 'http://'+host;
}

export function installXLogin(app,{root,env,enabled,saveLibrary,request=fetch,now=Date.now}){
  const id=env.X_CLIENT_ID?.trim(), secret=env.X_CLIENT_SECRET?.trim();
  const configured=valid(id)&&valid(secret);
  const scopes=['tweet.read','users.read','media','offline.access'];
  if(saveLibrary)scopes.push('media.library.write');
  const store=enabled&&configured?credentialStore(join(root,'.private','x'),'login.enc',secret,
    Buffer.from('framevault/x/v1/'+id)):null;
  const pending=new Map();
  let session=null,refreshing=null,version=0;
  try{ if(store)session=JSON.parse(store.load()||'null'); }
  catch{console.warn('[X] Cannot open saved authorization. Reconnect X.');}
  const issue=()=>!configured?'Set X_CLIENT_ID and X_CLIENT_SECRET in .env and restart.':
    !session?'Connect X on the upload page.':
    saveLibrary&&!session.library?'Reconnect X with Media Library access.':null;
  function save(value){
    try{store.save(JSON.stringify(value));}
    catch{throw new XError('Could not save X credentials. Check .private permissions and reconnect.',500);}
    session=value;
  }
  async function token(params,previous){
    let response,body;
    try{
      response=await request('https://api.x.com/2/oauth2/token',{
        method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),
        headers:{Authorization:'Basic '+Buffer.from(id+':'+secret).toString('base64'),
          'Content-Type':'application/x-www-form-urlencoded'},
        body:new URLSearchParams(params)
      });
      body=await response.json();
    }catch{throw new XError('Could not reach the X authorization service.');}
    if(!response.ok||!valid(body?.access_token)){
      if([400,401,403].includes(response.status))throw reconnect();
      throw new XError('X token request failed (HTTP '+response.status+').');
    }
    const granted=typeof body.scope==='string'?body.scope.replace(/\bmedia\.write\b/g,'media').split(' '):null;
    if(granted&&scopes.some(s=>!granted.includes(s)))throw new XError('X did not grant the requested permissions. Reconnect X.',403);
    const refresh=body.refresh_token??previous?.refresh;
    if(!valid(refresh))throw reconnect();
    const ttl=Number(body.expires_in);
    return {access:body.access_token,refresh,until:now()+1000*(ttl>0?ttl:7200),library:saveLibrary};
  }
  async function access(rejected){
    const previous=session;
    if(!previous||issue())throw reconnect();
    if(previous.until>now()+60000&&previous.access!==rejected)return previous.access;
    if(!refreshing){
      const epoch=version;
      refreshing=token({grant_type:'refresh_token',refresh_token:previous.refresh},previous)
        .then(next=>{
          if(epoch!==version||session!==previous)throw reconnect();
          save({...previous,...next});
          return next.access;
        }).catch(e=>{
          if(epoch===version && session===previous && e.status===401){
            session=null;
            try{store.remove();}catch{}
          }
          throw e;
        }).finally(()=>{refreshing=null;});
    }
    return refreshing;
  }
  const origin=req=>allowedOrigin(req,env.X_AUTH_ORIGIN?.trim());
  function guard(req,res,next){
    res.set('Cache-Control','private, no-store');
    const base=origin(req);
    if(!enabled)return res.sendStatus(404);
    if(!base||(req.get('origin')&&req.get('origin')!==base)||
      (req.get('sec-fetch-site')&&!['same-origin','none'].includes(req.get('sec-fetch-site'))))
      return res.status(403).type('text').send('Use the local X dashboard or the configured secure origin.');
    next();
  }
  if(enabled){
    const cookie='fv_x_login';
    const path='/auth/x/callback';
    app.post('/auth/x/connect',guard,(req,res)=>{
      if(!configured)return res.status(422).type('text').send(issue());
      const state=nonce(),verifier=nonce(),binding=nonce(),redirect=origin(req)+path;
      for(const [key,flow] of pending)if(flow.until<=now())pending.delete(key);
      if(pending.size>=16)pending.delete(pending.keys().next().value);
      pending.set(state,{verifier,binding,redirect,until:now()+600000});
      res.cookie(cookie,binding,{path,httpOnly:true,sameSite:'lax',secure:redirect.startsWith('https:'),maxAge:600000});
      const params=new URLSearchParams({response_type:'code',client_id:id,redirect_uri:redirect,scope:scopes.join(' '),
        state,code_challenge:createHash('sha256').update(verifier).digest('base64url'),code_challenge_method:'S256'});
      res.redirect(303,'https://x.com/i/oauth2/authorize?'+params);
    });
    app.get(path,async(req,res)=>{
      res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer'});
      const finish=reason=>res.redirect(303,'/?x_login='+reason);
      const {state,code}=req.query;
      const flow=pending.get(state);
      if(!flow||flow.redirect!==origin(req)+path||flow.until<=now()||
        !req.get('cookie')?.split(/;\s*/).includes(cookie+'='+flow.binding))return finish('state');
      pending.delete(state);
      res.clearCookie(cookie,{path});
      if(!valid(code)||req.query.error)return finish('cancelled');
      const epoch=version;
      try{
        const login=await token({grant_type:'authorization_code',code,redirect_uri:flow.redirect,code_verifier:flow.verifier});
        const result=await request('https://api.x.com/2/users/me',{headers:{Authorization:'Bearer '+login.access},
          redirect:'error',signal:AbortSignal.timeout(15000)});
        const me=(await result.json()).data;
        if(!result.ok||!valid(me?.id)||!valid(me?.username)||!/^\d{1,20}$/.test(me.id)||!/^\w{1,32}$/.test(me.username))return finish('account');
        if(epoch!==version)return finish('state');
        save({...login,owner:me.id,name:me.username});
        version++;pending.clear();
        return finish('ok');
      }catch(e){return finish(e.status===500?'storage':'exchange');}
    });
    app.post('/auth/x/disconnect',guard,(_req,res)=>{
      try{store?.remove();}catch{return res.status(500).end();}
      version++;session=null;pending.clear();res.status(204).end();
    });
  }
  return {guard,access,issue,origin,configured,owner:()=>session?.owner,
    name:()=>session?.name||null};
}
