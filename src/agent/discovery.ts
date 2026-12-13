import { z } from 'zod';
import { defineTool, ToolError } from './tool.js';
import type { AppContext } from './context.js';
import type { SeerrClient } from '../integrations/seerr.js';
import { availabilityKey } from '../notifier/notifications.js';

type Follow = { user_id: number; type: 'tv' | 'movie'; tmdb: number; title: string; state: string };

function snapshot(d: Awaited<ReturnType<SeerrClient['details']>>) {
  const date = d.releaseDate || d.firstAirDate;
  return {
    released: !!date && date <= new Date().toISOString().slice(0, 10),
    available: d.mediaInfo?.status === 5,
    seasons: d.mediaInfo?.seasons?.filter(s => s.seasonNumber > 0 && s.status === 5).map(s => s.seasonNumber) ?? [],
  };
}

export const discovery = defineTool({
  name: 'media_list',
  description: 'Eigene Merkliste anzeigen (list), hinzufügen (follow), entfernen (remove) oder Titelinfos mit Trailer und Versionen (info). TMDB-ID aus search_media.',
  schema: z.object({ action: z.enum(['list','follow','remove','info']), type: z.enum(['tv','movie']).optional(), tmdb: z.number().int().positive().optional() }),
  async run({ action, type, tmdb }, ctx) {
    const { db } = ctx.repo;
    const id = ctx.user.id;
    if (action === 'list') return db.prepare('SELECT type, tmdb, title FROM follows WHERE user_id=?').all(id);
    if (!type || !tmdb) throw new ToolError('Medientyp und TMDB-ID fehlen.');
    if (action === 'remove') return { removed: !!db.prepare('DELETE FROM follows WHERE user_id=? AND type=? AND tmdb=?').run(id,type,tmdb).changes };
    const { seerr, jellyfin } = ctx.services;
    if (!seerr) throw new ToolError('Für diese Funktion wird Jellyseerr oder Overseerr benötigt.');
    if (action === 'info') {
      const card = await seerr.card(type, tmdb);
      const versions = ctx.user.jellyfin_user_id ? await jellyfin?.userVersions(ctx.user.jellyfin_user_id, type, card.title, tmdb) : undefined;
      return { ...card, versions };
    }
    const d = await seerr.details(type, tmdb);
    const title = d.title ?? d.name ?? String(tmdb);
    db.prepare('INSERT OR IGNORE INTO follows VALUES(?,?,?,?,?)').run(id,type,tmdb,title,JSON.stringify(snapshot(d)));
    return { following: title };
  },
});

export const recommendations = defineTool({
  name: 'recommendations',
  description: 'Jellyfin-Filmvorschläge. history nur nach Zustimmung zum Ausblenden gesehener Titel. preferences enthält einzelne Genres, Darsteller und Sprachcodes.',
  schema: z.object({ history: z.boolean().default(false), preferences: z.array(z.string().min(2)).max(12).default([]) }),
  async run({ history, preferences }, ctx) {
    const jf = ctx.services.jellyfin;
    if (!jf || !ctx.user.jellyfin_user_id) throw new ToolError('Ein verknüpftes Jellyfin-Konto wird benötigt.');
    if (history && ctx.repo.getKv('recommend_history:' + ctx.user.id) !== '1')
      throw new ToolError('Zum Ausblenden gesehener Titel erst mit /verlauf an zustimmen. Widerruf mit /verlauf aus.');
    const movies = await jf.suggestions(ctx.user.jellyfin_user_id, history);
    const score = (m: typeof movies[number]) => preferences.filter(p => JSON.stringify(m).toLowerCase().includes(p.toLowerCase())).length;
    return movies.sort((a,b) => score(b) - score(a)).slice(0,8);
  },
});

export async function checkFollows(ctx: AppContext) {
  const { seerr } = ctx.services;
  if (!seerr) return;
  const db = ctx.repo.db;
  const rows = db.prepare("SELECT f.* FROM follows f JOIN users u ON u.id=f.user_id WHERE u.status='active'").all() as unknown as Follow[];
  let errors = 0;
  for (const row of rows) {
    try {
      const next = snapshot(await seerr.details(row.type, row.tmdb));
      const prev = JSON.parse(row.state) as typeof next;
      const seasons = next.seasons.filter(n => !prev.seasons.includes(n));
      const available = next.available && !prev.available;
      const message = available && seasons.length ? 'jetzt vollständig verfügbar, neu dabei Staffel ' + seasons.join(', ') : available ? 'jetzt verfügbar' : seasons.length ? 'neu verfügbar – Staffel ' + seasons.join(', ') : next.released && !prev.released ? 'heute oder kürzlich erschienen' : '';
      const args = [row.user_id,row.type,row.tmdb];
      if (!db.prepare('SELECT 1 FROM follows WHERE user_id=? AND type=? AND tmdb=?').get(...args)) continue;
      if (message) {
        const text = row.title + ' · ' + message + '.';
        ctx.notify.notify({ userId: row.user_id, key: available ? availabilityKey(row.title,row.tmdb,row.type) : 'follow:' + row.type + row.tmdb + message,
          template: text, event: text, mode: 'template' });
      }
      db.prepare('UPDATE follows SET state=? WHERE user_id=? AND type=? AND tmdb=?').run(JSON.stringify(next), ...args);
    } catch { errors++; }
  }
  if (errors) throw Error(errors + ' Merklisteinträge konnten nicht geprüft werden');
}
