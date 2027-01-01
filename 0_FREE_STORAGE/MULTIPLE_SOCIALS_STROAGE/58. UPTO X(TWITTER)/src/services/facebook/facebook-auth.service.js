import {createHmac, randomBytes} from 'node:crypto';
import {credentialStore} from '../credential-store.js';
import {join} from 'node:path';

const scopes = ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'];
const managers = new WeakMap();
const tokenFormat = value => typeof value === 'string' && value.length > 0 && !/\s/.test(value);
const fault = (reason, message) => Object.assign(new Error(message), {reason});
const login = () => fault('expired', 'Facebook authorization expired or was revoked. Reconnect Facebook.');
const offline = () => fault('unavailable', 'Facebook could not be reached. Check the connection and try again.');
const proof = (secret, token) => createHmac('sha256',secret).update(token).digest('hex');
const yes = value => String(value).trim().toLowerCase() === 'true';

export function facebookAuth(env=process.env) {
  return managers.get(env);
}

// Only the Page token is retained. Bind the sealed file to the configured app and Page.
function vault(root, config) {
  const {appId, page, secret} = config;
  const folder = join(root, '.private', 'facebook');
  const context = Buffer.from('framevault/facebook/page/v1/'+appId+'/'+page);
  return credentialStore(folder, appId+'-'+page+'.enc', secret, context);
}

function settings(env) {
  const get = key => String(env['FACEBOOK_'+key] || '').trim();
  const appId = get('APP_ID'), secret = get('APP_SECRET'), page = get('PAGE_ID');
  const version = get('GRAPH_VERSION') || 'v27.0', configId = get('LOGIN_CONFIG_ID');
  const origin = get('AUTH_ORIGIN').replace(/\/$/,'') || 'http://localhost:'+(env.PORT||3002);
  const invalid = [];
  let url;
  try { url=new URL(origin); } catch {}
  if (!url || url.origin!==origin || !(url.protocol==='https:' ||
      (url.protocol==='http:' && ['localhost','127.0.0.1','[::1]'].includes(url.hostname)))) invalid.push('AUTH_ORIGIN');
  if (!/^[1-9]\d*$/.test(appId)) invalid.push('APP_ID');
  if (secret.length < 16 || /\s|^YOUR_|^</i.test(secret)) invalid.push('APP_SECRET');
  if (!/^[1-9]\d*$/.test(page)) invalid.push('PAGE_ID');
  if (!/^v\d+\.\d+$/.test(version)) invalid.push('GRAPH_VERSION');
  if (configId && !/^\d+$/.test(configId)) invalid.push('LOGIN_CONFIG_ID');
  return {appId,secret,page,version,configId,origin,host:url?.host,secure:url?.protocol==='https:',
    redirect:origin+'/auth/facebook/callback',
    error:invalid.length ? 'Check '+invalid.map(x=>'FACEBOOK_'+x).join(', ')+' in .env and restart.' : null};
}

