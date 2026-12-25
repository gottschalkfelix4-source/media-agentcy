import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { AppContext } from '../src/agent/context.js';
import { openDatabase } from '../src/db/database.js';
import { Repo } from '../src/db/repo.js';
import { ownsRequest } from '../src/db/requestOwnership.js';
import { NotificationCenter } from '../src/notifier/notifications.js';
import { Poller } from '../src/notifier/poller.js';
import { syncRequests } from '../src/notifier/requestSync.js';

function setup(t: TestContext) {
  const repo = new Repo(openDatabase(':memory:'));
  const a = repo.createUser('4915100008001', { status: 'active', seerr_user_id: 7, ombi_username: 'Alex' });
  const b = repo.createUser('4915100008002', { status: 'active', seerr_user_id: 1, ombi_username: 'Sam', jellyfin_username: 'Alex' });
  const sent: { id: number; text: string }[] = [];
  const ctx = {
    repo, services: {}, config: { NOTIFY_STYLE: 'template', NOTIFY_COALESCE_MS: 60_000, NOTIFY_POLL_MINUTES: 5 },
    logger: { info() {}, warn() {}, error() {} },
    messenger: { async sendText(user: { id: number }, text: string) { sent.push({ id: user.id, text }); } },
  } as unknown as AppContext;
  const center = new NotificationCenter(ctx);
  ctx.notify = center;
  const poller = new Poller(ctx);
  const run = async () => {
    assert.equal(await poller.runOnce('availability'), true);
    await center.flush();
  };
  t.after(async () => { await center.flush(); repo.db.close(); });
  return { ctx, repo, a, b, center, sent, run };
}

const order = { source: 'seerr', external_id: '13', tmdb_id: 400, media_type: 'movie', title: 'Film' } as const;
const web = { ...order, via: 'web', owner_key: 'seerr:7' } as const;
const request = (id: number, status: number) => ({
  id: 13, status: 2, requestedBy: { id, jellyfinUsername: 'Alex' },
  media: { tmdbId: 400, mediaType: 'movie', status, mediaAddedAt: new Date().toISOString() },
});

test('a concurrent web sync cannot claim a chat submission before the POST returns', async t => {
  const { ctx, repo, a, b, run, sent } = setup(t);
  const { requestMedia } = await import('../src/agent/userTools.js');
  const remote = request(1, 5);
  ctx.services.seerr = {
    allRequests: async () => [remote], getRequest: async () => remote, title: async () => 'Film',
    request: async () => {
      await run();
      assert.deepEqual(repo.botRequestsForUser(b.id), []);
      assert.deepEqual(sent, []);
      return remote;
    },
  } as never;
  repo.setKv('requests_synced', '1');
  ctx.config.REQUESTS_PER_DAY = 10;
  await requestMedia.run({ tmdbId: 400, title: 'Film', mediaType: 'movie' },
    { ...ctx, user: a, turn: { startedAt: Date.now(), sent: [], quiet: true }, isAdmin: false });
  await run();
  assert.deepEqual(sent.map(s => s.id), [a.id]);
});

test('Ombi chat orders reserve the prefixed website id, even with a different service login', async t => {
  const { ctx, repo, a, b, sent, run } = setup(t);
  const movie = { id: 13, theMovieDbId: 400, title: 'Film', requestedUser: { userName: 'Sam' }, available: false };
  ctx.services.ombi = { movieRequests: async () => [movie], tvRequests: async () => [] } as never;
  repo.addBotRequest({ ...order, source: 'ombi', user_id: a.id });
  await run();
  movie.available = true;
  await run();
  assert.deepEqual(sent.map(s => s.id), [a.id]);
  assert.deepEqual(repo.botRequestsForUser(b.id), []);
});

test('a shared Ombi parent id alone cannot authorize a second notification to the API account', async t => {
  const { ctx, repo, a, b, sent, run } = setup(t);
  const child = { id: 21, requestedUser: { userName: 'Sam' }, available: false };
  ctx.services.ombi = { movieRequests: async () => [], tvRequests: async () => [
    { id: 13, title: 'Serie', externalProviderId: 400, childRequests: [child] },
  ] } as never;
  repo.addBotRequest({ ...order, source: 'ombi', media_type: 'tv', user_id: a.id });
  await run();
  child.available = true;
  await run();
  assert.deepEqual(sent, []);
  assert.deepEqual(repo.botRequestsForUser(b.id), []);
  child.requestedUser.userName = 'Alex';
  await run();
  assert.deepEqual(sent.map(s => s.id), [a.id]);
});

