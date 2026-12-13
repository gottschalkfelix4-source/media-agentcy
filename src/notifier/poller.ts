import { syncAccounts } from '../server/userImport.js';
import { dailyBackup } from '../db/backups.js';
import { checkFollows } from '../agent/discovery.js';
import { auditLibrary } from './audit.js';
import { handToHermes, hermesAuto, checkStaleHandoffs } from '../agent/hermes.js';
import { notifyAdmins, userLabel, type AppContext } from '../agent/context.js';
import type { BotRequest, Watch } from '../db/repo.js';
import { normalizeTitle } from '../integrations/http.js';
import type { SeerrRequest } from '../integrations/seerr.js';
import { syncRequests } from './requestSync.js';
import { maybeSendDigest } from './digest.js';
import { checkDisruptions } from './outage.js';
import { checkStuckRequests } from './stuck.js';
import { checkCleanupOffers } from './cleanup.js';
import { availabilityKey, ticketFinalKey } from './notifications.js';
import { resolveRequestTickets } from '../agent/tickets.js';
import type { OmbiTvRequest } from '../integrations/ombi.js';

type Job = [name: string, minutes: number, group: string, run: () => Promise<unknown>];

const WATCH_TIMEOUT_HOURS = 72;
const AVAILABLE = 5;
const PARTIAL = 4;

/**
 * Periodically checks:
 * - requests (made via the bot or by linked users on the website) that became available
 * - auto-fix watches (replaced/searched files) that have a file again
 */
export class Poller {
  private timer?: NodeJS.Timeout;
  private initial?: NodeJS.Timeout;
  private active = new Set<string>();
  private lanes = new Set<string>();
  private history = new Map<string, { at: string; ok: boolean; duration: number }[]>();

  constructor(private readonly ctx: AppContext) {}

  private jobs(): Job[] {
    const interval = Math.max(1, this.ctx.config.NOTIFY_POLL_MINUTES);
    return [
      ['health', 1, 'health', () => checkDisruptions(this.ctx)],
      ...(this.ctx.config.ACCOUNT_SYNC ? [['accounts', 360, 'requests', () => syncAccounts(this.ctx, true)] as Job] : []),
      ['request-sync', interval, 'requests', () => this.syncRequests()],
      ['bot-requests', interval, 'requests', () => this.checkBotRequests()],
      ['seerr', interval, 'requests', () => this.checkSeerr()],
      ['ombi', interval, 'requests', () => this.checkOmbi()],
      ['watches', 2, 'repair', () => this.checkWatches()],
      ['hermes', 5, 'repair', () => checkStaleHandoffs(this.ctx)],
      ['stuck-requests', 360, 'requests', () => this.stuckRequests()],
      ['cleanup', 60, 'library', () => checkCleanupOffers(this.ctx, (u, e, t) => this.notify(u, 'cleanup:' + e, e, t, { dedupe: 'once' }))],
      ['digest', 15, 'library', () => maybeSendDigest(this.ctx)],
      ['follows', 60, 'library', () => checkFollows(this.ctx)],
      ['audit', 360, 'library', () => auditLibrary(this.ctx)],
      ['backup', 60, 'maintenance', () => dailyBackup(this.ctx.repo.db, this.ctx.config.dbFile)],
    ];
  }

  status() {
    return this.jobs().map(([name, minutes]) => ({ name, minutes, running: this.active.has(name), history: this.history.get(name) ?? [] }));
  }

  start() {
    const tick = () => void this.runOnce(undefined, true).catch(err => this.ctx.logger.error({ err }, 'Hintergrundaufgaben'));
    this.initial = setTimeout(() => {
      tick();
      this.timer = setInterval(tick, 30000);
    }, 15000);
  }

  stop() {
    clearTimeout(this.initial);
    clearInterval(this.timer);
  }

  get busy() { return this.lanes.size > 0; }
  lastRun?: { at: string; ok: boolean };

  async runOnce(only?: string, scheduled = false) {
    const jobs = this.jobs().filter(([name, minutes, lane]) => {
      if (this.lanes.has(lane)) return false;
      if (only === 'availability') return lane === 'requests' && !['accounts','stuck-requests'].includes(name);
      if (only && name !== only) return false;
      const last = this.history.get(name)?.[0];
      return !scheduled || !last || Date.now() - Date.parse(last.at) >= minutes * 60000 - 1000;
    });
    if (!jobs.length) return false;
    // Keep sync before availability and serialize tasks sharing the same resources.
    await Promise.all([...new Set(jobs.map(j => j[2]))].map(async lane => {
      this.lanes.add(lane);
      try {
        for (const [name, , group, run] of jobs) {
          if (group !== lane) continue;
          this.active.add(name);
          const start = Date.now();
          let ok = true;
          try { await run(); }
          catch (err) {
            ok = false;
            this.ctx.logger.warn({ err, step: name }, 'Poller-Schritt fehlgeschlagen');
          } finally {
            this.active.delete(name);
            const record = { at: new Date().toISOString(), ok, duration: Date.now() - start };
            this.history.set(name, [record, ...(this.history.get(name) ?? [])].slice(0, 10));
          }
        }
      } finally { this.lanes.delete(lane); }
    }));
    this.lastRun = { at: new Date().toISOString(), ok: this.status().every(job => job.history[0]?.ok !== false) };
    void this.ctx.notify.flush().catch(err => this.ctx.logger.warn({ err }, 'Versand fehlgeschlagen'));
    return jobs.every(([name]) => this.history.get(name)?.[0]?.ok);
  }

