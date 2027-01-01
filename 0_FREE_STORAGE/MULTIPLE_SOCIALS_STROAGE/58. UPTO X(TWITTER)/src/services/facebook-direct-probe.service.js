import {execFile} from 'node:child_process';
import {existsSync} from 'node:fs';
import {join} from 'node:path';

// Read only the local MP4 header and stream metadata. The uploader still sends the
// original file unchanged. Missing ffprobe on an MP4-only installation is harmless.
export function inspectDirectInput(path, env=process.env) {
  const name=process.platform==='win32'?'ffprobe.exe':'ffprobe';
  const bundled=join(env.PROJECT_ROOT || process.cwd(),'bin',name);
  const exe=env.FFPROBE_PATH || (existsSync(bundled)?bundled:name);
  const args=['-v','error','-protocol_whitelist','file','-f','mov','-enable_drefs','0',
    '-select_streams','V:0','-show_entries','stream=width,height,sample_aspect_ratio:stream_side_data=rotation',
    '-of','json','-i',path];
  return new Promise(resolve=>{
    execFile(exe,args,{windowsHide:true,timeout:3000,maxBuffer:65536},(err,out)=>{
      if (err) return resolve(null);
      try {
        const stream=JSON.parse(out).streams[0];
        let {width,height}=stream;
        const [a,b]=String(stream.sample_aspect_ratio).split(':').map(Number);
        if(a>0 && b>0) width=Math.round(width*a/b);
        const angle=stream.side_data_list?.find(x=>x.rotation!=null)?.rotation || 0;
        if(Math.abs(angle)%180===90) [width,height]=[height,width];
        if(!validSize(width,height)) return resolve(null);
        resolve({width,height});
      } catch { resolve(null); }
    });
  }).catch(()=>null);
}

export function validSize(width,height) {
  return [width,height].every(n=>Number.isInteger(n) && n>0 && n<=65536);
}
