import { ApiClient, normalizeTitle, type RecentItem } from './http.js';
import { latestPlayback, type WatchState } from './jellyfin.js';

/**
 * Silo (siloserver.org) over its own REST API (/api/v2, port 8080 in the container). Its Jellyfin-compatible
 * port only covers what player apps need; users, watch state per profile, sessions and scans are native only.
 *
 * Silo accounts hold household profiles. Catalog reads act as one profile (X-Profile-Id): for the bot that is
 * the primary profile of the account the API key belongs to. Watch state of a user is read per profile through
 * the admin routes; a title counts as seen when one of the account's profiles has seen it.
 */

interface SiloVersion {
  file_id?: string;
  file_path?: string;
  file_name?: string;
  file_size?: number;
  container?: string;
  resolution?: string;
  codec_video?: string;
  codec_audio?: string;
  hdr?: boolean;
  audio_tracks?: { language?: string; codec?: string; channels?: number; title?: string }[];
  subtitle_tracks?: { language?: string; codec?: string; external?: boolean; forced?: boolean; title?: string }[];
}

interface SiloUserData {
  played?: boolean;
  watched_count?: number;
  unplayed_count?: number;
  is_in_progress?: boolean;
}

interface SiloItem {
  content_id: string;
  type: string;
  title: string;
  year?: number;
  series_id?: string;
  series_title?: string;
  season_number?: number;
  episode_number?: number;
  tmdb_id?: string;
  added_at?: string;
  episode_count?: number;
  user_data?: SiloUserData;
  user_state?: { played?: boolean; watched_count?: number; unplayed_count?: number };
  progress_updated_at?: string;
  versions?: SiloVersion[];
}

interface Page<T> {
  items: T[];
  page?: { has_more: boolean; next_cursor?: string };
}

interface SiloAccount {
  id: string;
  username: string;
  email?: string;
  role?: string;
  enabled?: boolean;
  is_owner?: boolean;
  last_active_at?: string | null;
}

/** Path segment from a content id ("movie-tmdb-949", "episode:show-s01e01"); ids can come from the model, see seg(). */
export function sid(id: string) {
  const s = String(id);
  if (!/^[A-Za-z0-9_:.-]+$/.test(s) || s.includes('..')) throw new Error(`Ungültige ID: ${s.slice(0, 40)}`);
  return encodeURIComponent(s);
}

export class SiloClient {
  readonly api: ApiClient;
  private ownProfile?: Promise<string>;

  constructor(
    baseUrl: string,
    apiKey: string,
    readonly publicUrl?: string,
  ) {
    this.api = new ApiClient({ service: 'Silo', baseUrl: baseUrl.replace(/\/+$/, ''), headers: { authorization: `Bearer ${apiKey}` } });
  }

  /** Primary profile of the key's account; catalog routes need one. Retried after a failure. */
  private profile() {
    this.ownProfile ??= this.api
      .get<Page<{ id: string; is_primary: boolean }>>('/api/v2/profiles')
      .then((r) => {
        const p = r.items.find((x) => x.is_primary) ?? r.items[0];
        if (!p) throw new Error('Silo: Das Konto des API-Keys hat kein Profil');
        return p.id;
      })
      .catch((err) => {
        this.ownProfile = undefined;
        throw err;
      });
    return this.ownProfile;
  }

  private async asProfile() {
    return { 'X-Profile-Id': await this.profile() };
  }

  async ping() {
    const [me, build] = await Promise.all([
      this.api.get<{ username?: string; role?: string }>('/api/v2/account/me'),
      this.api.get<{ display?: string; build_number?: number }>('/api/v2/admin/system/build').catch(() => undefined),
    ]);
    return { ok: true, name: me.username, version: build?.display ?? (build?.build_number ? String(build.build_number) : undefined) };
  }

  async libraries() {
    return (await this.api.get<Page<{ id: string; name: string; type?: string }>>('/api/v2/libraries')).items;
  }

  /** Movies, series and episodes by title. `type` narrows to movie or series. */
  async search(term: string, limit = 8, type?: 'movie' | 'series') {
    const res = await this.api.post<Page<SiloItem>>('/api/v2/catalog/query', { q: term, limit, skip_total: true, ...(type ? { type } : {}) }, undefined, await this.asProfile());
    return res.items.filter((it) => ['movie', 'series', 'episode'].includes(it.type)).map((it) => summarize(it));
  }