  private notify(userId: number, key: string, event: string, template: string, opts: { dedupe?: 'once' | number; markKeys?: string[] } = {}) {
    this.ctx.notify.notify({ userId, key, event, template, ...opts });
  }

  /** Deliberately the same for Jellyfin, Plex and Silo users: the bot never names a specific media server here. */
  private availableEvent(title: string, type: string, partial: boolean) {
    const neutral = 'Nenne dabei keinen bestimmten Mediaserver (weder Jellyfin noch Plex noch Silo), sag einfach, dass es jetzt zum Schauen bereitsteht.';
    return partial
      ? {
          event: `Die angefragte Serie "${title}" ist jetzt *teilweise* verfügbar (erste Folgen/Staffeln sind da, der Rest folgt). Sag dem Nutzer kurz Bescheid. ${neutral}`,
          template: `📺 Gute Nachrichten: Die ersten Folgen von *${title}* sind jetzt da, der Rest folgt!`,
        }
      : {
          event: `Die Anfrage "${title}" (${type === 'movie' ? 'Film' : 'Serie'}) ist abgeschlossen und jetzt verfügbar. Sag dem Nutzer kurz und freundlich Bescheid (viel Spaß wünschen). ${neutral}`,
          template: `🎬 *${title}* ist jetzt verfügbar. Viel Spaß beim Schauen!`,
        };
  }

  /** Hängende Anfragen, at most once an hour (each request itself only once a day). */
  private async stuckRequests() {
    const last = this.ctx.repo.getKv('stuck_last_run');
    if (last && Date.now() - Date.parse(last) < 3_600_000) return;
    this.ctx.repo.setKv('stuck_last_run', new Date().toISOString());
    await checkStuckRequests(this.ctx);
  }

  /**
   * Website requests → bot_requests (before the checks, so already finished requests of newly linked users are
   * stored as done instead of being announced). A full pass hourly and whenever account links changed,
   * otherwise only the newest 100.
   */
  private async syncRequests() {
    const { repo } = this.ctx;
    const lastFull = repo.getKv('requests_full_sync');
    const links = repo
      .listUsers('active')
      .map((u) => [u.id, u.seerr_user_id, u.ombi_username, u.jellyfin_username, u.plex_username, u.silo_username].join('|'))
      .join(',');
    const full = !lastFull || Date.now() - Date.parse(lastFull) > 3_600_000 || repo.getKv('requests_sync_links') !== links;
    const res = await syncRequests(this.ctx, { full });
    if (full && !res.errors.length) {
      repo.setKv('requests_full_sync', new Date().toISOString());
      repo.setKv('requests_sync_links', links);
    }
    if (res.errors.length) throw new Error(res.errors.join('; '));
  }

  private async checkBotRequests() {
    const { seerr, ombi } = this.ctx.services;
    const pending = this.ctx.repo.pendingBotRequests();
    if (!pending.length) return;
    let ombiMovies: Awaited<ReturnType<NonNullable<typeof ombi>['movieRequests']>> | undefined;
    let ombiTv: Awaited<ReturnType<NonNullable<typeof ombi>['tvRequests']>> | undefined;

    for (const r of pending) {
      let status: number | undefined;
      if (r.source === 'seerr' && seerr && r.tmdb_id) {
        const d = await seerr.details(r.media_type, r.tmdb_id).catch(() => undefined);
        status = d?.mediaInfo?.status;
      } else if (r.source === 'ombi' && ombi) {
        status = await this.ombiStatus(r, async () => (ombiMovies ??= await ombi.movieRequests()), async () => (ombiTv ??= await ombi.tvRequests())).catch(() => undefined);
      }
      if (status === AVAILABLE) {
        const tickets = resolveRequestTickets(this.ctx.repo, r.user_id, { tmdbId: r.tmdb_id, title: r.title });
        const { event, template } = this.availableEvent(r.title, r.media_type, false);
        this.notify(r.user_id, availabilityKey(r.title, r.tmdb_id, r.media_type), event, template, { markKeys: tickets.map(ticketFinalKey) });
        this.ctx.repo.markBotRequestNotified(r.id);
        if (r.external_id) this.ctx.repo.markNotified(r.source, r.external_id, r.user_id);
      } else if (status === PARTIAL && r.media_type === 'tv' && !this.ctx.repo.wasNotified('partial', String(r.id), r.user_id)) {
        const { event, template } = this.availableEvent(r.title, r.media_type, true);
        this.notify(r.user_id, `partial:${r.id}`, event, template, { dedupe: 'once' });
        this.ctx.repo.markNotified('partial', String(r.id), r.user_id);
      }
    }
  }

