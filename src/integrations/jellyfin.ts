import { ApiClient, type RecentItem, seg } from './http.js';

interface JfMediaStream {
  Type: string;
  Codec?: string;
  Language?: string;
  DisplayTitle?: string;
  IsDefault?: boolean;
  IsExternal?: boolean;
  Height?: number;
  Channels?: number;
}

interface JfItem {
  Id: string;
  Name: string;
  Type: string;
  Genres?: string[];
  CommunityRating?: number;
  People?: { Name: string; Type: string }[];
  ProductionYear?: number;
  SeriesName?: string;
  ParentIndexNumber?: number;
  IndexNumber?: number;
  Path?: string;
  ProviderIds?: Record<string, string>;
  DateCreated?: string;
  MediaSources?: { Path?: string; Container?: string; Size?: number; Bitrate?: number; MediaStreams?: JfMediaStream[] }[];
  MediaStreams?: JfMediaStream[];
  RunTimeTicks?: number;
  UserData?: { Played?: boolean; PlayCount?: number; LastPlayedDate?: string; PlaybackPositionTicks?: number };
}

/** How much of a title one user has seen. total = 0: nothing to watch yet / unknown. */
export interface WatchState {
  total: number;
  played: number;
  /** Most recent playback (ms since epoch), if the server knows it. */
  lastPlayed?: number;
}

function latest(dates: (string | number | undefined)[]) {
  const ms = dates.map((d) => (typeof d === 'string' ? Date.parse(d) : d)).filter((d): d is number => d !== undefined && Number.isFinite(d) && d > 0);
  return ms.length ? Math.max(...ms) : undefined;
}
export { latest as latestPlayback };

export class JellyfinClient {
  readonly api: ApiClient;

  constructor(
    baseUrl: string,
    apiKey: string,
    readonly publicUrl?: string,
  ) {
    this.api = new ApiClient({
      service: 'Jellyfin',
      baseUrl,
      headers: { authorization: `MediaBrowser Client="media-agentcy", Device="server", DeviceId="media-agentcy", Version="0.1.0", Token="${apiKey}"` },
    });
  }

  async ping() {
    const info = await this.api.get<{ ServerName: string; Version: string }>('/System/Info/Public');
    return { ok: true, name: info.ServerName, version: info.Version };
  }

  async systemInfo() {
    const info = await this.api.get<{ Version: string; HasPendingRestart: boolean; HasUpdateAvailable: boolean; OperatingSystem?: string }>(
      '/System/Info',
    );
    return info;
  }

  async search(term: string, types = 'Movie,Series,Episode', limit = 8, userId?: string) {
    const res = await this.api.get<{ Items: JfItem[] }>('/Items', {
      searchTerm: term,
      userId,
      Recursive: true,
      IncludeItemTypes: types,
      Limit: limit,
      Fields: 'Path,ProviderIds,DateCreated,MediaSources',
    });
    return res.Items.map((it) => ({ ...summarizeItem(it), link: this.link(it.Id) }));
  }

  link(id: string) {
    return this.publicUrl && this.publicUrl.replace(/\/+$/, '') + '/web/#/details?id=' + encodeURIComponent(id);
  }

  async history(userId: string, resume: boolean) {
    const { Items } = await this.api.get<{ Items: JfItem[] }>('/Items', {
      userId, Recursive: true, IncludeItemTypes: 'Movie,Episode', Fields: 'Genres', EnableUserData: true,
      SortBy: 'DatePlayed', SortOrder: 'Descending', Limit: resume ? 40 : 500,
      ...(resume ? { IsResumable: true } : { IsPlayed: true }),
    });
    return Items.map(i => ({
      title: summarizeItem(i).name, series: i.SeriesName, genres: i.Genres ?? [], date: i.UserData?.LastPlayedDate,
      minutes: Math.round((i.RunTimeTicks ?? 0) / 600000000), position: Math.floor((i.UserData?.PlaybackPositionTicks ?? 0) / 600000000),
      link: this.link(i.Id),
    }));
  }

  async devices(userId: string) {
    const { Items } = await this.api.get<{ Items: { Id: string; Name: string; AppName?: string; LastUserId?: string }[] }>('/Devices');
    const norm = (id?: string) => id?.replaceAll('-', '').toLowerCase();
    const foreign = new Set(Items.filter(d => norm(d.LastUserId) !== norm(userId)).map(d => d.Id));
    const own = new Map(Items.filter(d => d.Id && !foreign.has(d.Id)).map(d => [d.Id,d]));
    return [...own.values()].map(d => ({ id: d.Id, label: [d.Name, d.AppName].filter(Boolean).join(' · ') }));
  }

  async logout(id: string) {
    await this.api.delete('/Devices', { id });
  }