function metaClient(c, request, now) {
  const base = 'https://graph.facebook.com/'+c.version+'/';
  async function get(path, query, token) {
    const url = new URL(base+path);
    for (const [k,v] of Object.entries(query)) url.searchParams.set(k,v);
    const headers = {Accept:'application/json'};
    if (token) {
      headers.Authorization='Bearer '+token;
      url.searchParams.set('appsecret_proof',proof(c.secret,token));
    }
    let response, body;
    try {
      response=await request(url.href,{headers,redirect:'error',signal:AbortSignal.timeout(15000)});
      body=await response.json();
    } catch { throw offline(); } // Transport errors and Meta error text can contain secrets.
    if (!response.ok || !body || body.error) {
      if (response.status===429 || response.status>=500) throw offline();
      if ([102,190].includes(Number(body?.error?.code))) throw login();
      throw fault('exchange','Facebook refused the request. Check the app settings, redirect URI and permissions.');
    }
    return body;
  }

  async function inspect(token, kind) {
    const {data} = await get('debug_token',{input_token:token},c.appId+'|'+c.secret);
    if (!data?.is_valid || String(data.app_id)!==c.appId || data.type!==kind) throw login();
    const limits = [data.expires_at,data.data_access_expires_at].map(Number).filter(x=>x>0);
    const until = limits.length ? Math.min(...limits)*1000 : null;
    if (until && until<=now()) throw login();
    const needed=kind==='USER'?scopes:scopes.slice(1);
    if (!Array.isArray(data.scopes) || needed.some(s=>!data.scopes.includes(s)))
      throw fault('permissions','Allow Page listing, reading and publishing when reconnecting Facebook.');
    for (const permission of data.granular_scopes || []) {
      if (needed.includes(permission.scope) && permission.target_ids?.length &&
          !permission.target_ids.some(x=>String(x)===c.page)) throw fault('page','Grant access to the configured Page.');
    }
    return until;
  }

  async function validate(token) {
    const until=await inspect(token,'PAGE');
    const me=await get('me',{fields:'id,name'},token);
    if (String(me.id)!==c.page) throw fault('page','Facebook returned a different Page. Check FACEBOOK_PAGE_ID.');
    return {name:String(me.name||c.page),until};
  }

  async function authorize(code) {
    const exchange=async params=>{
      const r=await get('oauth/access_token',{client_id:c.appId,client_secret:c.secret,...params});
      if (!tokenFormat(r.access_token)) throw fault('exchange','Facebook token exchange failed.');
      return r.access_token;
    };
    const short=await exchange({code,redirect_uri:c.redirect});
    const user=await exchange({grant_type:'fb_exchange_token',fb_exchange_token:short});
    await inspect(user,'USER');
    const params={fields:'id,name,access_token,tasks',limit:'100'};
    const seen=new Set();
    for (let i=0;i<50;i++) {
      const result=await get('me/accounts',params,user);
      const entry=result.data?.find(item=>String(item.id)===c.page);
      if (entry) {
        if (!entry.tasks?.includes('CREATE_CONTENT') || !tokenFormat(entry.access_token))
          throw fault('permissions','Page access with CREATE_CONTENT is required.');
        const info=await validate(entry.access_token);
        return {token:entry.access_token, ...info};
      }
      // Never follow a URL supplied in a Graph response with a credential.
      const after=result.paging?.cursors?.after;
      if (!result.paging?.next || !after || seen.has(after)) break;
      seen.add(after);
      params.after=after;
    }
    throw fault('page','The configured Page was not granted. Reconnect and select the correct Page.');
  }
  return {authorize,validate};
}

