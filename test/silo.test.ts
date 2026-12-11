/**
 * Silo client against a small fake of Silo's /api/v2 (shapes as in its OpenAPI document).
 * Run: npm test
 */
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { SiloClient, sid } from '../src/integrations/silo.js';
import { mergeAccounts, missingLinks } from '../src/server/userImport.js';
import type { User } from '../src/db/repo.js';
import { password } from '../src/agent/onboarding.js';

const KEY = 'sa_test';
const calls: { method: string; path: string; profile?: string; body?: unknown }[] = [];

const accounts = [
  { id: '1', username: 'felix', email: 'felix@example.test', role: 'admin', enabled: true, is_owner: true, last_active_at: null },
  { id: '2', username: 'Anna', email: '', role: 'user', enabled: true, is_owner: false, last_active_at: '2026-12-01T10:00:00.000Z' },
  { id: '3', username: 'old', email: '', role: 'user', enabled: false, is_owner: false, last_active_at: null },
];
/** Profiles of account 2 and what each has seen of "series-tmdb-1399" / "movie-tmdb-949". */
const annaProfiles = [
  { id: '21', is_primary: true },
  { id: '22', is_primary: false },
];
const seen: Record<string, Record<string, object>> = {
  '21': {
    'movie-tmdb-949': { type: 'movie', user_data: { played: false } },
    'series-tmdb-1399': { type: 'series', episode_count: 10, user_data: { played: false, watched_count: 3, unplayed_count: 7 }, progress_updated_at: '2026-11-01T20:00:00.000Z' },
  },
  '22': {
    'movie-tmdb-949': { type: 'movie', user_data: { played: true }, progress_updated_at: '2026-11-20T20:00:00.000Z' },
    'series-tmdb-1399': { type: 'series', episode_count: 10, user_data: { played: true }, progress_updated_at: '2026-11-25T20:00:00.000Z' },
  },
};

const catalog = [
  { content_id: 'movie-tmdb-949', type: 'movie', title: 'Heat', year: 1995, tmdb_id: '949', added_at: '2026-12-05T08:00:00.000Z' },
  { content_id: 'movie-tmdb-1', type: 'movie', title: 'Heat', year: 2013, tmdb_id: '1', added_at: '2026-01-01T08:00:00.000Z' },
  { content_id: 'series-tmdb-1399', type: 'series', title: 'Game of Thrones', year: 2011, tmdb_id: '1399', added_at: '2026-01-01T08:00:00.000Z' },
  { content_id: 'episode:got-s08e06', type: 'episode', title: 'The Iron Throne', series_title: 'Game of Thrones', season_number: 8, episode_number: 6, added_at: '2026-12-06T08:00:00.000Z' },
  { content_id: 'audiobook-1', type: 'audiobook', title: 'Heat (Hörbuch)' },
];