  async item(id: string) {
    const it = await this.api.get<SiloItem>(`/api/v2/catalog/items/${sid(id)}`, undefined, await this.asProfile());
    return summarize(it, true);
  }

  async findByTmdb(type: 'movie' | 'tv', tmdbId: number, title: string) {
    const hits = await this.search(title, 25, type === 'movie' ? 'movie' : 'series');
    const want = type === 'movie' ? 'movie' : 'series';
    const byId = hits.find((h) => h.type === want && h.tmdbId === String(tmdbId));
    if (byId) return byId;
    const byTitle = hits.filter((h) => h.type === want && !h.tmdbId && normalizeTitle(h.name) === normalizeTitle(title));
    return byTitle.length === 1 ? byTitle[0] : undefined;
  }

  /** Movies and episodes added since `since`, newest first. */
  async recentlyAdded(since: Date, limit = 500): Promise<RecentItem[]> {
    const out: RecentItem[] = [];
    for (const type of ['movie', 'episode'] as const) {
      let cursor: string | undefined;
      do {
        const res = await this.api.get<Page<SiloItem>>('/api/v2/admin/catalog/items', { type, added_after: since.toISOString(), limit: 200, cursor });
        for (const it of res.items) {
          if (!it.added_at) continue;
          out.push({
            type,
            title: type === 'episode' ? (it.series_title ?? it.title) : it.title,
            year: it.year,
            season: type === 'episode' ? it.season_number : undefined,
            added: it.added_at,
          });
        }
        cursor = res.page?.has_more ? res.page.next_cursor : undefined;
      } while (cursor && out.length < limit);
    }
    return out.sort((a, b) => Date.parse(b.added) - Date.parse(a.added)).slice(0, limit);
  }

  async scanLibrary(libraryId?: string) {
    await this.api.post('/api/v2/scan', libraryId ? { library_id: libraryId } : {});
  }

  async refreshItem(id: string) {
    await this.api.post(`/api/v2/admin/items/${sid(id)}/refresh-metadata`, { mode: 'quick' });
  }

  async users() {
    const out: SiloAccount[] = [];
    let cursor: string | undefined;
    do {
      const res = await this.api.get<Page<SiloAccount>>('/api/v2/admin/users', { limit: 200, cursor });
      out.push(...res.items);
      cursor = res.page?.has_more ? res.page.next_cursor : undefined;
    } while (cursor);
    return out.map((u) => ({
      id: u.id,
      username: u.username,
      email: u.email || undefined,
      admin: u.role === 'admin',
      owner: u.is_owner ?? false,
      disabled: u.enabled === false,
      lastActivity: u.last_active_at ?? undefined,
    }));
  }

  /**
   * New user account with a default household profile. The password is temporary: Silo asks for a new one at the
   * first sign-in. Libraries follow the server's defaults for new accounts.
   */
  async createUser(username: string, email: string, password: string) {
    const r = await this.api.post<{ id: string }>('/api/v2/admin/users', {
      username,
      email,
      password,
      role: 'user',
      create_default_profile: true,
      default_profile_name: username,
      require_password_change: true,
    });
    return { id: r.id, username };
  }

  async passwordResetTarget(username: string, requireEmail = true) {
    const page = await this.api.get<Page<SiloAccount>>('/api/v2/admin/users', { identity: username, limit: 5 });
    const exact = page.items.filter((u) => u.username.toLowerCase() === username.toLowerCase());
    const u = exact[0];
    return exact.length === 1 && u.role === 'user' && !u.is_owner && u.enabled === true && (!requireEmail || u.email) ? u.id : undefined;
  }

  async devices(account: string) {
    const rows: { id: string; label: string }[] = [];
    let cursor: string | undefined;
    do {
      const page: Page<{ id: string; device_name: string }> = await this.api.get(
        '/api/v2/admin/users/' + sid(account) + '/login-sessions', { limit: 100, cursor });
      rows.push(...page.items.map(d => ({ id: d.id, label: d.device_name })));
      cursor = page.page?.has_more ? page.page.next_cursor : undefined;
    } while (cursor && rows.length < 500);
    return rows;
  }

  async logout(account: string, id?: string) {
    await this.api.delete('/api/v2/admin/users/' + sid(account) + '/login-sessions' + (id ? '/' + sid(id) : ''));
  }

  async sendPasswordReset(id: string) {
    const result = await this.api.post<{ delivery_status: string }>(
      '/api/v2/admin/users/' + sid(id) + '/password-reset', { delivery: 'email' },
    );
    return result.delivery_status === 'sent';
  }

