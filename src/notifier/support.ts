import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { AppContext } from '../agent/context.js';
import { defineTool, ToolError } from '../agent/tool.js';
import { formatBytes, normalizeTitle } from '../integrations/http.js';
import { pingAll } from '../integrations/index.js';
import { readInfra } from './infra.js';

const day = 86400000;
function notice(ctx: AppContext, userId:number, key:string, text:string, dedupe = day) {
  ctx.notify.notify({ userId, key, template:text, event:text, mode:'template', dedupe });
}

export async function ticketReview(ctx:AppContext) {
  const { repo } = ctx;
  const solved = repo.db.prepare("SELECT id,user_id,title FROM tickets WHERE status='resolved' AND resolved_at BETWEEN datetime('now','-2 days') AND datetime('now','-6 hours')").all();
  for (const t of ctx.config.SUPPORT_FOLLOWUP === false ? [] : solved) {
    const user = repo.getUser(Number(t.user_id));
    if (user?.status !== 'active' || user.bot_paused) continue;
    notice(ctx,user.id,'feedback:' + t.id, 'Funktioniert „' + t.title + '“ inzwischen? Antworte mit /gelöst ' + t.id + ' oder /offen ' + t.id + '.', 3*day);
  }
  const reports = repo.db.prepare("SELECT user_id,title,category,media_ref FROM tickets WHERE created_at>=datetime('now','-2 hours') AND status IN ('open','escalated','auto_fixing')").all();
  const groups = new Map<string,Set<number>>();
  for (const t of reports) {
    let media;
    try { media = t.media_ref ? JSON.parse(String(t.media_ref)) : null; } catch { media = null; }
    const topic = t.category + ' · ' + normalizeTitle(String(media?.title || t.title));
    const users = groups.get(topic) ?? new Set<number>();
    users.add(Number(t.user_id));
    groups.set(topic,users);
  }
  for (const [topic,users] of groups) if (users.size >= 2) {
    for (const admin of repo.listAdmins()) notice(ctx,admin.id,'cluster:' + topic,
      users.size + ' Nutzer melden innerhalb von zwei Stunden „' + topic + '“. Bitte auf eine gemeinsame Störung prüfen.', 2*3600000);
  }
}

export const solutions = defineTool({
  name:'proven_solutions',
  description:'Frühere vom Nutzer bestätigte Lösungen für ähnliche Fehler. Nur eigene Ticketdetails. Übergreifend nur anonyme Häufigkeiten erfolgreicher Reparaturarten.',
  schema:z.object({ query:z.string().min(2).max(100) }),
  async run({query},ctx) {
    const terms = normalizeTitle(query).split(' ').filter(t => t.length > 2);
    const rows = ctx.repo.db.prepare("SELECT t.user_id,t.title,t.category,t.resolution,t.actions FROM tickets t WHERE t.status='closed' AND EXISTS (SELECT 1 FROM action_log a WHERE a.ticket_id=t.id AND a.action='solution_confirmed') ORDER BY t.id DESC LIMIT 500").all();
    const counts = new Map<string,number>();
    const own:unknown[] = [];
    for (const r of rows) {
      if (!terms.some(term => normalizeTitle(r.title+' '+r.category).includes(term))) continue;
      if (r.user_id === ctx.user.id && own.length < 4) own.push({title:r.title,solution:r.resolution});
      const actions = JSON.parse(String(r.actions)) as {action:string}[];
      for (const action of new Set(actions.map(a => a.action))) {
        const kind = /rescan|scan_library/i.test(action) ? 'Bibliothek neu einlesen' : /refresh/i.test(action) ? 'Metadaten aktualisieren'
          : /replace|ersetzen/i.test(action) ? 'Datei ersetzen' : /search|suchen/i.test(action) ? 'Neue Suche' : '';
        if (kind) counts.set(kind,(counts.get(kind) ?? 0)+1);
      }
    }
    return {own, confirmedActions:[...counts].sort((a,b) => b[1]-a[1])};
  },
});

type Stream = { user?: string; device?:string; playing?:string; service:string };
async function streams(ctx:AppContext) {
  const {jellyfin,plex,silo} = ctx.services;
  const parts = await Promise.allSettled([
    jellyfin?.sessions().then(rows => rows.filter(s => !s.paused).map(s => ({service:'Jellyfin',user:s.user,device:s.device,playing:s.nowPlaying}))),
    plex?.sessions().then(rows => rows.filter(s => s.state !== 'paused').map(s => ({service:'Plex',user:s.user,device:s.player,playing:s.title}))),
    silo?.sessions().then(rows => rows.filter(s => !s.paused).map(s => ({service:'Silo',user:s.user,device:s.client,playing:s.title}))),
  ]);
  return parts.flatMap(p => p.status === 'fulfilled' ? p.value ?? [] : []) as Stream[];
}