export function installFacebookAuth(app, root, env=process.env, {request=fetch,now=Date.now}={}) {
  const route='/auth/facebook';
  if (!yes(env.FACEBOOK_AUTH_ENABLED)) {
    app.get(route+'/status',(_req,res)=>res.set('Cache-Control','no-store').json({enabled:false}));
    return;
  }
  const c=settings(env);
  const store=c.error?null:vault(root,c);
  const meta=metaClient(c,request,now);
  const pending=new Map();
  let generation=0, checking, token, name='', checkedAt=0, until=null;
  let issue=c.error ? fault('config',c.error) : null;
  try { token=store?.load(); }
  catch { issue=fault('storage','Saved Facebook login could not be opened. Reconnect Facebook.'); }
  const problem=()=>issue?.message || (!token ? 'Connect Facebook on the upload page.' : null);
  function clear(reason) {
    generation++;
    pending.clear();
    token=null; name=''; until=null; checkedAt=0; checking=null; issue=reason;
  }
  function invalidate(old,reason=login()) {
    if (!token || token!==old) return;
    clear(reason);
    try { store.remove(); } catch { console.warn('[FB AUTH] Could not remove invalid token file.'); }
  }
  async function check(force=false) {
    if (!token) throw issue || fault('missing',problem());
    if (until && until<=now()) { invalidate(token); throw issue; }
    if (checking) return checking;
    if (!force && !issue && checkedAt && now()-checkedAt<300000) return;
    const current=generation, credential=token;
    checking=meta.validate(credential).then(info=>{
      if (current!==generation) throw fault('changed','Facebook connection changed. Try again.');
      name=info.name; until=info.until; checkedAt=now(); issue=null;
    }).catch(err=>{
      if (current===generation) {
        if (['expired','page','permissions'].includes(err.reason)) invalidate(credential,err);
        else issue=err.reason?err:offline();
      }
      throw err.reason?err:offline();
    }).finally(()=>{if(current===generation)checking=null;});
    return checking;
  }
  const manager={
    problem,
    async access() {
      await check();
      if (!token || issue) throw issue || login();
      const current=token;
      return {token:current,proof:proof(c.secret,current),invalidate:()=>invalidate(current),
        isCurrent:()=>token===current};
    }
  };
  managers.set(env,manager);

  function status() {
    return {enabled:true, configured:!c.error, connected:Boolean(token && checkedAt && !issue),
      saved:Boolean(token), name, checkedAt:checkedAt||null, until,
      page:c.error?null:c.page, message:problem(), state:issue?.reason || (token?'connected':'missing'),
      shared:yes(env.FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS)};
  }
  const local=req=>['::1','127.0.0.1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  // This is a local, single-operator studio. No public callback or arbitrary Host redirects.
  app.use(route,(req,res,next)=>{
    res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Frame-Options':'DENY',
      'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'"});
    if (!local(req) || (c.host && req.headers.host!==c.host) ||
        (req.method==='POST' && req.get('origin')!==c.origin)) {
      return res.status(403).json({enabled:true,configured:false,message:'Open the configured Facebook login origin on the server computer.'});
    }
    next();
  });
  // Prevent another website or a LAN client from using the connected Page to publish.
  app.use(async(req,res,next)=>{
    // A cached CDN link must not grant new playback requests after local disconnect.
    const direct=yes(env.FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS) &&
      /^\/api\/facebook-direct\/[^/]+\/(source|video\.mp4)\/?$/i.test(req.path);
    if (!direct && !/^\/facebook-(ts|hls|source)\//i.test(req.path)) return next();
    if (!local(req) || req.headers.host!==c.host) return res.sendStatus(403);
    try { await check(); }
    catch (err) {
      return res.set('Cache-Control','no-store').status(err.reason==='unavailable'?503:401).json({error:err.message});
    }
    next();
  });
  app.post('/upload',(req,res,next)=>{
    const workflow=req.query.workflow || (yes(env.FACEBOOK_DIRECT_ENABLED) ? env.FACEBOOK_DIRECT_DEFAULT||'direct' : 'standard');
    if(workflow==='x')return next();
    const facebook=(workflow!=='direct' && yes(env.FACEBOOK_UPLOAD_ENABLED)) ||
      (workflow!=='standard' && workflow!=='x-both' && yes(env.FACEBOOK_DIRECT_ENABLED) && yes(env.FACEBOOK_DIRECT_USE_PAGE_CREDENTIALS));
    if (facebook && (!local(req) || req.headers.host!==c.host || req.get('origin')!==c.origin))
      return res.status(403).type('text').send('Open the dashboard on the configured Facebook login origin.');
    next();
  });
  const report=async(req,res)=>{
    if (token) await check(req.method==='POST').catch(()=>{});
    res.json(status());
  };
  app.get(route+'/status',report);
  app.post(route+'/check',report);
  app.post(route+'/disconnect',(_req,res)=>{
    if (!store) return res.status(400).json(status());
    try { store.remove(); }
    catch { return res.status(500).json({message:'Could not remove the saved Facebook login.'}); }
    clear(null);
    res.json(status());
  });

  const cookie='fv_fb_login';
  const options={httpOnly:true,sameSite:'lax',secure:c.secure,path:route+'/callback'};
  app.post(route+'/connect',(_req,res)=>{
    if (c.error) return res.status(422).type('text').send(c.error);
    for (const [key,v] of pending) if (v.expires<=now()) pending.delete(key);
    if (pending.size>=20) pending.delete(pending.keys().next().value);
    const state=randomBytes(32).toString('base64url');
    const nonce=randomBytes(32).toString('base64url');
    pending.set(state,{nonce,expires:now()+600000});
    res.cookie(cookie,nonce,{...options,maxAge:600000});
    const params=new URLSearchParams({client_id:c.appId,redirect_uri:c.redirect,response_type:'code',state});
    if (c.configId) params.set('config_id',c.configId);
    else params.set('scope',scopes.join(','));
    if (issue?.reason==='permissions') params.set('auth_type','rerequest');
    res.redirect(303,'https://www.facebook.com/'+c.version+'/dialog/oauth?'+params);
  });
  app.get(route+'/callback',async(req,res)=>{
    const {state,code}=req.query;
    const flow=typeof state==='string' && pending.get(state);
    const finish=result=>res.redirect(303,'/?facebook_login='+result+'#facebook');
    if (!flow || flow.expires<=now() || !String(req.get('cookie')||'').split(/;\s*/).includes(cookie+'='+flow.nonce))
      return finish('state');
    pending.delete(state);
    res.clearCookie(cookie,options);
    if (req.query.error || typeof code!=='string' || !code || code.length>8192) return finish('cancelled');
    const current=generation;
    let next;
    try { next=await meta.authorize(code); }
    catch (err) {
      const reason=['permissions','page','expired','unavailable','exchange'].includes(err.reason)?err.reason:'exchange';
      if (!token && current===generation && err.reason===reason) issue=err;
      console.warn('[FB AUTH] Login failed',reason);
      return finish(reason);
    }
    if (generation!==current) return finish('state');
    try { store.save(next.token); } catch { return finish('storage'); }
    clear(null);
    token=next.token; name=next.name; until=next.until; checkedAt=now();
    console.log('[FB AUTH] Page connected and verified');
    return finish('connected');
  });
  if (token) void check().then(()=>console.log('[FB AUTH] Saved Page verified')).catch(()=>console.warn('[FB AUTH] Check Facebook connection on the dashboard.'));
  else console.log('[FB AUTH]',problem());
  return manager;
}
