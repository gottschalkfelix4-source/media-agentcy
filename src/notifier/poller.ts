import { syncAccounts } from '../server/userImport.js';
import { dailyBackup } from '../db/backups.js';
import { checkFollows } from '../agent/discovery.js';
import { auditLibrary } from './audit.js';
import { morning, playbackReview, ticketReview } from './support.js';
import { reviewInfra } from './infra.js';
import { notifyAdmins, userLabel, type AppContext } from '../agent/context.js';
import type { BotRequest, Watch } from '../db/repo.js';
import { hasRequestOwner, linkedOwner, ombiKey, ombiParentOrder, ownsRequest, sameMedia, seerrKey, seerrRef } from '../db/requestOwnership.js';
import { ApiError } from '../integrations/http.js';
import { requestBatch, syncRequests, type RequestBatch } from './requestSync.js';
import { maybeSendDigest } from './digest.js';
import { checkDisruptions } from './outage.js';
import { checkStuckRequests } from './stuck.js';
import { checkCleanupOffers } from './cleanup.js';
import { availabilityKey, ticketFinalKey } from './notifications.js';
import { resolveRequestTickets } from '../agent/tickets.js';
import type { OmbiMovieRequest, OmbiTvRequest } from '../integrations/ombi.js';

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
    const batch = requestBatch(this.ctx.services);
    return [
      ['health', 1, 'health', () => checkDisruptions(this.ctx)],
      ['infra', 0.5, 'infra', async () => reviewInfra(this.ctx)],
      ['feedback', 15, 'support', () => ticketReview(this.ctx)],
      ['playback', 10, 'support', () => playbackReview(this.ctx)],
      ['morning', 15, 'support', () => morning(this.ctx)],
      ...(this.ctx.config.ACCOUNT_SYNC ? [['accounts', 360, 'requests', () => syncAccounts(this.ctx, true)] as Job] : []),
      ['request-sync', interval, 'requests', () => this.syncRequests(batch)],
      ['bot-requests', interval, 'requests', () => this.checkBotRequests(batch)],
      ['seerr', interval, 'requests', () => this.checkBotRequests(batch, 'seerr')],
      ['ombi', interval, 'requests', () => this.checkBotRequests(batch, 'ombi')],
      ['watches', 2, 'repair', () => this.checkWatches()],
      ['stuck-requests', 360, 'requests', () => this.stuckRequests()],
      ['cleanup', 60, 'library', () => checkCleanupOffers(this.ctx, (userId, event, template, requestId, offerId) =>
        this.ctx.notify.notify({ userId, key: 'cleanup:' + offerId, event, template, requestId, dedupe: 'once' }))],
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

  private notify(userId: number, key: string, event: string, template: string, opts: { dedupe?: 'once' | number; markKeys?: string[]; requestId?: number } = {}) {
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

  /** Manual import uses the same lock but never starts delivery. */
  async syncWebsite() {
    if (this.lanes.has('requests')) return;
    this.lanes.add('requests');
    try { return await syncRequests(this.ctx, { full: true }); }
    finally { this.lanes.delete('requests'); }
  }

  /** Refresh all pages hourly and whenever links change. Otherwise only read the latest 100. */
  private async syncRequests(batch: RequestBatch) {
    const { repo } = this.ctx;
    const lastFull = repo.getKv('requests_full_sync');
    const links = repo
      .listUsers()
      .map((u) => [u.id, u.status, u.seerr_user_id, u.ombi_username].join('|'))
      .join(',');
    const full = !lastFull || Date.now() - Date.parse(lastFull) > 3_600_000 || repo.getKv('requests_sync_links') !== links;
    const res = await syncRequests(this.ctx, { full, batch });
    if (full && !res.errors.length) {
      repo.setKv('requests_full_sync', new Date().toISOString());
      repo.setKv('requests_sync_links', links);
    }
    if (res.errors.length) throw new Error(res.errors.join('; '));
  }

  /** All three jobs use the same local order and ownership checks. No independent web broadcast. */
  private async checkBotRequests(batch: RequestBatch, webSource?: BotRequest['source']) {
    const { repo, services } = this.ctx;
    if (batch.services !== services) return;
    const { seerr } = services;
    const { ombi } = batch;
    let failures = 0;
    for (const r of repo.pendingBotRequests()) {
      if (webSource ? r.via !== 'web' || r.source !== webSource : r.via !== null) continue;
      if (!services[r.source] || !hasRequestOwner(repo, r)) continue;
      if (r.source_issue && r.source === 'seerr' && !batch.retrySeerr.has(r.id)) continue;
      let status: number | undefined;
      try {
        if (r.source === 'seerr' && seerr && r.tmdb_id && r.external_id) {
          const req = await seerr.getRequest(Number(r.external_id)).catch(err => {
            if (!(err instanceof ApiError) || err.status !== 404) throw err;
            return undefined;
          });
          if (services !== this.ctx.services) return;
          if (!req) { repo.setRequestIssue(r, 'missing'); continue; }
          if (String(req.id) !== r.external_id || !sameMedia(r, seerrRef(req)) ||
              (r.via === 'web' && seerrKey(req.requestedBy?.id) !== r.owner_key)) {
            repo.setRequestIssue(r, 'mismatch');
            continue;
          }
          if (req.status === 3) { repo.setRequestIssue(r, 'declined'); continue; }
          repo.setRequestIssue(r, null);
          if (![2, 5].includes(req.status)) continue;
          status = req.media.status;
          if (status === PARTIAL && req.seasons?.length) {
            const info = await seerr.details(r.media_type, r.tmdb_id);
            const relevant = req.seasons.map(s => info.mediaInfo?.seasons?.find(x => x.seasonNumber === s.seasonNumber)?.status);
            if (relevant.every(s => s === AVAILABLE)) status = AVAILABLE;
            else if (!relevant.some(s => s === PARTIAL || s === AVAILABLE)) continue;
          }
        } else if (r.source === 'ombi' && ombi) {
          const result = r.media_type === 'movie'
            ? this.ombiMovieStatus(r, await ombi.movieRequests())
            : this.ombiTvStatus(r, await ombi.tvRequests());
          if (services !== this.ctx.services) return;
          if (result === undefined) continue;
          if (result === 'denied') { repo.setRequestIssue(r, 'declined'); continue; }
          repo.setRequestIssue(r, null);
          status = result;
        }
      } catch {
        failures++;
        this.ctx.logger.warn({ request: r.id, source: r.source }, 'Anfrage konnte nicht verifiziert werden');
        continue;
      }
      const current = repo.getBotRequest(r.id);
      if (services !== this.ctx.services || !current || current.notified_at || !ownsRequest(repo, current)) continue;
      if (status === AVAILABLE) {
        const tickets = resolveRequestTickets(repo, r.user_id, { tmdbId: r.tmdb_id, title: r.title });
        const { event, template } = this.availableEvent(r.title, r.media_type, false);
        this.notify(r.user_id, availabilityKey(r.title, r.tmdb_id, r.media_type), event, template,
          { requestId: r.id, markKeys: tickets.map(ticketFinalKey) });
        repo.markBotRequestNotified(r);
        if (r.external_id) repo.markNotified(r.source, r.external_id, r.user_id);
      } else if (status === PARTIAL && r.media_type === 'tv' && !repo.wasNotified('partial', String(r.id), r.user_id)) {
        const { event, template } = this.availableEvent(r.title, r.media_type, true);
        this.notify(r.user_id, `partial:${r.id}`, event, template, { dedupe: 'once', requestId: r.id });
        repo.markNotified('partial', String(r.id), r.user_id);
      }
    }
    if (failures) throw new Error(failures === 1 ? 'Eine Anfrage konnte nicht geprüft werden.' : `${failures} Anfragen konnten nicht geprüft werden.`);
  }

  private matchesOmbi(r: BotRequest, id: number, tmdb: number | undefined, login?: string, parentId?: number) {
    if ((tmdb || null) !== r.tmdb_id || !Number.isSafeInteger(id) || id <= 0) return false;
    if (r.via === 'web') return r.external_id === r.media_type + ':' + id && ombiKey(login) === r.owner_key;
    if (r.external_id === String(id)) return true;
    if (r.external_id && r.external_id !== String(parentId)) return false;
    // Without an exact child id, require both an exact media id and the linked requester.
    const key = ombiKey(login);
    return !!tmdb && !!key && linkedOwner(this.ctx.repo, key)?.id === r.user_id;
  }

  private ombiMovieStatus(r: BotRequest, movies: OmbiMovieRequest[]) {
    const matches = movies.filter(m => this.matchesOmbi(r, m.id, m.theMovieDbId, m.requestedUser?.userName));
    if (matches.length !== 1) return;
    return matches[0].denied ? 'denied' : matches[0].available ? AVAILABLE : 0;
  }

  private ombiTvStatus(r: BotRequest, tv: OmbiTvRequest[]) {
    const matches = tv.flatMap(t => {
      if (r.via === 'web' && ombiParentOrder(this.ctx.repo, t.id, t.externalProviderId)) return [];
      return (t.childRequests ?? []).filter(c =>
        this.matchesOmbi(r, c.id, t.externalProviderId, c.requestedUser?.userName, t.id));
    });
    if (matches.length !== 1) return;
    const child = matches[0];
    if (child.denied) return 'denied';
    if (child.available) return AVAILABLE;
    if (child.seasonRequests?.some(s => s.episodes?.some(e => e.available))) return PARTIAL;
    return 0;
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
