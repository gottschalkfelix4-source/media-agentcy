import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppContext } from '../agent/context.js';
import { checkSsh, identity, SshError, type Diagnostic, type Identity, type Login } from './ssh.js';

type Context = Pick<AppContext,'repo'|'config'>;
const slot = 'ssh:connection';
type Record = Identity & { revision:string; encrypted:string };
function read(ctx:Context):Record|undefined {
  const raw = ctx.repo.getKv(slot);
  return raw ? JSON.parse(raw) : undefined;
}

export function sshView(ctx:Context) {
  const saved = read(ctx);
  return saved ? {...identity.parse(saved), revision:saved.revision} : {revision:''};
}

function key(ctx:Context,create:boolean) {
  const file = join(ctx.config.dataDir,'ssh.key');
  if (create) {
    try { writeFileSync(file,randomBytes(32),{mode:0o600,flag:'wx'}); }
    catch (e) { if ((e as NodeJS.ErrnoException).code!=='EEXIST') throw e; }
  }
  return readFileSync(file);
}

function aad(info:Identity) {
  return Buffer.from(JSON.stringify(identity.parse(info)));
}

export function loginFor(ctx:Context,info:Identity):Login {
  const saved = read(ctx);
  if (!saved || !aad(saved).equals(aad(info)))
    throw new SshError('Für diese Verbindung müssen die SSH-Zugangsdaten neu eingegeben werden.');
  try {
    const bytes = Buffer.from(saved.encrypted,'base64');
    const cipher = createDecipheriv('aes-256-gcm',key(ctx,false),bytes.subarray(0,12));
    cipher.setAAD(aad(info));
    cipher.setAuthTag(bytes.subarray(12,28));
    const payload = Buffer.concat([cipher.update(bytes.subarray(28)),cipher.final()]);
    return {...identity.parse(info),...JSON.parse(payload.toString())};
  } catch { throw new SshError('SSH-Zugang nicht entschlüsselbar. Bitte neu einrichten.'); }
}

export function saveSsh(ctx:Context,login:Login) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm',key(ctx,true),iv);
  cipher.setAAD(aad(login));
  const {secret,passphrase} = login;
  const data = Buffer.concat([cipher.update(JSON.stringify({secret,passphrase})),cipher.final()]);
  const encrypted = Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64');
  ctx.repo.setKv(slot,JSON.stringify({...identity.parse(login),revision:randomUUID(),encrypted}));
  ctx.repo.logAction(null,null,'ssh_connected',{method:login.method});
}

export function removeSsh(ctx:Context) {
  ctx.repo.deleteKv(slot);
  ctx.repo.logAction(null,null,'ssh_disconnected',{});
}

export async function inspectSsh(ctx:Context,task:Diagnostic) {
  const saved = read(ctx);
  if (!saved) throw new SshError('SSH ist nicht eingerichtet. Einstellungen → Unraid & Docker → SSH-Zugang.');
  const result = await checkSsh(loginFor(ctx,saved),task);
  if (read(ctx)?.revision!==saved.revision) throw new SshError('SSH-Verbindung wurde geändert.');
  ctx.repo.logAction(null,null,'ssh_diagnosis',{type:task.type});
  return result;
}
