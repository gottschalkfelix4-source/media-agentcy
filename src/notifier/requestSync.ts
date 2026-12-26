import type { AppContext } from '../agent/context.js';
import type { BotRequest } from '../db/repo.js';
import { ombiKey, ombiParentOrder, sameMedia, seerrKey, seerrRef, webOwner, type RequestRef } from '../db/requestOwnership.js';
import { normalizeTitle } from '../integrations/http.js';
import type { Services } from '../integrations/index.js';
import type { OmbiMovieRequest, OmbiTvRequest } from '../integrations/ombi.js';

/**
 * Imports requests made on the Jellyseerr/Overseerr or Ombi website into bot_requests, assigned to the
 * bot user whose linked accounts made them. They show up under "Anfragen" in the web UI, the agent's
 * my_requests/check_request see them, and the poller notifies when a waiting one becomes available.
 * Requests that are already available are stored as done (no notification), declined ones are skipped,
 * waiting ones that were deleted in Ombi are removed again.
 */

const AVAILABLE = 5;
const DECLINED = 3;

/** Only share responses within one poll and with the same configured services. */
export function requestBatch(services: Services) {
  const client = services.ombi;
  let movies: Promise<OmbiMovieRequest[]> | undefined;
  let tv: Promise<OmbiTvRequest[]> | undefined;
  return {
    services,
    retrySeerr: new Set<number>(),
    ombi: client && {
      movieRequests: () => movies ??= client.movieRequests(),
      tvRequests: () => tv ??= client.tvRequests(),
    },
  };
}
export type RequestBatch = ReturnType<typeof requestBatch>;

export interface SyncResult {
  imported: number;
  /** Requests whose requester is not linked to any bot user. */
  unmatched: number;
  /** Waiting requests that no longer exist on the website (Ombi). */
  removed: number;
  errors: string[];
}

/** ISO date → SQLite datetime text, so imported rows sort and compare like the rest. */
const sqlTime = (iso?: string) => {
  const d = iso ? new Date(iso) : undefined;
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 19).replace('T', ' ') : undefined;
};

/** Became available this recently → import as waiting, so the poller still sends the "it's there" message. */
const FRESH_MS = 2 * 3_600_000;

/**
 * full = page through everything; otherwise only the newest 100 Seerr requests. On the very first sync
 * everything that is already available counts as done, later only what became available more than 2 h ago
 * (a request that was made and finished between two polls still gets its notification).
 */