test('different verified orders for one movie each notify their own requester once', async t => {
  const { ctx, repo, a, b, sent, run } = setup(t);
  const orders = [request(7, 3), { ...request(1, 3), id: 14 }];
  ctx.services.seerr = { allRequests: async () => orders, getRequest: async (id: number) => orders.find(r => r.id === id),
    title: async () => 'Film' } as never;
  await run();
  assert.equal(repo.pendingBotRequests().length, 2);
  for (const r of orders) r.media.status = 5;
  await run();
  await run();
  assert.deepEqual(sent.map(s => s.id).sort(), [a.id, b.id]);
  assert.equal(repo.pendingBotRequests().length, 0);
});

test('one Seerr season becoming available does not notify the requester of a different season', async t => {
  const { ctx, repo, a, sent, run } = setup(t);
  const remote = request(7, 4);
  remote.media.mediaType = 'tv';
  const seasons = [{ seasonNumber: 1, status: 5 }, { seasonNumber: 2, status: 3 }];
  ctx.services.seerr = { allRequests: async () => [remote], title: async () => 'Serie',
    getRequest: async () => ({ ...remote, seasons: [{ seasonNumber: 2 }] }), details: async () => ({ mediaInfo: { seasons } }) } as never;
  await run();
  assert.equal(repo.pendingBotRequests().length, 1);
  assert.deepEqual(sent, []);
  seasons[1].status = 4;
  await run();
  seasons[1].status = 5;
  await run();
  assert.deepEqual(sent.map(s => s.id), [a.id, a.id]);
  assert.match(sent[0].text, /ersten Folgen/);
  assert.match(sent[1].text, /verfügbar/);
});

test('a chat order also listed under the API account stays exclusive to the original sender, even after completion', async t => {
  const { ctx, repo, a, b, sent, run } = setup(t);
  const remote = request(1, 5);
  ctx.services.seerr = { allRequests: async () => [remote], getRequest: async () => remote,
    title: async () => 'Film', userRequests: async () => [remote] } as never;
  repo.setKv('requests_synced', '1');
  repo.addBotRequest({ ...order, user_id: a.id });
  // Simulate an existing, wrongly imported duplicate from a previous version.
  repo.addBotRequest({ ...web, user_id: b.id, owner_key: 'seerr:1' });
  await run();
  await run();
  assert.deepEqual(sent.map(s => s.id), [a.id]);
  assert.equal(ownsRequest(repo, repo.botRequestsForUser(b.id)[0]), false);
  assert.equal(repo.wasNotified('seerr', '13', b.id), false);
  const { myRequests } = await import('../src/agent/userTools.js');
  assert.deepEqual(await myRequests.run({}, { ...ctx, user: b, isAdmin: false, turn: { startedAt: Date.now(), sent: [], quiet: true } }), []);
  repo.deleteBotRequest(repo.botRequestsForUser(b.id)[0]);
  await run();
  assert.equal(repo.botRequestsForUser(b.id).length, 0);
});

test('duplicate service links including inactive accounts block imports and pending notices', async t => {
  const { ctx, repo, a, b, sent, run } = setup(t);
  const remote = request(7, 3);
  const movie = { id: 21, theMovieDbId: 2, title: 'Titel', requestedUser: { userName: 'alex' }, available: false };
  ctx.services.seerr = { allRequests: async () => [remote], getRequest: async () => remote, title: async () => 'Film' } as never;
  ctx.services.ombi = { movieRequests: async () => [movie], tvRequests: async () => [] } as never;
  repo.updateUser(b.id, { seerr_user_id: 7, ombi_username: ' ALEX ' });
  assert.equal((await syncRequests(ctx)).unmatched, 2);
  assert.equal(repo.pendingBotRequests().length, 0);
  repo.updateUser(b.id, { seerr_user_id: 1, ombi_username: 'Sam' });
  await run();
  assert.equal(repo.pendingBotRequests().length, 2);
  remote.media.status = 5;
  movie.available = true;
  repo.updateUser(b.id, { status: 'blocked', seerr_user_id: 7, ombi_username: 'alex' });
  await run();
  assert.deepEqual(sent, []);
  repo.updateUser(b.id, { seerr_user_id: 1, ombi_username: 'Sam' });
  await run();
  assert.deepEqual(sent.map(s => s.id), [a.id]);
  assert.match(sent[0].text, /Film/);
  assert.match(sent[0].text, /Titel/);
});

test('reassignment, mismatched request details and deleted requests never authorize a notice', async t => {
  const { ctx, repo, a, b, sent, run } = setup(t);
  repo.addBotRequest({ ...web, user_id: a.id });
  const remote = request(7, 5);
  let detail = async () => request(1, 5);
  ctx.services.seerr = { allRequests: async () => [remote], getRequest: () => detail(), title: async () => 'Film' } as never;
  await run();
  detail = async () => ({ ...remote, status: 3 });
  await run();
  detail = async () => ({ ...remote, media: { ...remote.media, tmdbId: 401 } });
  await run();
  detail = async () => { throw Error('404'); };
  await run();
  detail = async () => {
    repo.updateUser(a.id, { seerr_user_id: null });
    repo.updateUser(b.id, { seerr_user_id: 7 });
    return remote;
  };
  await run();
  await run();
  assert.deepEqual(sent, []);
  assert.equal(repo.botRequestsForUser(b.id).length, 0);
  assert.equal(repo.botRequestsForUser(a.id)[0].notified_at, null);
});

