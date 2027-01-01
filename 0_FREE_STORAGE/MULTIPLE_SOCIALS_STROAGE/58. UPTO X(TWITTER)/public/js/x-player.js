// Adapt the native MP4 element to the same controls used by the HLS player.
function nativeXPlayer(video) {
  const player={
    el:()=>video.parentElement, play:()=>video.play(), pause:()=>video.pause(),
    on:(type,handler)=>video.addEventListener(type,handler),
    one:(type,handler)=>video.addEventListener(type,handler,{once:true}),
    src:({src})=>{video.src=src;}
  };
  for(const key of ['paused','duration','buffered','readyState'])player[key]=()=>video[key];
  for(const key of ['currentTime','volume','muted','playbackRate']){
    player[key]=value=>value===undefined?video[key]:(video[key]=value);
  }
  return player;
}
