import { z } from 'zod';
import { defineTool, ToolError } from './tool.js';
import { accounts } from '../messaging/selfService.js';
import { ApiClient } from '../integrations/http.js';
import type { AppContext } from './context.js';
import type { User } from '../db/repo.js';

export const setup = defineTool({
  name: 'my_access',
  description: 'Eigene Benutzernamen und öffentliche Serveradressen, Anleitung für die Einrichtung auf einem Gerät. Nie Passwörter abfragen.',
  schema: z.object({ device: z.enum(['Fire TV','Apple TV','Android TV','iPhone','Samsung','LG','Browser']).optional() }),
  async run({ device }, ctx) {
    const start = {
      'Fire TV': 'Über Suchen den Amazon Appstore öffnen und nach Jellyfin suchen.',
      'Apple TV': 'Im App Store Swiftfin oder Infuse suchen und eine Medienquelle hinzufügen.',
      'Android TV': 'Im Play Store nach Jellyfin für Android TV suchen.',
      iPhone: 'Im App Store Jellyfin Mobile oder Infuse suchen.',
      Samsung: 'Modell und Baujahr erfragen. Unter Apps nach passendem Client suchen. Falls keiner verfügbar ist, Browser oder Streaming-Stick prüfen.',
      LG: 'LG Content Store öffnen und nach Jellyfin suchen. Falls nicht verfügbar, Browser oder Streaming-Stick prüfen.',
      Browser: 'Die öffentliche Adresse direkt im Browser öffnen.',
    };
    return { accounts: accounts(ctx,ctx.user), device, first: device && start[device],
      steps: ['Dienst klären. Silo zuerst im Browser einrichten. Plex über die Plex-App anmelden.',
        'Bei Jellyfin oder kompatiblem Silo-Client Server hinzufügen und öffentliche Adresse eintragen.',
        'Mit eigenem Benutzernamen und Passwort direkt am Gerät anmelden. Bei vergessenem Passwort /passwort.',
        'Profil auswählen und kurzen Testfilm starten. Bei Fehler nach genauer Meldung fragen.'] };
  },
});

export const viewing = defineTool({
  name: 'my_viewing',
  description: 'Eigene Jellyfin-Fortschritte (resume), Monatsrückblick (month, YYYY-MM) oder persönlicher Erscheinungskalender der Merkliste (calendar). Nur auf Nachfrage.',
  schema: z.object({ action: z.enum(['resume','month','calendar']), month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/).optional(), title: z.string().optional() }),
  async run({ action, month, title }, ctx) {
    if (action === 'calendar') return calendar(ctx,ctx.user);
    const jf = ctx.services.jellyfin;
    if (!jf || !ctx.user.jellyfin_user_id) throw new ToolError('Jellyfin-Verknüpfung fehlt.');
    const rows = await jf.history(ctx.user.jellyfin_user_id, action === 'resume');
    if (action === 'resume') return rows.filter(r => !title || r.title.toLowerCase().includes(title.toLowerCase())).slice(0,12);
    month ??= new Date().toISOString().slice(0,7);
    const played = rows.filter(r => r.date?.startsWith(month!));
    const sampled = JSON.parse(ctx.repo.getKv('watch_time:' + ctx.user.id) ?? 'null');
    const observed = sampled?.account === ctx.user.jellyfin_user_id ? sampled.totals[month] : undefined;
    const genres = new Map<string,number>();
    for (const r of played) for (const g of r.genres) genres.set(g,(genres.get(g) ?? 0)+1);
    return { month, movies: played.filter(r => !r.series).length, episodes: played.filter(r => r.series).length,
      series: [...new Set(played.map(r => r.series).filter(Boolean))].slice(0,20),
      titles: played.filter(r => !r.series).slice(0,20).map(r => r.title),
      genres: [...genres].sort((a,b) => b[1]-a[1]).slice(0,5),
      runtimeMinutes: played.reduce((n,r) => n+r.minutes,0),
      estimatedActiveMinutes: observed ? Math.round(observed/60000) : undefined,
      note: 'runtimeMinutes ist die Summe der Laufzeiten. estimatedActiveMinutes schätzt aktive Zeit ab Zustimmung aus Zehn-Minuten-Stichproben. Letzte Wiedergabe je Titel, maximal 500 zuletzt gesehene Einträge, UTC.' };
  },
});

