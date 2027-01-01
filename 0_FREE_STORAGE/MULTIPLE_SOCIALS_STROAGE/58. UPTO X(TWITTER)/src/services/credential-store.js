import {randomBytes, hkdfSync, createCipheriv, createDecipheriv} from 'node:crypto';
import {mkdirSync, readFileSync, writeFileSync, renameSync, rmSync} from 'node:fs';
import {join} from 'node:path';

// Provider-specific context keeps credentials separate. Preserve the v57 file format.
export function credentialStore(folder, name, secret, context) {
  const file = join(folder, name);
  const key = salt => hkdfSync('sha256', secret, salt, context, 32);
  return {
    load() {
      let data;
      try { data = readFileSync(file); }
      catch (err) { if (err.code==='ENOENT') return null; throw err; }
      if (data.length < 45) throw Error('Invalid credential file');
      const cipher = createDecipheriv('aes-256-gcm', key(data.subarray(0,16)), data.subarray(16,28));
      cipher.setAAD(context);
      cipher.setAuthTag(data.subarray(28,44));
      const value = Buffer.concat([cipher.update(data.subarray(44)),cipher.final()]).toString('utf8');
      if (!value || /\s/.test(value)) throw Error('Invalid credential file');
      return value;
    },
    save(token) {
      const salt = randomBytes(16), iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm',key(salt),iv);
      cipher.setAAD(context);
      const encrypted = Buffer.concat([cipher.update(token,'utf8'),cipher.final()]);
      const tmp = file+'.'+randomBytes(10).toString('hex')+'.tmp';
      mkdirSync(folder,{recursive:true,mode:0o700});
      try {
        writeFileSync(tmp, Buffer.concat([salt,iv,cipher.getAuthTag(),encrypted]), {flag:'wx',mode:0o600});
        renameSync(tmp,file);
      } finally { rmSync(tmp,{force:true}); }
    },
    remove() { rmSync(file,{force:true}); }
  };
}