  private async accountByName(username: string) {
    const res = await this.api.get<Page<SiloAccount>>('/api/v2/admin/users', { identity: username, limit: 5 });
    return res.items.find((u) => u.username.toLowerCase() === username.toLowerCase());
  }

  /**
   * What one Silo account has seen of a movie or series, over all its household profiles: the profile that saw
   * the most counts. Silo counts the available episodes; specials are part of its numbers.
   */
  async watchState(username: string, itemId: string): Promise<WatchState | undefined> {
    const acc = await this.accountByName(username);
    if (!acc) return undefined;
    const profiles = (await this.api.get<Page<{ id: string }>>(`/api/v2/admin/users/${sid(acc.id)}/profiles`)).items;
    const states = await Promise.all(
      profiles.map(async (p) => {
        const it = await this.api
          .get<SiloItem>(`/api/v2/admin/users/${sid(acc.id)}/profiles/${sid(p.id)}/catalog/items/${sid(itemId)}`);
        if (!it) return undefined;
        const d = { ...it.user_state, ...it.user_data };
        if (it.type === 'movie') return { total: 1, played: d.played ? 1 : 0, at: it.progress_updated_at };
        const watched = d.watched_count ?? 0;
        const unplayed = d.unplayed_count ?? 0;
        // A finished series drops the counts and only says played.
        if (d.played && !watched && !unplayed) {
          const n = it.episode_count ?? 1;
          return { total: n, played: n, at: it.progress_updated_at };
        }
        return { total: watched + unplayed, played: watched, at: it.progress_updated_at };
      }),
    );
    const known = states.filter((s) => s !== undefined);
    if (!known.length) return { total: 0, played: 0 };
    const best = known.reduce((a, b) => (b.played / Math.max(b.total, 1) > a.played / Math.max(a.total, 1) ? b : a));
    return { total: best.total, played: best.played, lastPlayed: latestPlayback(known.filter((s) => s.played).map((s) => s.at)) };
  }

  async sessions(username?: string) {
    const acc = username ? await this.accountByName(username) : undefined;
    if (username && !acc) return [];
    const res = await this.api.get<
      Page<{
        user_id?: string;
        username?: string;
        profile_name?: string;
        client_name?: string;
        client_label?: string;
        media_title?: string;
        series_title?: string;
        season_number?: number;
        episode_number?: number;
        is_paused?: boolean;
        effective_play_method?: string;
        play_method?: string;
        video_decision?: string;
        audio_decision?: string;
        adaptation_reasons?: string[];
        source_video_resolution?: string;
        target_resolution?: string;
      }>
    >('/api/v2/admin/sessions', { limit: 200, user_id: acc?.id });
    return res.items.map((s) => ({
      user: s.username,
      profile: s.profile_name,
      client: s.client_label ?? s.client_name,
      title: s.series_title ? `${s.series_title} S${s.season_number ?? '?'}E${s.episode_number ?? '?'} - ${s.media_title ?? ''}`.trim() : s.media_title,
      paused: s.is_paused ?? false,
      method: s.effective_play_method ?? s.play_method,
      video: s.video_decision,
      audio: s.audio_decision,
      reasons: s.adaptation_reasons,
    }));
  }
}

function summarize(it: SiloItem, detailed = false) {
  const v = it.versions?.[0];
  return {
    id: it.content_id,
    type: it.type,
    name:
      it.type === 'episode'
        ? `${it.series_title ?? ''} S${it.season_number ?? '?'}E${it.episode_number ?? '?'} - ${it.title}`.trim()
        : it.title,
    year: it.year,
    tmdbId: it.tmdb_id,
    added: it.added_at,
    resolution: v?.resolution,
    ...(detailed
      ? {
          versions: (it.versions ?? []).map((x) => ({
            path: x.file_path ?? x.file_name,
            container: x.container,
            sizeBytes: x.file_size,
            video: [x.codec_video, x.resolution, x.hdr ? 'HDR' : undefined].filter(Boolean).join(' '),
            audio: x.audio_tracks?.map((a) => `${a.language ?? 'und'} ${a.codec ?? ''} ${a.channels ? `${a.channels}ch` : ''}`.replace(/\s+/g, ' ').trim()),
            subtitles: x.subtitle_tracks?.map((s) => `${s.language ?? 'und'} ${s.codec ?? ''}${s.forced ? ' (forced)' : ''}${s.external ? ' (extern)' : ''}`.trim()),
          })),
        }
      : {}),
  };
}