  private async ombiStatus(
    r: BotRequest,
    movies: () => Promise<{ theMovieDbId: number; title: string; available: boolean }[]>,
    tv: () => Promise<OmbiTvRequest[]>,
  ) {
    if (r.media_type === 'movie') {
      // tmdb first: an older request for a remake with the same title must not count.
      const list = await movies();
      const m = r.tmdb_id ? list.find((x) => x.theMovieDbId === r.tmdb_id) : list.find((x) => normalizeTitle(x.title) === normalizeTitle(r.title));
      return m?.available ? AVAILABLE : undefined;
    }
    const t = (await tv()).find((x) => normalizeTitle(x.title) === normalizeTitle(r.title));
    if (!t?.childRequests?.length) return undefined;
    if (t.childRequests.every((c) => c.available)) return AVAILABLE;
    if (t.childRequests.some((c) => c.available || c.seasonRequests?.some((se) => se.episodes?.some((e) => e.available)))) return PARTIAL;
    return undefined;
  }

  /** Requests made on the Jellyseerr website by linked users. */
  private async checkSeerr() {
    const { seerr } = this.ctx.services;
    if (!seerr) return;
    const { repo } = this.ctx;
    const requests = await seerr.recentRequests('available', 100);
    const bootstrap = !repo.getKv('seerr_bootstrapped');
    const botRequestIds = new Set(repo.pendingBotRequests().filter((b) => b.source === 'seerr').map((b) => b.external_id));

    for (const req of requests as SeerrRequest[]) {
      if (req.media.status !== AVAILABLE) continue;
      const users = repo.usersBySeerrId(req.requestedBy.id);
      for (const u of users) {
        const key = String(req.id);
        if (repo.wasNotified('seerr', key, u.id)) continue;
        if (bootstrap || botRequestIds.has(key)) { repo.markNotified('seerr', key, u.id); continue; }
        const tickets = resolveRequestTickets(repo, u.id, { tmdbId: req.media.tmdbId });
        const title = await seerr.title(req.media.mediaType, req.media.tmdbId).catch(() => undefined);
        const { event, template } = this.availableEvent(title ?? 'deine Anfrage', req.media.mediaType, false);
        this.notify(u.id, availabilityKey(title, req.media.tmdbId, req.media.mediaType), event, template, { markKeys: tickets.map(ticketFinalKey) });
        repo.markNotified('seerr', key, u.id);
      }
    }
    if (bootstrap) repo.setKv('seerr_bootstrapped', new Date().toISOString());
  }

  /** Requests made on the Ombi website by linked users. */
  private async checkOmbi() {
    const { ombi } = this.ctx.services;
    if (!ombi) return;
    const { repo } = this.ctx;
    const bootstrap = !repo.getKv('ombi_bootstrapped');
    const movies = await ombi.movieRequests();
    for (const m of movies) {
      if (!m.available || !m.requestedUser?.userName) continue;
      for (const u of repo.usersByOmbiName(m.requestedUser.userName)) {
        const key = `movie:${m.id}`;
        if (repo.wasNotified('ombi', key, u.id)) continue;
        if (bootstrap || repo.botRequestsForUser(u.id, 50).some((b) => b.tmdb_id === m.theMovieDbId)) { repo.markNotified('ombi', key, u.id); continue; }
        const tickets = resolveRequestTickets(repo, u.id, { tmdbId: m.theMovieDbId, title: m.title });
        const { event, template } = this.availableEvent(m.title, 'movie', false);
        this.notify(u.id, availabilityKey(m.title, m.theMovieDbId, 'movie'), event, template, { markKeys: tickets.map(ticketFinalKey) });
        repo.markNotified('ombi', key, u.id);
      }
    }
    const tv = await ombi.tvRequests();
    for (const t of tv) {
      for (const c of t.childRequests ?? []) {
        if (!c.available || !c.requestedUser?.userName) continue;
        for (const u of repo.usersByOmbiName(c.requestedUser.userName)) {
          const key = `tv:${c.id}`;
          if (repo.wasNotified('ombi', key, u.id)) continue;
          if (bootstrap || repo.botRequestsForUser(u.id, 50).some((b) => normalizeTitle(b.title) === normalizeTitle(t.title))) { repo.markNotified('ombi', key, u.id); continue; }
          const tickets = resolveRequestTickets(repo, u.id, { title: t.title });
          const { event, template } = this.availableEvent(t.title, 'tv', false);
          this.notify(u.id, availabilityKey(t.title, t.externalProviderId, 'tv'), event, template, { markKeys: tickets.map(ticketFinalKey) });
          repo.markNotified('ombi', key, u.id);
        }
      }
    }
    if (bootstrap) repo.setKv('ombi_bootstrapped', new Date().toISOString());
  }