test('Ombi uses only the requested child, including for partial availability, and isolates equal titles', async t => {
  const { ctx, a, b, sent, run } = setup(t);
  const child = (id: number, userName: string) => ({ id, requestedUser: { userName }, available: false,
    seasonRequests: [{ episodes: [{ available: false }] }] });
  const first = child(10, 'Alex'), second = child(11, 'Sam');
  const unrelated = child(12, 'Unknown');
  unrelated.available = true;
  ctx.services.ombi = { movieRequests: async () => [], tvRequests: async () => [
    { title: 'Serie', externalProviderId: 11, childRequests: [unrelated] },
    { title: 'Serie', externalProviderId: 12, childRequests: [first, second] },
  ] } as never;
  await run();
  assert.deepEqual(sent, []);
  first.seasonRequests[0].episodes[0].available = true;
  await run();
  await run();
  assert.deepEqual(sent.map(s => s.id), [a.id]);
  assert.match(sent[0].text, /ersten Folgen/);
  second.available = true;
  await run();
  assert.deepEqual(sent.map(s => s.id), [a.id, b.id]);
  first.available = true;
  await run();
  assert.deepEqual(sent.map(s => s.id), [a.id, b.id, a.id]);
});

test('stale buffered, retried and cached notices are stripped without losing unrelated facts', async t => {
  const { ctx, repo, a, b, center, sent } = setup(t);
  repo.addBotRequest({ ...web, user_id: a.id });
  const notice = { userId: a.id, requestId: repo.pendingBotRequests()[0].id, template: 'Privater Titel', event: 'Privater Titel' };
  assert.equal(center.notify({ ...notice, userId: b.id }), false);
  center.notify(notice);
  repo.updateUser(a.id, { wa_jid: 'changed@lid' });
  await center.flush();
  assert.deepEqual(sent, []);
  let offline = true;
  const ai = new NotificationCenter(ctx, async (id, event, cached, save) => {
    if (offline) { save(event); throw Error('offline'); }
    sent.push({ id, text: cached ?? event });
  });
  ai.notify({ ...notice, mode: 'ai' });
  ai.notify({ userId: a.id, template: 'Ticket', event: 'Ticket', mode: 'ai' });
  await ai.flush();
  offline = false;
  repo.updateUser(a.id, { seerr_user_id: null });
  repo.db.exec('UPDATE outbox SET due=0');
  await ai.retryDue();
  assert.deepEqual(sent, [{ id: a.id, text: 'Ticket' }]);
});

test('upgrade trusts logged submissions only and removes unsafe facts from old queued batches', t => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'mag-ownership-')), 'db.sqlite');
  const old = openDatabase(file);
  const previous = Number(old.prepare('PRAGMA user_version').get()!.user_version) - 1;
  old.exec(`DROP INDEX idx_request_source; ALTER TABLE bot_requests DROP COLUMN owner_key; PRAGMA user_version=${previous};
    INSERT INTO users (wa_id,status) VALUES ('4915100008003','active');
    INSERT INTO bot_requests (user_id,source,external_id,tmdb_id,media_type,title) VALUES
      (1,'seerr','13',400,'movie','Film'),(1,'seerr','14',400,'movie','Lookup');
    INSERT INTO action_log(user_id,action,details) VALUES(1,'request_media','{"mediaType":"movie","tmdbId":400,"requestId":13}');
    INSERT INTO outbox(user_id,mode,payload,reply,status,updated) VALUES
      (1,'ai','[{"key":"available:movie:film"},{"key":"ticket:4"}]','Film, Ticket','retry',0),
      (1,'template','[{"key":"partial:1"}]',NULL,'buffered',0);`);
  old.close();
  const repo = new Repo(openDatabase(file));
  t.after(() => repo.db.close());
  assert.equal(ownsRequest(repo, repo.getBotRequest(1)!), true);
  assert.equal(ownsRequest(repo, repo.getBotRequest(2)!), false);
  const rows = repo.db.prepare('SELECT * FROM outbox ORDER BY id').all();
  assert.deepEqual(JSON.parse(String(rows[0].payload)), [{ key: 'ticket:4' }]);
  assert.equal(rows[0].reply, null);
  assert.equal(rows[1].status, 'cancelled');
});