  async suggestions(userId: string, history: boolean) {
    const { Items } = await this.api.get<{ Items: JfItem[] }>('/Items', {
      userId, Recursive: true, IncludeItemTypes: 'Movie', Limit: 80, SortBy: 'CommunityRating', SortOrder: 'Descending',
      EnableUserData: history, Fields: 'Genres,People,MediaSources,ProviderIds', ...(history ? { IsPlayed: false } : {}),
    });
    return Items.map(i => ({
      title: i.Name, year: i.ProductionYear, rating: i.CommunityRating, genres: i.Genres,
      actors: i.People?.filter(p => p.Type === 'Actor').slice(0, 5).map(p => p.Name),
      audio: summarizeItem(i, true).audio, tmdb: i.ProviderIds?.Tmdb,
    }));
  }

  async userVersions(userId: string, type: 'tv' | 'movie', title: string, tmdb: number) {
    const { Items } = await this.api.get<{ Items:JfItem[] }>('/Items', {
      userId, Recursive:true, IncludeItemTypes:type === 'tv' ? 'Series' : 'Movie', SearchTerm:title,
      Fields:'ProviderIds,MediaSources', Limit:25,
    });
    return Items.filter(item => item.ProviderIds?.Tmdb === String(tmdb)).flatMap(item => summarizeItem(item).versions ?? []);
  }

  async item(id: string) {
    const res = await this.api.get<{ Items: JfItem[] }>('/Items', { Ids: id, Fields: 'Path,ProviderIds,MediaSources,MediaStreams,DateCreated' });
    const it = res.Items[0];
    return it ? summarizeItem(it, true) : undefined;
  }

  /** Movies, series and episodes added since `since`, newest first. */
  async recentlyAdded(since: Date, limit = 500): Promise<RecentItem[]> {
    const res = await this.api.get<{ Items: JfItem[] }>('/Items', {
      Recursive: true,
      IncludeItemTypes: 'Movie,Series,Episode',
      SortBy: 'DateCreated',
      SortOrder: 'Descending',
      Limit: limit,
      Fields: 'DateCreated',
    });
    return res.Items.filter((it) => it.DateCreated && Date.parse(it.DateCreated) >= since.getTime()).map((it) => ({
      type: it.Type === 'Movie' ? 'movie' : it.Type === 'Series' ? 'series' : 'episode',
      title: it.Type === 'Episode' ? (it.SeriesName ?? it.Name) : it.Name,
      year: it.ProductionYear,
      season: it.Type === 'Episode' ? it.ParentIndexNumber : undefined,
      added: it.DateCreated!,
    }));
  }

  async episodes(seriesId: string, season?: number) {
    const res = await this.api.get<{ Items: JfItem[] }>(`/Shows/${seg(seriesId)}/Episodes`, {
      season,
      Fields: 'Path,MediaSources',
    });
    return res.Items.map((e) => summarizeItem(e));
  }

  /** Library entry of a movie or series by TMDB id (the search by name is narrowed down by the provider id). */
  async findByTmdb(type: 'movie' | 'tv', tmdbId: number, title: string) {
    const hits = await this.search(title, type === 'movie' ? 'Movie' : 'Series', 25);
    return hits.find((h) => h.tmdbId === String(tmdbId));
  }

  /** Played state of a movie or of the regular episodes (no specials) of a series for one Jellyfin user. */
  async watchState(userId: string, itemId: string, type: 'movie' | 'tv'): Promise<WatchState> {
    if (type === 'movie') {
      const res = await this.api.get<{ Items: JfItem[] }>('/Items', { Ids: itemId, userId, Fields: 'UserData' });
      const it = res.Items[0];
      return it ? { total: 1, played: it.UserData?.Played ? 1 : 0, lastPlayed: latest([it.UserData?.LastPlayedDate]) } : { total: 0, played: 0 };
    }
    const res = await this.api.get<{ Items: JfItem[] }>(`/Shows/${seg(itemId)}/Episodes`, { userId, Fields: 'UserData', isMissing: false });
    const eps = res.Items.filter((e) => (e.ParentIndexNumber ?? 0) > 0);
    return { total: eps.length, played: eps.filter((e) => e.UserData?.Played).length, lastPlayed: latest(eps.map((e) => e.UserData?.LastPlayedDate)) };
  }

  async refreshItem(id: string) {
    await this.api.post(`/Items/${seg(id)}/Refresh`, undefined, {
      Recursive: true,
      MetadataRefreshMode: 'FullRefresh',
      ImageRefreshMode: 'FullRefresh',
      ReplaceAllMetadata: false,
      ReplaceAllImages: false,
    });
  }

  async scanLibrary() {
    await this.api.post('/Library/Refresh');
  }

  async users() {
    const users = await this.api.get<{ Id: string; Name: string; LastActivityDate?: string; Policy?: { IsDisabled?: boolean; IsAdministrator?: boolean } }[]>(
      '/Users',
    );
    return users.map((u) => ({
      id: u.Id,
      name: u.Name,
      lastActivity: u.LastActivityDate,
      disabled: u.Policy?.IsDisabled ?? false,
      admin: u.Policy?.IsAdministrator ?? false,
    }));
  }

