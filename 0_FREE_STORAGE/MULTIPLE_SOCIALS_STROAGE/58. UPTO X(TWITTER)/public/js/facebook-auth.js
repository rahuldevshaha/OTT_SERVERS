// The browser receives only a Page label and connection status.
const facebookLogin = (() => {
  const byId=id=>document.getElementById(id);
  const panel=byId('facebook'), title=byId('fbTitle'), detail=byId('fbDetail');
  const connect=byId('fbConnect'), verify=byId('fbVerify'), remove=byId('fbDisconnect');
  const notice=byId('fbNotice');
  const messages={
    cancelled:'Login cancelled. Your previous connection is unchanged.',
    state:'Login expired or opened in a different browser. Start again here.',
    page:'Check FACEBOOK_PAGE_ID and select that Page during login.',
    permissions:'Allow Page listing, reading and posting. Your account must be able to create Page content.',
    storage:'Could not save the login. Check write access to the private server folder.',
    expired:'Facebook rejected the new authorization. Sign in again.',
    exchange:'Facebook refused the login. Check the App ID, secret, redirect URI and app permissions.',
    unavailable:'Facebook could not be reached. Try again.'
  };
  const url=new URL(location.href);
  const result=url.searchParams.get('facebook_login');
  if (result) {
    url.searchParams.delete('facebook_login');
    history.replaceState(null,'',url);
    if (Object.hasOwn(messages,result)) notice.textContent=messages[result];
  }

  let enabled=false, busy=false;
  function draw(status){
    enabled=Boolean(status.enabled);
    panel.hidden=!enabled;
    if(!enabled)return;
    const active=status.connected;
    panel.dataset.state=active?'connected':'offline';
    title.textContent=active?status.name:'Facebook Page';
    const stamp=status.checkedAt?new Date(status.checkedAt).toLocaleTimeString([], {hour:'2-digit',minute:'2-digit'}):'';
    const uses=status.shared?'Direct MP4 and photos':'Photos only';
    detail.textContent=active?'Connected · '+uses+' · Verified '+stamp:
      status.state==='missing'?'Connect Page '+status.page+' for '+uses.toLowerCase()+'.':
      status.message||'Sign in to connect your Page.';
    if(active && status.until) detail.textContent+=' · Check access by '+new Date(status.until).toLocaleDateString();
    connect.hidden=!status.configured;
    connect.textContent=status.saved||status.state==='expired'?'Reconnect':'Connect Facebook';
    verify.hidden=remove.hidden=!status.saved;
  }
  function lock(on) {
    for (const button of [connect,verify,remove]) button.disabled=on || busy;
  }
  async function refresh(action='status'){
    if(busy)return;
    busy=true;
    lock(true);
    if(action!=='status')notice.textContent='';
    try{
      const r=await fetch('/auth/facebook/'+action,{method:action==='status'?'GET':'POST',cache:'no-store'});
      const data=await r.json();
      if(!r.ok && !data.enabled)throw Error('request');
      draw(data);
      if(action==='check' && data.connected)notice.textContent='Page access verified.';
    }catch{
      if(enabled)notice.textContent='Could not check Facebook. Try again.';
    }finally{
      busy=false;
      lock(false);
    }
  }
  verify.onclick=async()=>{await refresh('check');await reloadOptions();};
  remove.onclick=async()=>{
    if(!confirm('Remove the saved Page token from this server? Existing Facebook posts will stay on the Page.'))return;
    await refresh('disconnect');
    await reloadOptions();
  };
  return {refresh,lock,get enabled(){return enabled;}};
})();
