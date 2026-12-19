import { createHash } from 'node:crypto';
import ssh2, { type Client } from 'ssh2';
import { z } from 'zod';

export class SshError extends Error {}

export const address = z.object({
  host: z.string().trim().min(1).max(253).regex(/^[a-zA-Z0-9:][a-zA-Z0-9.:-]*$/),
  port: z.number().int().min(1).max(65535),
});
export const identity = address.extend({
  username: z.string().trim().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/),
  method: z.enum(['password','key']),
  fingerprint: z.string().regex(/^SHA256:[A-Za-z0-9+/]{43}$/),
});
export type Identity = z.infer<typeof identity>;
export type Login = Identity & { secret:string; passphrase?:string };
export const diagnostic = z.discriminatedUnion('type', [
  z.strictObject({ type:z.literal('host') }),
  z.strictObject({ type:z.literal('syslog') }),
  z.strictObject({ type:z.literal('docker') }),
  z.strictObject({ type:z.literal('logs'), container:z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/) }),
]);
export type Diagnostic = z.infer<typeof diagnostic>;

function open(target:z.infer<typeof address>, login?:Login):Promise<string|Client> {
  return new Promise((resolve,reject) => {
    const client = new ssh2.Client();
    let settled = false;
    const finish = (result:SshError|string|Client) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (result !== client) client.destroy();
      if (result instanceof SshError) reject(result);
      else resolve(result);
    };
    const timer = setTimeout(()=>finish(new SshError('SSH-Zeitlimit erreicht. Host und Port prüfen.')),12000);
    client.on('error', (err) => finish(new SshError(err.level==='client-authentication'
      ? 'SSH-Anmeldung abgelehnt. Benutzer und Zugangsdaten prüfen.'
      : 'SSH-Verbindung fehlgeschlagen. Host, Port und SSH-Dienst prüfen.')));
    client.once('close',()=>finish(new SshError('SSH-Verbindung geschlossen.')));
    client.once('ready',()=>finish(login ? client : new SshError('Kein Hostschlüssel erhalten.')));
    try {
      client.connect({
        host:target.host, port:target.port, readyTimeout:10000,
        username:login?.username ?? 'fingerprint',
        ...(login?.method==='key' ? {privateKey:login.secret,passphrase:login.passphrase} : {password:login?.secret}),
        hostVerifier(raw:Buffer) {
          const fp = 'SHA256:'+createHash('sha256').update(raw).digest('base64').replace(/=+$/,'');
          if (login && fp===login.fingerprint) return true;
          // Always refuse discovery and mismatches before user authentication.
          finish(login ? new SshError('SSH-Hostschlüssel stimmt nicht überein. Fingerabdruck unabhängig prüfen.') : fp);
          return false;
        },
      });
    } catch { finish(new SshError('SSH-Konfiguration ungültig. Schlüssel und Passphrase prüfen.')); }
  });
}

export async function fingerprint(target:z.infer<typeof address>) {
  const result = await open(target);
  if (typeof result !== 'string') throw new SshError('Kein Fingerabdruck verfügbar.');
  return result;
}

// No caller-supplied shell fragments. Never forward raw output or stderr to the UI or model.
function command(c:Client,cmd:string) {
  return new Promise<string>((resolve,reject)=>{
    const failed = () => reject(new SshError('SSH-Diagnose fehlgeschlagen. Linux-Befehle und Leserechte prüfen.'));
    c.exec(cmd,(err,stream)=>{
      if (err) return failed();
      const parts:Buffer[] = [];
      let size = 0;
      stream.on('data',(data:Buffer)=>{
        if ((size+=data.length)>512*1024) { failed(); stream.destroy(); }
        else parts.push(data);
      });
      stream.stderr.resume();
      stream.on('error',failed);
      stream.on('close',(code:number)=>code===0 ? resolve(Buffer.concat(parts).toString('utf8')) : failed());
    });
  });
}

function summarize(text:string) {
  const patterns = {
    memory:/oom[-_ ]?kill|out of memory|cannot allocate memory/i,
    disk:/no space left|disk full|read-only file system|i\/o error|uncorrectable/i,
    permissions:/permission denied|access denied|eacces/i,
    network:/connection refused|timed? ?out|econnreset|enotfound|network is unreachable/i,
    media:/transcod.*(?:fail|error)|ffmpeg.*(?:fail|error)|failed to initialise vaapi/i,
    other:/error|exception|fatal|panic|failed/i,
  };
  const lines = text.split(/\r?\n/).filter(Boolean);
  return {lines:lines.length, matches:Object.fromEntries(Object.entries(patterns).map(([name,re])=>[name,lines.filter(l=>re.test(l)).length]))};
}

async function diagnose(client:Client,task:Diagnostic) {
  switch(task.type) {
    case 'host': {
      const result = await command(client,"hostname && cat /proc/uptime && cat /proc/loadavg && grep -E '^Mem(Total|Available):' /proc/meminfo");
      const [hostname,uptime,load,total,available] = result.trim().split(/\r?\n/);
      const mem = (s:string) => Number(s?.match(/:\s+([0-9]+)/)?.[1]);
      const uptimeSeconds = Math.floor(Number(uptime?.split(' ')[0]));
      const load1 = Number(load?.split(' ')[0]);
      const ramPercent = Math.round(100*(1-mem(available)/mem(total)));
      if (!/^[\w.-]{1,253}$/.test(hostname) || ![uptimeSeconds,load1,ramPercent].every(Number.isFinite))
        throw new SshError('Unerwartete Antwort. Der SSH-Host muss Linux-Systemdaten bereitstellen.');
      return {hostname,uptimeSeconds,load1,ramPercent};
    }
    case 'docker': {
      const result = await command(client,"docker ps -a --format '{{.Names}} {{.State}}'");
      const rows = result.trim().split(/\r?\n/).filter(Boolean).map(line=>{
        if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]* (created|restarting|running|removing|paused|exited|dead)$/.test(line))
          throw new SshError('Unerwartete Docker-Antwort.');
        const [name,state] = line.split(' ');
        return {name,state};
      });
      return {total:rows.length,containers:rows.slice(0,80)};
    }
    case 'syslog':
      return summarize(await command(client,"tail -n 300 /var/log/syslog"));
    case 'logs':
      return summarize(await command(client,"docker logs --since 15m --tail 300 '"+task.container+"' 2>&1"));
  }
}

export async function checkSsh(login:Login,task:Diagnostic) {
  const checked = diagnostic.parse(task);
  const c = await open(login,login);
  if (typeof c==='string') throw new SshError('SSH-Anmeldung fehlgeschlagen.');
  let timer:NodeJS.Timeout|undefined;
  try {
    return await Promise.race([
      diagnose(c,checked),
      new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new SshError('Zeitlimit bei der SSH-Diagnose.')),10000);}),
    ]);
  } finally { clearTimeout(timer); c.end(); c.destroy(); }
}
