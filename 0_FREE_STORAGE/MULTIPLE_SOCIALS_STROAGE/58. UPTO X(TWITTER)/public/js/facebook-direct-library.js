// Only a verified ready status creates a link. Until then there is no URL to open.
function mountDirectPlay(video, badge, actions, signal, onChange) {
  const id = encodeURIComponent(video.id);
  const labels = {
    checking:'Checking Facebook…',
    processing:'Facebook processing…',
    unavailable:'Facebook status unavailable',
    failed:'Facebook processing failed',
    disabled:'Facebook playback disabled',
    ready:'Facebook MP4 ready'
  };
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'direct-wait';
  button.textContent = 'Play Facebook Direct';
  button.disabled = true;
  badge.id = 'direct-state-' + id;
  badge.setAttribute('role','status');
  button.setAttribute('aria-describedby',badge.id);
  actions.append(button);

  let timer, observer, busy = false, visible = true, stopped = false, state;
  function stop() {
    stopped = true;
    clearTimeout(timer);
    observer?.disconnect();
    document.removeEventListener('visibilitychange',schedule);
    signal.removeEventListener('abort',stop);
  }
  function render(data) {
    const next = data.directState;
    const ready = next==='ready' && data.directPlayable===true;
    state = ready ? 'ready' : next!=='ready' && Object.hasOwn(labels,next) ? next : 'unavailable';
    badge.className = 'tag ' + (ready?'ok':state==='failed'?'failed':'warn');
    badge.textContent = labels[state];
    onChange(state,labels[state]);
    if (ready) {
      const link = document.createElement('a');
      link.textContent = button.textContent;
      link.className = 'play';
      link.href = '/pages/player.html?key='+id+'&source=facebook-direct';
      link.target = '_blank';
      link.rel = 'noopener';
      button.replaceWith(link);
      stop();
    } else if (state==='disabled' || state==='failed') {
      stop();
    }
  }
  function schedule() {
    clearTimeout(timer);
    if (stopped || busy || !visible || document.hidden) return;
    timer = setTimeout(check, state==='checking'?0:state==='unavailable'?20000:4000);
  }
  async function check() {
    if (stopped || busy || !visible || document.hidden) return;
    busy = true;
    try {
      const response = await fetch('/api/facebook-direct/'+id+'/status',{cache:'no-store',signal});
      if (!response.ok) throw Error('Status unavailable');
      const data = await response.json();
      if (!stopped) render(data);
    } catch {
      if (!stopped) render({directState:'unavailable'});
    } finally {
      busy = false;
      schedule();
    }
  }
  render(video);
  if (stopped) return;
  signal.addEventListener('abort',stop,{once:true});
  document.addEventListener('visibilitychange',schedule);
  if ('IntersectionObserver' in window) {
    observer = new IntersectionObserver(([entry])=>{
      visible = entry.isIntersecting;
      schedule();
    },{rootMargin:'150px'});
    observer.observe(button);
  } else schedule();
}