export async function playbackReview(ctx:AppContext) {
  const {repo,services} = ctx;
  if (ctx.config.PLAYBACK_REVIEW === false) {
    repo.deleteKv('recent_clients');
    return;
  }
  const active = await streams(ctx);
  const devices = new Map<string,string[]>();
  for (const s of active) {
    if (!s.user || !s.playing) continue;
    const key = s.service + ' · ' + s.user;
    const list = devices.get(key) ?? [];
    list.push(createHash('sha256').update(s.device || 'unknown').digest('hex').slice(0,16));
    devices.set(key,list);
  }
  const now = Date.now();
  // Only count short contiguous intervals. A restart or outage must never be treated as viewing time.
  const month = new Date(now).toISOString().slice(0,7);
  for (const u of repo.listUsers('active')) {
    if (!u.jellyfin_username || !u.jellyfin_user_id || repo.getKv('sample_playback:' + u.id) !== u.jellyfin_user_id) continue;
    const playing = active.some(s => s.service === 'Jellyfin' && s.playing && s.user?.toLowerCase() === u.jellyfin_username!.toLowerCase());
    const key = 'watch_time:' + u.id;
    const prev = JSON.parse(repo.getKv(key) ?? 'null');
    const stats = prev?.account === u.jellyfin_user_id ? prev : { account:u.jellyfin_user_id, totals:{} };
    const elapsed = now - stats.last;
    if (playing && stats.playing && elapsed > 0 && elapsed < 15*60000 && stats.month === month)
      stats.totals[month] = (stats.totals[month] ?? 0) + elapsed;
    for (const old of Object.keys(stats.totals).sort().slice(0,-12)) delete stats.totals[old];
    repo.setKv(key,JSON.stringify({...stats,playing,last:now,month}));
  }
  const recent = (JSON.parse(repo.getKv('recent_clients') ?? '[]') as [string,string,number][])
    .filter(([, ,time]) => now-time < day);
  for (const [key,clients] of devices) {
    for (const client of clients) if (!recent.some(([k,c]) => k === key && c === client)) recent.push([key,client,now]);
    const distinct = recent.filter(([k]) => k === key).length;
    if (clients.length >= 3 || distinct >= 5) for (const admin of repo.listAdmins()) {
      notice(ctx,admin.id,'streams:' + key, key + ' · ' + clients.length + ' parallele Wiedergaben, ' + distinct
        + ' verschiedene Gerätenamen in 24 h. Bitte prüfen, auch ein Haushalt kann das erklären.');
    }
  }
  repo.setKv('recent_clients',JSON.stringify(recent));
  if (!services.jellyfin?.api) return;
  const entries = await services.jellyfin.api.get<{ Items:{ UserId?:string; Type:string; Name:string; Severity:string; Date:string }[] }>(
    '/System/ActivityLog/Entries',{limit:200,minDate:new Date(now-3600000).toISOString(),hasUserId:true});
  for (const u of repo.listUsers('active')) {
    if (!u.jellyfin_user_id || u.bot_paused) continue;
    const failures = entries.Items.filter(e => e.UserId?.replaceAll('-','').toLowerCase() === u.jellyfin_user_id!.replaceAll('-','').toLowerCase()
      && Date.parse(e.Date) >= now-3600000 && /playback|wiedergabe|transcod/i.test(e.Type+' '+e.Name)
      && /error|fail|fehler/i.test(e.Severity+' '+e.Type+' '+e.Name));
    if (failures.length >= 2) notice(ctx,u.id,'playback-help','Jellyfin meldet wiederholt Wiedergabefehler. Soll ich helfen? Schreib mir bitte, welche App und welchen Titel du nutzt.');
  }
}

async function inactive(ctx:AppContext, days:number) {
  const before = Date.now()-days*day;
  const {jellyfin,silo} = ctx.services;
  const jf = (await jellyfin?.users() ?? []).filter(u => !u.admin && !u.disabled && u.lastActivity && Date.parse(u.lastActivity)<before);
  const si = (await silo?.users() ?? []).filter(u => !u.owner && !u.admin && !u.disabled && u.lastActivity && Date.parse(u.lastActivity)<before);
  return { days, jellyfin:jf.map(u => [u.name,u.lastActivity]), silo:si.map(u => [u.username,u.lastActivity]), note:'Letzte Kontoaktivität laut Server. Unbekannte Daten ausgelassen.' };
}