async function calendar(ctx: AppContext, user: User) {
  const { seerr, sonarr } = ctx.services;
  if (!seerr) throw new ToolError('Seerr fehlt.');
  const follows = ctx.repo.db.prepare('SELECT type,tmdb,title FROM follows WHERE user_id=? ORDER BY title LIMIT 40').all(user.id) as unknown as
    { type:'movie'|'tv'; tmdb:number; title:string }[];
  const result: { date:string; title:string }[] = [];
  const failed: string[] = [];
  const today = new Date().toISOString().slice(0,10);
  for (const f of follows) {
    try {
      const d = await seerr.details(f.type,f.tmdb);
      const date = d.releaseDate || d.firstAirDate;
      if (date && date >= today) result.push({ date, title:f.title });
      if (sonarr && f.type === 'tv') {
        const [s] = await sonarr.find({tmdbId:f.tmdb});
        if (s) for (const ep of await sonarr.episodes(s.sonarrId)) {
          if (ep.airDateUtc && ep.airDateUtc.slice(0,10) >= today && ep.seasonNumber > 0)
            result.push({date:ep.airDateUtc, title:f.title + ' S' + ep.seasonNumber + 'E' + ep.episodeNumber});
        }
      }
    } catch { failed.push(f.title); }
  }
  return { upcoming:result.sort((a,b) => a.date.localeCompare(b.date)).slice(0,30), failed, checked:follows.length };
}

export const languages = defineTool({
  name:'audio_tracks',
  description:'Tonspuren und Untertitel ohne Ticket prüfen. Bei fehlender Sprache erst nach Zustimmung upgrade=true setzen. Startet eine neue Suche unter den vorhandenen Qualitäts- und Sprachprofilen, ohne die Datei zu löschen.',
  schema:z.object({type:z.enum(['movie','tv']),tmdb:z.number().int().positive(),season:z.number().int().nonnegative().optional(),
    episode:z.number().int().positive().optional(),upgrade:z.boolean().default(false)}),
  async run({type,tmdb,season,episode,upgrade},ctx) {
    const {radarr,sonarr} = ctx.services;
    const key = 'upgrade:' + [type,tmdb,season,episode].join(':');
    let search: () => Promise<unknown>;
    let tracks;
    if (type === 'movie') {
      const movies = await radarr?.find({tmdbId:tmdb});
      if (!radarr || movies?.length !== 1 || !movies[0].file) throw new ToolError('Keine eindeutige Datei. Bitte media_list info verwenden.');
      const {languages,audio,subtitles} = movies[0].file;
      tracks = {languages,audio,subtitles};
      search = () => radarr.search(movies[0].radarrId);
    } else {
      const series = await sonarr?.find({tmdbId:tmdb});
      if (!sonarr || series?.length !== 1 || season === undefined || !episode) throw new ToolError('Serie, Staffel und Folge erforderlich.');
      const eps = await sonarr.episodeDetails(series[0].sonarrId,season,episode);
      if (eps.length !== 1 || !eps[0].file) throw new ToolError('Keine eindeutige Folgendatei.');
      const {languages,audio,subtitles} = eps[0].file;
      tracks = {languages,audio,subtitles};
      search = () => sonarr.searchEpisodes([eps[0].episodeId]);
    }
    if (!upgrade) return tracks;
    if (Number(ctx.repo.getKv(key)) > Date.now()) throw new ToolError('Suche bereits angefordert.');
    ctx.repo.setKv(key,String(Date.now()+3600000));
    await search();
    ctx.repo.logAction(ctx.user.id,null,'language_upgrade',{type,tmdb,season,episode});
    return {...tracks,searchRequested:true,note:'Die konfigurierten Profile entscheiden über einen Austausch. Sprache nicht garantiert.'};
  },
});