  /** Auto-fix follow-up: notify the user when the replaced/missing file is there again. */
  private async checkWatches() {
    const { radarr, sonarr } = this.ctx.services;
    const { repo } = this.ctx;
    for (const w of repo.openWatches()) {
      const ref = JSON.parse(w.ref) as { movieId?: number; seriesId?: number; episodeIds?: number[] };
      let done = false;
      try {
        if (w.kind === 'radarr_movie' && radarr && ref.movieId) {
          done = (await radarr.get(ref.movieId)).hasFile;
        } else if (w.kind === 'sonarr_episodes' && sonarr && ref.seriesId && ref.episodeIds) {
          done = await sonarr.episodesHaveFiles(ref.seriesId, ref.episodeIds);
        }
      } catch (err) {
        // E.g. the movie was removed from Radarr. Don't let one watch stop the others; it still expires below.
        this.ctx.logger.warn({ err, watch: w.id }, 'Watch-Prüfung fehlgeschlagen');
      }

      if (done) {
        if (w.ticket_id) {
          repo.updateTicket(w.ticket_id, { status: 'resolved', resolution: 'Neue Datei automatisch heruntergeladen' });
          repo.appendTicketAction(w.ticket_id, 'watch_done', 'Neue Datei ist da');
        }
        this.notify(
          w.user_id,
          `watch:${w.id}:done`,
          `Die neue Version von "${w.label}" ist heruntergeladen${w.ticket_id ? ` (Ticket #${w.ticket_id})` : ''}. Es kann ein paar Minuten dauern, bis sie in der App auftaucht. Sag dem Nutzer Bescheid und bitte ihn, kurz Rückmeldung zu geben, ob es jetzt klappt.`,
          `✅ Die neue Version von *${w.label}* ist da (kann ein paar Minuten dauern, bis sie in der App auftaucht). Sag mir gern, ob jetzt alles klappt!`,
          {
            dedupe: 'once',
            markKeys: [
              ...(w.ticket_id ? [ticketFinalKey(w.ticket_id)] : []),
              availabilityKey(w.label, undefined, w.kind === 'radarr_movie' ? 'movie' : 'tv'),
            ],
          },
        );
        repo.logAction(w.user_id, w.ticket_id, 'repair_verified', { title:w.label });
        repo.closeWatch(w.id);
      } else if (this.expired(w)) {
        repo.closeWatch(w.id);
        if (w.ticket_id) {
          repo.updateTicket(w.ticket_id, { status: 'escalated' });
          const ticket = repo.getTicket(w.ticket_id);
          if (ticket && hermesAuto(this.ctx.config, ticket.severity) && !repo.handoffsForTicket(ticket.id).length)
            await handToHermes(this.ctx, { ticket, note: 'Auto-Fix nach 72 Stunden ohne bestätigte Datei.' });
        }
        const user = repo.getUser(w.user_id);
        await notifyAdmins(
          this.ctx,
          `⏰ Auto-Fix ohne Erfolg: Für "${w.label}"${w.ticket_id ? ` (Ticket #${w.ticket_id})` : ''} von ${user ? userLabel(user) : '?'} wurde nach ${WATCH_TIMEOUT_HOURS}h keine neue Datei gefunden. Bitte manuell prüfen.`,
        );
        this.notify(
          w.user_id,
          `watch:${w.id}:expired`,
          `Für "${w.label}" wurde nach ${WATCH_TIMEOUT_HOURS} Stunden noch keine neue Version gefunden. Der Admin wurde informiert und kümmert sich. Sag dem Nutzer kurz Bescheid.`,
          `Kurzes Update zu *${w.label}*: Ich habe leider noch keine neue Version gefunden. ${this.ctx.config.ADMIN_NAME} ist informiert und kümmert sich darum.`,
          { dedupe: 'once' },
        );
      }
    }
  }

  private expired(w: Watch) {
    return Date.now() - new Date(w.created_at.replace(' ', 'T') + 'Z').getTime() > WATCH_TIMEOUT_HOURS * 3600_000;
  }
}