async function storage(ctx:AppContext) {
  const {radarr,sonarr,jellyfin} = ctx.services;
  const movies = (await radarr?.allMovies() ?? []).filter(m => m.hasFile);
  const series = await sonarr?.allSeries() ?? [];
  const top = [...movies.map(m => ({title:m.title,bytes:m.movieFile?.size ?? 0,tmdb:m.tmdbId})),
    ...series.map(s => ({title:s.title,bytes:s.statistics?.sizeOnDisk ?? 0,tmdb:0}))]
    .sort((a,b) => b.bytes-a.bytes).slice(0,12);
  const seen = new Set<number>();
  const duplicates = movies.filter(m => {
    if (!m.tmdbId) return false;
    if (seen.has(m.tmdbId)) return true;
    seen.add(m.tmdbId);
    return false;
  }).map(m => m.title);
  const users = jellyfin ? (await jellyfin.users()).filter(u => !u.disabled) : [];
  const candidates = [];
  for (const item of top) {
    let noPlay: boolean | undefined;
    if (jellyfin && item.tmdb) {
      const match = await jellyfin.findByTmdb('movie',item.tmdb,item.title);
      if (match?.versions && match.versions.length > 1) duplicates.push(item.title + ' (mehrere Versionen)');
      if (match && users.length && users.length <= 30) {
        const states = await Promise.all(users.map(u => jellyfin.watchState(u.id,match.id,'movie').catch(() => undefined)));
        noPlay = states.every(s => s && s.total > 0 && !s.played && !s.lastPlayed);
      }
    }
    candidates.push({title:item.title,size:formatBytes(item.bytes),noJellyfinPlayRecorded:noPlay});
  }
  return { candidates,duplicates, note:'Nur Prüfhinweise. Andere Server und unbekannte Wiedergaben berücksichtigen. Keine automatische Löschung.' };
}

export async function morning(ctx:AppContext, force=false) {
  const now = new Date();
  const date = now.toDateString();
  if (!force && (now.getHours() !== ctx.config.MORNING_HOUR || ctx.repo.getKv('morning') === date || !ctx.repo.listAdmins().length)) return;
  const status = await pingAll(ctx.services);
  const services = Object.entries(status).map(([k,v]) => k + ' ' + (v.startsWith('ok') ? '✓' : 'Fehler'));
  const tickets = ctx.repo.countTicketsByStatus().filter(t => !['closed','resolved'].includes(t.status)).reduce((n,t) => n+t.c,0);
  const audit = JSON.parse(ctx.repo.getKv('audit_result') ?? 'null');
  const queues = await Promise.all([ctx.services.radarr,ctx.services.sonarr].map(async s => s ? s.queue().then(q => q.length).catch(() => '?') : '–'));
  const infra = force ? readInfra() : undefined;
  const text = ['Guten Morgen! ' + now.toLocaleDateString('de-DE'),services.join(' · '),
    ...(infra ? [infra.stale ? 'Unraid-Messung veraltet' : 'Unraid · CPU ' + infra.cpu + ' % · RAM ' + infra.ram + ' % · ' + infra.issues.length + ' Hinweise'] : []),
    'Offene Tickets: ' + tickets, 'Downloads Filme / Serien: ' + queues.join(' / '),
    audit ? 'Prüfung vom ' + new Date(audit.at).toLocaleString('de-DE') + ' · ' + audit.count + ' Hinweise\n' + audit.disks.slice(0,6).join('\n') : 'Noch keine Speicherprüfung.'].join('\n');
  if (!force) {
    for (const admin of ctx.repo.listAdmins()) notice(ctx,admin.id,'morning:' + date,text);
    ctx.repo.setKv('morning',date);
  }
  return text;
}

export const reports = defineTool({
  name:'server_report',
  description:'Admin-Berichte für inaktive Konten (Standard 90 Tage), Speicherplatz mit Prüfvorschlägen, letzte Qualitätsprüfung und Morgenbericht.',
  schema:z.object({ report:z.enum(['inactive','storage','quality','morning']), days:z.number().int().min(1).max(3650).default(90) }),
  async run({report,days},ctx) {
    if (!ctx.isAdmin) throw new ToolError('Nur Admins.');
    switch(report) {
      case 'inactive': return inactive(ctx,days);
      case 'storage': return storage(ctx);
      case 'quality': return JSON.parse(ctx.repo.getKv('audit_result') ?? 'null') ?? 'Noch keine Prüfung.';
      case 'morning': return morning(ctx,true);
    }
  },
});
