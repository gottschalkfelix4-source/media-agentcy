import { checkFile } from './mediaCheck.js';
import type { AppContext } from '../agent/context.js';

export async function auditLibrary(ctx: AppContext) {
  const { radarr, sonarr, jellyfin } = ctx.services;
  const checks = new Map<number, string[]>(JSON.parse(ctx.repo.getKv('media_checks') ?? '[]'));
  const findings: string[] = [];
  const disks: string[] = [];
  const errors: string[] = [];
  for (const [name, service] of [['Radarr',radarr],['Sonarr',sonarr]] as const) {
    if (!service) continue;
    try {
      for (const disk of await service.diskSpace()) {
        disks.push(name + ' · ' + disk.path + ' · ' + disk.free + ' frei von ' + disk.total);
        if (disk.freePercent !== null && disk.freePercent < 10) findings.push(name + ' · Wenig Speicher auf ' + disk.path);
      }
      for (const item of await service.queue()) {
        if (item.problems.length || /warning|error/i.test(item.health ?? ''))
          findings.push(name + ' · Download oder Import prüfen · ' + item.title);
      }
      for (const item of await service.health()) {
        if (/warning|error/i.test(item.type)) findings.push(name + ' · ' + item.message);
      }
    } catch { errors.push(name + ' · Betriebsdaten nicht erreichbar'); }
  }
  if (sonarr) {
    try {
      const shows = await sonarr.allSeries();
      for (const s of shows) {
        if (s.monitored && s.statistics && s.statistics.episodeFileCount < s.statistics.episodeCount)
          findings.push('Fehlende Episoden · ' + s.title);
      }
      const previous = new Map<number,string[]>(JSON.parse(ctx.repo.getKv('episode_checks') ?? '[]'));
      const ids = new Set(shows.map(s => s.id));
      for (const id of previous.keys()) if (!ids.has(id)) previous.delete(id);
      const start = Number(ctx.repo.getKv('series_cursor') ?? 0) % (shows.length || 1);
      for (const s of shows.slice(start,start+4)) {
        const files = await sonarr.episodeFiles(s.id);
        const issues: string[] = [];
        const empty = files.filter(f => f.size === 0).length;
        const audio = files.filter(f => f.languages?.length && !f.languages.some(l => /german|deutsch/i.test(l.name))).length;
        if (empty) issues.push('Leere Folgendateien · ' + s.title + ' · ' + empty);
        if (audio) issues.push('Deutschen Ton prüfen · ' + s.title + ' · ' + audio + ' Folgen');
        if (ctx.config.MEDIA_CHECK_ROOT) {
          for (const file of files.slice(0,5)) if (file.path) {
            const result = await checkFile(ctx.config.MEDIA_CHECK_ROOT,file.path);
            if (result) issues.push(result + ' · ' + s.title);
          }
        }
        if (issues.length) previous.set(s.id,issues);
        else previous.delete(s.id);
      }
      ctx.repo.setKv('series_cursor',String(start+4 >= shows.length ? 0 : start+4));
      ctx.repo.setKv('episode_checks',JSON.stringify([...previous]));
      findings.push(...[...previous.values()].flat());
    } catch { errors.push('Sonarr · Serienprüfung fehlgeschlagen'); }
  }
  if (radarr) {
    try {
      const movies = (await radarr.allMovies()).filter(m => m.hasFile);
      const start = Number(ctx.repo.getKv('audit_cursor') || 0) % (movies.length || 1);
      for (const m of movies) {
        const file = m.movieFile;
        if (file?.size === 0 || !file) findings.push('Datei prüfen · ' + m.title);
        if (file?.languages?.length && !file.languages.some(l => /german|deutsch/i.test(l.name))) findings.push('Deutsche Tonspur prüfen · ' + m.title);
      }
      const ids = new Set(movies.map(m => m.id));
      for (const id of checks.keys()) if (!ids.has(id)) checks.delete(id);
      if (jellyfin || ctx.config.MEDIA_CHECK_ROOT) {
        for (const m of movies.slice(start,start + 20)) {
          const issues: string[] = [];
          if (ctx.config.MEDIA_CHECK_ROOT && m.movieFile?.path) {
            const result = await checkFile(ctx.config.MEDIA_CHECK_ROOT, m.movieFile.path);
            if (result) issues.push(result + ' · ' + m.title);
          }
          if (jellyfin && !(await jellyfin.findByTmdb('movie',m.tmdbId,m.title))) issues.push('Jellyfin findet den Film nicht · ' + m.title);
          if (issues.length) checks.set(m.id,issues);
          else checks.delete(m.id);
        }
        ctx.repo.setKv('media_checks', JSON.stringify([...checks]));
        findings.unshift(...[...checks.values()].flat());
        ctx.repo.setKv('audit_cursor', String(start + 20 >= movies.length ? 0 : start + 20));
      }
    } catch { errors.push('Radarr oder Jellyfin · Filmprüfung fehlgeschlagen'); }
  }
  ctx.repo.setKv('audit_result', JSON.stringify({ at: Date.now(), disks, findings: [...errors,...findings].slice(0,200), count: errors.length + findings.length }));
  if (errors.length) throw Error(errors.join(', '));
}
