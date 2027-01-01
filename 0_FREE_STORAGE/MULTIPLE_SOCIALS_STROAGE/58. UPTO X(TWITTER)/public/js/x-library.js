const xDashboard=(()=>{
  const $=id=>document.getElementById(id);
  const panel=$('xPanel'),connect=$('xConnect'),remove=$('xDisconnect');
  const notices={
    state:'Login expired or opened in a different browser. Start again.',
    exchange:'X did not authorize access. Check the OAuth client, callback and permissions.',
    cancelled:'X login cancelled.',
    account:'Could not verify the account. Check X API credits and users.read.',
    storage:'Could not store the X login. Check server permissions.'
  };
  const url=new URL(location.href),result=url.searchParams.get('x_login');
  if(result){
    url.searchParams.delete('x_login');
    history.replaceState(null,'',url);
    if(Object.hasOwn(notices,result))$('xNotice').textContent=notices[result];
  }
  let settings={enabled:false};
  async function options(){
    try{
      const res=await fetch('/api/x/options',{cache:'no-store'});
      if(!res.ok)throw Error();
      settings=await res.json();
    }catch{
      // A failed optional service must not prevent Standard or Facebook uploads.
      settings={enabled:false};
      return settings;
    }
    panel.hidden=!settings.enabled;
    if(settings.enabled){
      const {name,configured,configError,callback}=settings;
      panel.dataset.state=name&&!configError?'connected':'offline';
      $('xTitle').textContent=name?'X (Twitter) · @'+name:'X (Twitter)';
      $('xDetail').textContent=configError||'Connected for MP4 uploads. No posts will be published.';
      $('xCallback').textContent=callback?'OAuth callback · '+callback:'';
      $('xCallback').hidden=Boolean(name&&!configError);
      connect.hidden=!configured;
      connect.textContent=name?'Reconnect X':'Connect X';
      remove.hidden=!name;
    }
    return settings;
  }
  remove.onclick=async()=>{
    if(!confirm('Remove the saved X login from this server? Uploaded media stays on X.'))return;
    remove.disabled=true;
    try{
      const res=await fetch('/auth/x/disconnect',{method:'POST'});
      if(!res.ok)throw Error();
      location.reload();
    }catch{$('xNotice').textContent='Could not disconnect X.';remove.disabled=false;}
  };
  function label(v){
    const text={
      ready:'X MP4 ready',failed:'X processing failed',pending:'X processing…',
      in_progress:'X processing · '+v.xPercent+'%',expired:'X upload expired',
      disabled:'X disabled',account:'Reconnect the original X account',
      unavailable:'X MP4 unavailable','no-key':'X did not return a media key'
    };
    return v.xMessage||text[v.xState]||'X status unknown';
  }
  function card(video,badge,actions,signal){
    const container=document.createElement('span');
    container.className='x-actions';actions.append(container);
    const id=encodeURIComponent(video.id);
    badge.setAttribute('role','status');
    let timer,checkTimer;
    signal.addEventListener('abort',()=>{clearTimeout(timer);clearTimeout(checkTimer);},{once:true});
    function render(v){
      clearTimeout(timer);clearTimeout(checkTimer);
      container.replaceChildren();
      badge.className='tag '+(v.xPlayable?'ok':v.xState==='failed'?'failed':'warn');
      badge.textContent=label(v);
      if(v.xLibrary==='saved')badge.textContent+=' · In X Media Library';
      if(v.xLibrary==='unconfirmed')badge.textContent+=' · Library save unconfirmed';
      if(v.xExpiresAt&&v.xExpiresAt>Date.now()&&v.xState!=='failed'){
        badge.title='Upload expires '+new Date(v.xExpiresAt).toLocaleString();
        badge.textContent+=' · Temporary';
        timer=setTimeout(()=>{
          if(Date.now()>=v.xExpiresAt)render({...v,xState:'expired',xMessage:null,xPlayable:false});
          else render(v);
        },Math.min(2147483647,v.xExpiresAt-Date.now()+50));
      }
      if(v.xPlayable&&v.xState==='ready'){
        const link=document.createElement('a');
        link.className='play';link.textContent='Play X';
        link.href='/pages/player.html?source=x&key='+id;
        link.target='_blank';link.rel='noopener';container.append(link);
      }else if(['pending','in_progress','unavailable'].includes(v.xState)){
        const button=document.createElement('button');
        button.type='button';button.className='refresh';
        button.title='Request an X API check. Usage fees may apply.';
        function availability(){
          const seconds=Math.ceil((v.xCheckAt-Date.now())/1000);
          button.disabled=seconds>0;
          button.textContent=button.disabled?'Check X in '+seconds+'s':'Check X';
          if(button.disabled)checkTimer=setTimeout(availability,1000);
        }
        availability();container.append(button);
        button.onclick=async()=>{
          button.disabled=true;button.textContent='Checking…';
          try{
            const res=await fetch('/api/x/'+id+'/check',{method:'POST',signal});
            const data=await res.json();
            if(!res.ok)throw Error(data.error||'Check failed');
            if(!signal.aborted)render(data);
          }catch{
            if(signal.aborted)return;
            button.textContent='Retry X check';button.disabled=false;
            badge.textContent='X check failed. Verify the account and try again.';
          }
        };
      }
    }
    render(video);
  }
  return {options,card,label,lock:on=>{connect.disabled=remove.disabled=on;}};
})();