export async function syncRequests(ctx: AppContext, opts: { full?: boolean; batch?: RequestBatch } = {}): Promise<SyncResult> {
  const { repo, services, logger } = ctx;
  const batch = opts.batch?.services === services ? opts.batch : requestBatch(services);
  const result: SyncResult = { imported: 0, unmatched: 0, removed: 0, errors: [] };
  const firstSync = !repo.getKv('requests_synced');
  const fresh = (iso?: string) => !firstSync && !!iso && Date.now() - Date.parse(iso) < FRESH_MS;
  const add = async (ref: RequestRef, account: string | undefined, title: string | (() => Promise<string>), available: boolean, declined: boolean, at?: string) => {
    if (services !== ctx.services) return;
    const key = ref.external_id!;
    const existing = repo.requestsByExternalId(ref.source, key);
    if (existing.some(r => r.archived_at)) return;
    for (const r of existing) {
      const mismatch = !sameMedia(r, ref) || (r.via === 'web' && r.owner_key && r.owner_key !== account);
      // A stale list must not release a hold from the detail endpoint, even briefly.
      if (r.source === 'seerr' && r.source_issue && !r.notified_at && !mismatch && !declined)
        batch.retrySeerr.add(r.id);
      else repo.setRequestIssue(r, mismatch ? 'mismatch' : declined ? 'declined' : null);
    }
    if (declined) return;
    if (existing.some(b => b.owner_key === 'bot')) return;
    const user = webOwner(repo, ref, account);
    if (!user || !account) {
      result.unmatched++;
      return;
    }
    const previous = existing.find(b => b.via === 'web' && b.user_id === user.id);
    if (previous) {
      if (!previous.owner_key) repo.bindWebRequest(previous, account);
      return;
    }
    const label = typeof title === 'string' ? title : await title();
    // Both account links and bot orders may have changed during the title lookup.
    if (services !== ctx.services || webOwner(repo, ref, account)?.id !== user.id || repo.requestsByExternalId(ref.source, key).some(b => b.via === 'web')) return;
    repo.addBotRequest({
      ...ref,
      user_id: user.id,
      owner_key: account,
      title: label,
      via: 'web',
      created_at: sqlTime(at),
      notified_at: available ? sqlTime(new Date().toISOString()) : null,
    });
    if (available) repo.markNotified(ref.source, key, user.id);
    result.imported++;
  };

  if (services.seerr) {
    const seerr = services.seerr;
    try {
      for (const req of await seerr.allRequests(opts.full ? 20 : 1)) {
        await add(seerrRef(req), seerrKey(req.requestedBy?.id),
          () => seerr.title(req.media.mediaType, req.media.tmdbId).catch(() => `TMDB ${req.media.tmdbId}`),
          req.media.status === AVAILABLE && !fresh(req.media.mediaAddedAt ?? req.media.updatedAt), req.status === DECLINED, req.createdAt);
      }
    } catch (err) {
      result.errors.push(`Jellyseerr: ${(err as Error).message}`);
    }
  }

  if (batch.ombi && services === ctx.services) {
    const ombi = batch.ombi;
    try {
      const [movies, tv] = await Promise.all([ombi.movieRequests(), ombi.tvRequests()]);
      if (services === ctx.services) result.removed += removeDeletedOmbi(ctx, movies, tv);
      for (const m of movies) {
        await add({ source: 'ombi', external_id: `movie:${m.id}`, tmdb_id: m.theMovieDbId || null, media_type: 'movie' },
          ombiKey(m.requestedUser?.userName), m.title, m.available, !!m.denied, m.requestedDate);
      }
      for (const t of tv) {
        if (ombiParentOrder(repo, t.id, t.externalProviderId)) continue;
        for (const c of t.childRequests ?? []) {
          await add({ source: 'ombi', external_id: `tv:${c.id}`, tmdb_id: t.externalProviderId ?? null, media_type: 'tv' },
            ombiKey(c.requestedUser?.userName), t.title, c.available, !!c.denied);
        }
      }
    } catch (err) {
      result.errors.push(`Ombi: ${(err as Error).message}`);
    }
  }

  if (services !== ctx.services) {
    result.errors.push('Die Dienste wurden geändert. Bitte den Abgleich wiederholen.');
    return result;
  }
  if (opts.full && !result.errors.length) {
    if (services.seerr) repo.archiveStaleRequests('seerr', batch.retrySeerr);
    if (services.ombi) repo.archiveStaleRequests('ombi', batch.retrySeerr);
  }
  repo.setKv('requests_synced', new Date().toISOString());
  if (result.imported || result.removed) logger.info({ ...result }, 'Anfragen von der Webseite abgeglichen');
  return result;
}

/** Just requested via the bot → Ombi may not list it yet, leave it alone. */
const GRACE_MS = 10 * 60_000;

/**
 * Waiting Ombi requests that were removed in Ombi (by the admin or the user) are dropped here, otherwise they
 * stay "wartend" forever and end up as hanging requests. Website imports carry Ombi's own id ("movie:7",
 * "tv:31" = child request), bot requests only reliably the TMDB id and title. Finished ones stay as history.
 */
function removeDeletedOmbi(ctx: AppContext, movies: OmbiMovieRequest[], tv: OmbiTvRequest[]) {
  const { repo } = ctx;
  const movieIds = new Set(movies.map((m) => m.id));
  const childIds = new Set(tv.flatMap((t) => (t.childRequests ?? []).map((c) => c.id)));
  const titles = new Set([...movies, ...tv].map((x) => normalizeTitle(x.title)));
  const tmdb = { movie: new Set(movies.map((m) => m.theMovieDbId)), tv: new Set(tv.map((t) => t.externalProviderId)) };

  const exists = (b: BotRequest) => {
    const [kind, id] = b.external_id?.split(':') ?? [];
    if (kind === 'movie' && id) return movieIds.has(Number(id));
    if (kind === 'tv' && id) return childIds.has(Number(id));
    return (!!b.tmdb_id && tmdb[b.media_type].has(b.tmdb_id)) || titles.has(normalizeTitle(b.title));
  };

  let removed = 0;
  for (const b of repo.pendingBotRequests()) {
    if (b.source !== 'ombi' || Date.now() - Date.parse(`${b.created_at.replace(' ', 'T')}Z`) < GRACE_MS || exists(b)) continue;
    repo.archiveRequest(b);
    removed++;
  }
  return removed;
}