async function readBody(req: IncomingMessage) {
  let raw = '';
  for await (const chunk of req) raw += chunk;
  return raw ? JSON.parse(raw) : undefined;
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url!, 'http://x');
  const send = (status: number, body?: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(body === undefined ? '' : JSON.stringify(body));
  };
  if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: 'unauthenticated' });
  const body = await readBody(req);
  const profile = req.headers['x-profile-id'] as string | undefined;
  calls.push({ method: req.method!, path: url.pathname + url.search, profile, body });
  const p = url.pathname;
  const needsProfile = p.startsWith('/api/v2/catalog/');
  if (needsProfile && profile !== '11') return send(422, { error: 'validation_failed', detail: 'X-Profile-Id required' });

  if (p === '/api/v2/account/me') return send(200, { id: '1', username: 'felix', role: 'admin' });
  if (p === '/api/v2/admin/system/build') return send(200, { available: true, display: '0.9.3', build_number: 93 });
  if (p === '/api/v2/profiles') return send(200, { items: [{ id: '12', is_primary: false }, { id: '11', is_primary: true }] });
  if (p === '/api/v2/libraries') return send(200, { items: [{ id: '1', name: 'Filme' }, { id: '2', name: 'Serien' }] });
  if (p === '/api/v2/catalog/query' && req.method === 'POST') {
    const q = String(body.q ?? '').toLowerCase();
    const items = catalog.filter((c) => c.title.toLowerCase().includes(q) && (!body.type || c.type === body.type)).slice(0, body.limit ?? 50);
    return send(200, { items, total: items.length });
  }
  if (p.startsWith('/api/v2/catalog/items/')) {
    const id = decodeURIComponent(p.split('/').pop()!);
    const it = catalog.find((c) => c.content_id === id);
    return it ? send(200, { ...it, versions: [{ file_path: '/media/heat.mkv', container: 'mkv', resolution: '1080p', codec_video: 'hevc', audio_tracks: [{ language: 'de', codec: 'eac3', channels: 6 }], subtitle_tracks: [{ language: 'en', codec: 'srt', external: true }] }] }) : send(404, { error: 'not_found' });
  }
  if (p === '/api/v2/admin/users' && req.method === 'POST') return send(201, { id: '42' });
  if (p === '/api/v2/admin/users') {
    const identity = url.searchParams.get('identity');
    if (identity) return send(200, { items: accounts.filter((a) => a.username.toLowerCase() === identity.toLowerCase()) });
    // two pages, to check the cursor loop
    return url.searchParams.get('cursor') === 'p2'
      ? send(200, { items: accounts.slice(2), page: { has_more: false } })
      : send(200, { items: accounts.slice(0, 2), page: { has_more: true, next_cursor: 'p2' } });
  }
  const prof = p.match(/^\/api\/v2\/admin\/users\/(\w+)\/profiles$/);
  if (prof) return send(200, { items: prof[1] === '2' ? annaProfiles : [] });
  const item = p.match(/^\/api\/v2\/admin\/users\/(\w+)\/profiles\/(\w+)\/catalog\/items\/(.+)$/);
  if (item) {
    const st = seen[item[2]]?.[decodeURIComponent(item[3])];
    return st ? send(200, { content_id: decodeURIComponent(item[3]), title: 'x', ...st }) : send(404, { error: 'not_found' });
  }
  if (p === '/api/v2/admin/sessions') {
    const all = [
      { user_id: '2', username: 'Anna', profile_name: 'Kids', client_label: 'Silo TV', media_title: 'The Iron Throne', series_title: 'Game of Thrones', season_number: 8, episode_number: 6, is_paused: true, effective_play_method: 'transcode', adaptation_reasons: ['video_codec'] },
      { user_id: '1', username: 'felix', profile_name: 'felix', client_label: 'Infuse', media_title: 'Heat', is_paused: false, effective_play_method: 'direct' },
    ];
    const uid = url.searchParams.get('user_id');
    return send(200, { items: uid ? all.filter((s) => s.user_id === uid) : all });
  }
  if (p === '/api/v2/admin/catalog/items') {
    const type = url.searchParams.get('type');
    const after = Date.parse(url.searchParams.get('added_after')!);
    return send(200, { items: catalog.filter((c) => c.type === type && c.added_at && Date.parse(c.added_at) >= after) });
  }
  if (p === '/api/v2/scan' && req.method === 'POST') return send(202, { status: 'queued' });
  if (p.endsWith('/refresh-metadata') && req.method === 'POST') return send(202, { job_id: 'j1' });
  send(404, { error: 'not_found', path: p });
});

let silo: SiloClient;

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  silo = new SiloClient(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, KEY);
});
after(() => server.close());

test('ping reports the account and build', async () => {
  assert.deepEqual(await silo.ping(), { ok: true, name: 'felix', version: '0.9.3' });
});

test('catalog reads act as the primary profile of the key account', async () => {
  const hits = await silo.search('heat');
  assert.deepEqual(
    hits.map((h) => [h.id, h.type, h.year]),
    [
      ['movie-tmdb-949', 'movie', 1995],
      ['movie-tmdb-1', 'movie', 2013],
    ],
    'audiobooks are left out',
  );
  assert.ok(calls.filter((c) => c.path.startsWith('/api/v2/catalog/')).every((c) => c.profile === '11'));
  assert.equal(calls.filter((c) => c.path === '/api/v2/profiles').length, 1);
  await silo.search('throne');
  assert.equal(calls.filter((c) => c.path === '/api/v2/profiles').length, 1, 'profile is looked up once');
});

test('findByTmdb picks the TMDB match among same-named titles', async () => {
  assert.equal((await silo.findByTmdb('movie', 949, 'Heat'))?.id, 'movie-tmdb-949');
  assert.equal((await silo.findByTmdb('tv', 1399, 'Game of Thrones'))?.id, 'series-tmdb-1399');
  assert.equal(await silo.findByTmdb('movie', 5, 'Heat'), undefined);
});

test('item details list versions with tracks; episode ids with ":" pass, path tricks do not', async () => {
  const it = await silo.item('movie-tmdb-949');
  assert.equal(it.versions?.[0].path, '/media/heat.mkv');
  assert.deepEqual(it.versions?.[0].audio, ['de eac3 6ch']);
  assert.deepEqual(it.versions?.[0].subtitles, ['en srt (extern)']);
  assert.equal(sid('episode:got-s08e06'), 'episode%3Agot-s08e06');
  assert.throws(() => sid('../admin/server/restart'));
  assert.throws(() => sid('a/b'));
  await assert.rejects(silo.item('..'));
});