export const subtitles = defineTool({
  name: 'find_subtitles',
  description: 'Auf ausdrücklichen Wunsch über Bazarr Untertitel suchen und herunterladen. TMDB-ID aus search_media, bei Serien auch Staffel und Folge. Sprache als ISO-639-1.',
  schema: z.object({ type:z.enum(['movie','tv']), tmdb:z.number().int().positive(), language:z.string().regex(/^[a-z]{2}$/).default('de'),
    season:z.number().int().nonnegative().optional(), episode:z.number().int().positive().optional() }),
  async run({ type,tmdb,language,season,episode }, ctx) {
    const { BAZARR_URL, BAZARR_API_KEY } = ctx.config;
    if (!BAZARR_URL || !BAZARR_API_KEY) throw new ToolError('Bazarr fehlt.');
    const api = new ApiClient({ service:'Bazarr', baseUrl:BAZARR_URL.replace(/\/+$/,'')+'/api', headers:{ 'X-API-KEY':BAZARR_API_KEY } });
    const query: Record<string,string|number> = { language, forced:'false', hi:'false' };
    if (type === 'movie') {
      const movie = (await ctx.services.radarr?.allMovies())?.filter(m => m.tmdbId === tmdb && m.hasFile);
      if (movie?.length !== 1) throw new ToolError('Keine eindeutige Filmdatei in Radarr.');
      query.radarrid = movie[0].id;
    } else {
      const sonarr = ctx.services.sonarr;
      const series = await sonarr?.find({ tmdbId:tmdb });
      if (!sonarr || series?.length !== 1 || season === undefined || !episode) throw new ToolError('Eindeutige Serie, Staffel und Folge erforderlich.');
      query.seriesid = series[0].sonarrId;
      const ep = (await sonarr.episodes(query.seriesid,season)).find(e => e.seasonNumber === season && e.episodeNumber === episode && e.hasFile);
      if (!ep) throw new ToolError('Folgendatei fehlt.');
      query.episodeid = ep.id;
    }
    const key = 'bazarr:' + JSON.stringify(query);
    if (Number(ctx.repo.getKv(key)) > Date.now()) throw new ToolError('Suche bereits angefordert.');
    ctx.repo.setKv(key,String(Date.now()+600000));
    try {
      await api.request('PATCH',type === 'movie' ? '/movies/subtitles' : '/episodes/subtitles',{ query });
      ctx.repo.logAction(ctx.user.id,null,'subtitle_search',{type,tmdb,season,episode,language});
      return { requested:true, note:'Suche angestoßen, Download noch nicht bestätigt.' };
    } catch {
      ctx.repo.deleteKv(key);
      throw new ToolError('Bazarr konnte die Suche nicht bestätigen.');
    }
  },
});

export const suggestions = defineTool({
  name:'discover_new',
  description:'Noch nicht angefragte Vorschläge von Seerr passend zu einem Lieblingstitel oder Merkliste. Bei Interesse erst search_media und confirm_media, keine automatische Bestellung.',
  schema:z.object({ type:z.enum(['movie','tv']), tmdb:z.number().int().positive() }),
  async run({type,tmdb},ctx) {
    const seerr = ctx.services.seerr;
    if (!seerr) throw new ToolError('Seerr fehlt.');
    const data = await seerr.api.get<{results:{id:number;title?:string;name?:string;overview?:string;mediaInfo?:{status:number}}[]}>(
      '/' + type + '/' + tmdb + '/recommendations',{language:'de'});
    return data.results.filter(r => !r.mediaInfo || r.mediaInfo.status <= 1).slice(0,8)
      .map(r => ({tmdb:r.id,title:r.title || r.name,overview:r.overview?.slice(0,220)}));
  },
});
