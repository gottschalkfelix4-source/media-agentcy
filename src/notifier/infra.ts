import { readFileSync, writeFileSync } from 'node:fs';
import { z } from 'zod';
import type { AppContext } from '../agent/context.js';
import { defineTool, ToolError } from '../agent/tool.js';

const number = z.number().nonnegative();
const name = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/);
const snapshot = z.object({
  at: number, cpu: number, ram: number, threshold: number, cooldown: number, max: number,
  gpu: z.array(z.object({name:z.string(), busy:number.nullable()})),
  storage: z.array(z.object({mount:z.string(), totalKiB:number.positive(), freeKiB:number})),
  disks: z.array(z.object({name:z.string(),status:z.string(),temp:z.string().optional(),numErrors:z.string().optional()})),
  containers: z.array(z.object({
    name, state:z.string(), health:z.string(), http:number, mode:z.enum(['observe','manual','auto']),
    failures:number, result:z.enum(['','verified','failed','skipped','limited','recovered']),
    cpu:z.string().nullable(), memory:z.string().nullable(),
    logs:z.object({memory:number,disk:number,permissions:number,network:number,other:number}).nullable(),
  })).max(20),
});

export function parseInfra(input:unknown, now=Date.now()) {
  const data = snapshot.parse(input);
  const stale = now-data.at > 180000 || data.at > now+15000;
  const issues:string[] = [];
  if (stale) issues.push('Unraid-Messung veraltet');
  if (data.cpu>=95) issues.push('CPU ab 95 %');
  if (data.ram>=92) issues.push('RAM ab 92 %');
  for (const g of data.gpu) if (g.busy !== null && g.busy>=95) issues.push(g.name+' ab 95 %');
  for (const s of data.storage) if (s.freeKiB/s.totalKiB < 0.1) issues.push(s.mount+' unter 10 % frei');
  for (const d of data.disks) {
    if (Number(d.numErrors)>0 || d.status!=='DISK_OK') issues.push(d.name+' · '+d.status+' · Fehler '+(d.numErrors ?? '?'));
    if (Number(d.temp)>=60) issues.push(d.name+' ab 60 °C');
  }
  for (const c of data.containers) {
    if (c.failures>=data.threshold) issues.push(c.name+' · Dienst nicht verfügbar');
    if (c.logs?.memory || c.logs?.disk || c.logs?.permissions || (c.logs?.network ?? 0)>=5 || (c.logs?.other ?? 0)>=10)
      issues.push(c.name+' · Fehler im Docker-Protokoll');
  }
  return {...data, stale, issues};
}

export function readInfra() {
  try { return parseInfra(JSON.parse(readFileSync('/tmp/agentcy-monitor.json','utf8'))); }
  catch { return undefined; }
}

export function requestRestart(target:string, data=readInfra()) {
  if (!data || data.stale || !data.containers.some(c => c.name===target && c.mode!=='observe' && c.state==='running')) return false;
  try {
    writeFileSync('/tmp/agentcy-request',target+':'+Math.floor(Date.now()/1000),{flag:'wx',mode:0o600});
    return true;
  } catch { return false; }
}

export function reviewInfra(ctx:AppContext, data=readInfra()) {
  // The host monitor is silent. Keep restart outcomes in the activity log only.
  if (!data || data.stale || !data.containers.some(c => c.result)) return;
  const { repo } = ctx;
  if (JSON.parse(repo.getKv('infra:last') ?? 'null')?.at === data.at) return;
  for (const c of data.containers) {
    if (c.result) repo.logAction(null,null,'infra_'+c.result,{container:c.name,http:c.http});
  }
  repo.setKv('infra:last',JSON.stringify({at:data.at}));
}

export const infraReport = defineTool({
  name:'unraid_status',
  description:'Aktuelle Host-Auslastung, GPUs, Speicher, Containerzustand, HTTP-Prüfung aus dem Bot-Netz und Fehlerzahlen der letzten fünf Minuten. Nur lesend.',
  schema:z.object({}),
  async run(_,ctx) {
    if (!ctx.isAdmin) throw new ToolError('Nur Admins.');
    return readInfra() ?? {error:'Keine Messung vom Unraid-Host.'};
  },
});