test('watch state: the household profile that saw the most counts', async () => {
  const movie = await silo.watchState('anna', 'movie-tmdb-949');
  assert.equal(movie?.total, 1);
  assert.equal(movie?.played, 1);
  assert.equal(movie?.lastPlayed, Date.parse('2026-11-20T20:00:00.000Z'));
  // profile 21 is at 3/10, profile 22 finished (Silo then only says played)
  assert.deepEqual(await silo.watchState('Anna', 'series-tmdb-1399'), { total: 10, played: 10, lastPlayed: Date.parse('2026-11-25T20:00:00.000Z') });
  assert.equal(await silo.watchState('nobody', 'movie-tmdb-949'), undefined);
});

test('users are read over all pages; sessions can be narrowed to one account', async () => {
  const users = await silo.users();
  assert.deepEqual(
    users.map((u) => [u.username, u.admin, u.disabled]),
    [
      ['felix', true, false],
      ['Anna', false, false],
      ['old', false, true],
    ],
  );
  const mine = await silo.sessions('anna');
  assert.equal(mine.length, 1);
  assert.equal(mine[0].title, 'Game of Thrones S8E6 - The Iron Throne');
  assert.equal(mine[0].profile, 'Kids');
  assert.equal(mine[0].paused, true);
  assert.deepEqual(mine[0].reasons, ['video_codec']);
  assert.equal((await silo.sessions()).length, 2);
  assert.deepEqual(await silo.sessions('nobody'), []);
});

test('recently added: movies and episodes, newest first', async () => {
  const items = await silo.recentlyAdded(new Date('2026-12-01T00:00:00Z'));
  assert.deepEqual(
    items.map((i) => [i.type, i.title, i.season]),
    [
      ['episode', 'Game of Thrones', 8],
      ['movie', 'Heat', undefined],
    ],
  );
});

test('scan and metadata refresh hit the native routes', async () => {
  await silo.scanLibrary();
  await silo.refreshItem('movie-tmdb-949');
  assert.ok(calls.some((c) => c.method === 'POST' && c.path === '/api/v2/scan'));
  assert.ok(calls.some((c) => c.method === 'POST' && c.path === '/api/v2/admin/items/movie-tmdb-949/refresh-metadata' && (c.body as { mode: string }).mode === 'quick'));
});

test('user import merges Silo accounts with Jellyfin by name and links them to known users', () => {
  const anna = { id: 9, wa_id: '4915112345678', display_name: 'Anna', push_name: null, jellyfin_user_id: 'j1', jellyfin_username: 'anna', plex_username: null, silo_username: null, seerr_user_id: null } as unknown as User;
  const out = mergeAccounts(
    {
      jellyfin: [{ id: 'j1', name: 'anna', disabled: false, admin: false }],
      silo: [
        { id: '2', username: 'Anna', owner: false, admin: false, disabled: false },
        { id: '5', username: 'bob', email: 'bob@x.de', owner: false, admin: false, disabled: false },
      ],
    },
    [anna],
  );
  const a = out.find((c) => c.jellyfin?.id === 'j1')!;
  assert.equal(a.silo?.username, 'Anna');
  assert.equal(a.existing?.id, 9);
  assert.equal(out.find((c) => c.silo?.username === 'bob')?.existing, undefined);
  assert.deepEqual(missingLinks(out, [anna]), [{ userId: 9, patch: { silo_username: 'Anna' } }]);
});

test('createUser: regular account with a default profile and a temporary password', async () => {
  assert.deepEqual(await silo.createUser('tina.berg', 'tina@example.com', 'Secret12345a'), { id: '42', username: 'tina.berg' });
  const c = calls.find((x) => x.method === 'POST' && x.path === '/api/v2/admin/users')!;
  assert.deepEqual(c.body, {
    username: 'tina.berg',
    email: 'tina@example.com',
    password: 'Secret12345a',
    role: 'user',
    create_default_profile: true,
    default_profile_name: 'tina.berg',
    require_password_change: true,
  });
});

test('generated passwords meet Silo policy: lower, upper, digit and special character', () => {
  for (let i = 0; i < 500; i++) {
    const pw = password();
    assert.equal(pw.length, 12);
    assert.match(pw, /[a-z]/);
    assert.match(pw, /[A-Z]/);
    assert.match(pw, /[0-9]/);
    assert.match(pw, /[^a-zA-Z0-9]/);
    assert.doesNotMatch(pw, /[*_~`]/);
  }
});