  async canResetPassword(id: string, name: string) {
    const u = await this.api.get<{ Id: string; Name: string; Policy?: { IsAdministrator: boolean; IsDisabled: boolean } }>(
      '/Users/' + seg(id),
    );
    return u.Id.replaceAll('-', '').toLowerCase() === id.replaceAll('-', '').toLowerCase()
      && u.Name.toLowerCase() === name.toLowerCase()
      && u.Policy?.IsAdministrator === false && u.Policy.IsDisabled === false;
  }

  async setPassword(id: string, password: string) {
    // ResetPassword=true would clear the password instead of setting NewPw.
    await this.api.post('/Users/Password', { NewPw: password, ResetPassword: false }, { userId: seg(id) });
  }

  /** New local user; libraries follow the server's default policy for new users. */
  async createUser(name: string, password: string) {
    const u = await this.api.post<{ Id: string; Name: string }>('/Users/New', { Name: name, Password: password });
    return { id: u.Id, name: u.Name };
  }

  async sessions(userId?: string) {
    const sessions = await this.api.get<
      {
        UserId?: string;
        UserName?: string;
        Client?: string;
        DeviceName?: string;
        LastActivityDate?: string;
        NowPlayingItem?: { Name: string; SeriesName?: string; MediaStreams?: JfMediaStream[]; Bitrate?: number };
        PlayState?: { PlayMethod?: string; IsPaused?: boolean };
        TranscodingInfo?: { Bitrate?: number; TranscodeReasons?: string[]; VideoCodec?: string; AudioCodec?: string; IsVideoDirect?: boolean };
      }[]
    >('/Sessions', { activeWithinSeconds: 1800 });
    return sessions
      .filter((s) => !userId || s.UserId === userId)
      .map((s) => ({
        user: s.UserName,
        client: s.Client,
        device: s.DeviceName,
        lastActivity: s.LastActivityDate,
        nowPlaying: s.NowPlayingItem ? [s.NowPlayingItem.SeriesName, s.NowPlayingItem.Name].filter(Boolean).join(' - ') : undefined,
        playMethod: s.PlayState?.PlayMethod,
        paused: s.PlayState?.IsPaused,
        bitrateBps: s.TranscodingInfo?.Bitrate ?? s.NowPlayingItem?.Bitrate,
        video: s.TranscodingInfo?.VideoCodec ?? s.NowPlayingItem?.MediaStreams?.find(m => m.Type === 'Video')?.Codec,
        audio: s.TranscodingInfo?.AudioCodec ?? s.NowPlayingItem?.MediaStreams?.find(m => m.Type === 'Audio')?.Codec,
        transcodeReasons: s.TranscodingInfo?.TranscodeReasons,
      }));
  }

  async activity(opts: { userId?: string; limit?: number; minDate?: string } = {}) {
    const res = await this.api.get<{
      Items: { Name: string; Type: string; Severity: string; Date: string; ShortOverview?: string; Overview?: string; UserId?: string }[];
    }>('/System/ActivityLog/Entries', { limit: opts.limit ?? 30, minDate: opts.minDate, hasUserId: opts.userId ? true : undefined });
    return res.Items.filter((e) => !opts.userId || e.UserId?.replace(/-/g, '') === opts.userId.replace(/-/g, '')).map((e) => ({
      date: e.Date,
      type: e.Type,
      severity: e.Severity,
      name: e.Name,
      detail: e.ShortOverview ?? e.Overview,
    }));
  }
}

function summarizeItem(it: JfItem, detailed = false) {
  const src = it.MediaSources?.[0];
  const streams = src?.MediaStreams ?? it.MediaStreams ?? [];
  return {
    id: it.Id,
    type: it.Type,
    name: it.Type === 'Episode' ? `${it.SeriesName} S${it.ParentIndexNumber}E${it.IndexNumber} - ${it.Name}` : it.Name,
    year: it.ProductionYear,
    tmdbId: it.ProviderIds?.Tmdb,
    added: it.DateCreated,
    path: detailed ? (src?.Path ?? it.Path) : undefined,
    container: src?.Container,
    sizeBytes: src?.Size,
    versions: it.MediaSources?.map(v => ({ size: v.Size, container: v.Container, streams: v.MediaStreams?.map(s => s.DisplayTitle ?? s.Language).filter(Boolean) })),
    ...(detailed
      ? {
          video: streams.filter((s) => s.Type === 'Video').map((s) => `${s.Codec} ${s.Height ?? ''}p`.trim()),
          audio: streams.filter((s) => s.Type === 'Audio').map((s) => `${s.Language ?? 'und'} ${s.Codec} ${s.Channels ?? ''}ch`.trim()),
          subtitles: streams.filter((s) => s.Type === 'Subtitle').map((s) => `${s.Language ?? 'und'} ${s.Codec}${s.IsExternal ? ' (extern)' : ''}`),
        }
      : {}),
  };
}
