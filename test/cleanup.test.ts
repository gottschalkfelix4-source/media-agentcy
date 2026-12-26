/**
 * "Fully watched → may it be deleted?" offers: backend check, user answer, admin decision.
 * Run: npm test
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { before, test } from 'node:test';
import type { User } from '../src/db/repo.js';
import type { ToolContext } from '../src/agent/tool.js';
import { RadarrClient, SonarrClient } from '../src/integrations/arr.js';
import { SelfService } from '../src/messaging/selfService.js';

let app: ReturnType<typeof import('../src/app.js')['createApp']>;
let checkCleanupOffers: typeof import('../src/notifier/cleanup.js')['checkCleanupOffers'];
let answerCleanup: typeof import('../src/agent/cleanupTools.js')['answerCleanup'];
let decideCleanup: typeof import('../src/agent/cleanupTools.js')['decideCleanup'];

const sent: { to: string; text: string }[] = [];
const events: { userId: number; text: string }[] = [];
const deleted: number[] = [];
const noon = new Date();
noon.setHours(12, 0, 0, 0);

/** Jellyfin item id = "jf<tmdb>"; played[jellyfinUser][tmdb] = [played, total, last played N days ago] (default: nothing seen). */
const played: Record<string, Record<number, [number, number, number?]>> = {};
const sonarrStatus: Record<number, string> = { 701: 'continuing' };

test('file replacements stop before any DELETE when the recycling path is missing or unreadable', async t => {
  const methods: string[] = [];
  let unavailable = false;
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    methods.push(init?.method ?? 'GET');
    const path = new URL(url).pathname;
    if (path.endsWith('/config/mediamanagement')) return unavailable ? new Response('',{status:503}) : Response.json({recycleBin:'   '});
    if (path.endsWith('/movie/1')) return Response.json({movieFile:{id:5}});
    if (path.endsWith('/episode')) return Response.json([{id:2,episodeFileId:6}]);
    throw Error('unexpected ' + path);
  });
  const radarr = new RadarrClient('http://fake.invalid','test');
  const sonarr = new SonarrClient('http://fake.invalid','test');
  await assert.rejects(radarr.replaceFile(1),/Papierkorb/);
  unavailable = true;
  await assert.rejects(sonarr.replaceEpisodeFiles(1,[2]),/Papierkorb/);
  assert.deepEqual(methods, ['GET','GET','GET','GET']);
});

const toolCtx = (user: User, isAdmin = false): ToolContext => ({
  ...app.ctx,
  user,
  isAdmin,
  turn: { startedAt: Date.now(), sent: [], quiet: true },
});

before(async () => {
  Object.assign(process.env, {
    DATA_DIR: mkdtempSync(path.join(tmpdir(), 'mag-clean-')),
    LOG_LEVEL: 'silent',
    NOTIFY_STYLE: 'template',
    ADMIN_NUMBERS: '4915199999990',
    LLM_PROVIDER: 'custom',
    LLM_BASE_URL: 'http://unused',
  });
  const { createApp } = await import('../src/app.js');
  ({ checkCleanupOffers } = await import('../src/notifier/cleanup.js'));
  ({ answerCleanup, decideCleanup } = await import('../src/agent/cleanupTools.js'));
  app = createApp({
    async sendText(user, text) {
      sent.push({ to: user.wa_id, text });
    },
  });
  app.ctx.dispatchEvent = (userId, text) => void events.push({ userId, text });
  app.ctx.services.jellyfin = {
    findByTmdb: async (_t: string, tmdbId: number) => ({ id: `jf${tmdbId}`, tmdbId: String(tmdbId) }),
    watchState: async (userId: string, itemId: string) => {
      const [p, t, daysAgo] = played[userId]?.[Number(itemId.slice(2))] ?? [0, 1];
      return { played: p, total: t, lastPlayed: daysAgo === undefined ? undefined : noon.getTime() - daysAgo * 86_400_000 };
    },
    users: async () => [],
  } as never;
  app.ctx.services.radarr = {
    hasRecycleBin: async () => true,
    find: async (o: { tmdbId: number }) => [{ radarrId: o.tmdbId + 1000 }],
    deleteMovie: async (id: number) => void deleted.push(id),
  } as never;
  app.ctx.services.sonarr = {
    hasRecycleBin: async () => true,
    find: async (o: { tmdbId: number }) => [{ sonarrId: o.tmdbId, status: sonarrStatus[o.tmdbId] ?? 'ended' }],
  } as never;
});

function user(wa: string, name: string, jf: string) {
  const u = app.repo.createUser(wa, { status: 'active', display_name: name });
  app.repo.updateUser(u.id, { jellyfin_user_id: jf, jellyfin_username: name });
  return app.repo.getUser(u.id)!;
}
const request = (userId: number, tmdbId: number, type: 'movie' | 'tv', title: string) =>
  app.repo.addBotRequest({
    user_id: userId,
    source: 'seerr',
    external_id: String(tmdbId * 10 + userId),
    tmdb_id: tmdbId,
    media_type: type,
    title,
    notified_at: '2026-01-01 10:00:00',
  });

test('only fully watched titles that nobody else has open are offered; yes goes to the admin, admin deletes', async () => {
  app.repo.createUser('4915199999990', { status: 'active', role: 'admin', display_name: 'Admin' });
  const lena = user('4915100000100', 'Lena', 'jf-lena');
  const ole = user('4915100000101', 'Ole', 'jf-ole');
  request(lena.id, 100, 'movie', 'Fertig-Film');
  request(lena.id, 200, 'movie', 'Zweiter Film');
  played['jf-lena'] = { 100: [1, 1], 200: [1, 1] };
  // Ole requested the second movie too and has not seen it: it stays
  request(ole.id, 200, 'movie', 'Zweiter Film');

  const made = await checkCleanupOffers(app.ctx, (u, e, t) => void events.push({ userId: u, text: `${e}||${t}` }), noon);
  assert.equal(made.length, 1);
  const offer = app.repo.getCleanupOffer(made[0])!;
  assert.equal(offer.title, 'Fertig-Film');
  assert.match(events.at(-1)!.text, /Fertig-Film/);
  assert.doesNotMatch(events.at(-1)!.text, /Ole/);

  // no second question within the hour
  const again = await checkCleanupOffers(app.ctx, () => assert.fail('no second question'), noon);
  assert.equal(again.length, 0);

  const ctx = toolCtx(lena);
  await answerCleanup.run({ offerId: offer.id, agree: true }, ctx);
  const agreed = app.repo.getCleanupOffer(offer.id)!;
  assert.equal(agreed.status, 'agreed');
  assert.ok(sent.some((s) => s.text.includes('Löschfreigabe') && s.text.includes('Fertig-Film')));
  await assert.rejects(answerCleanup.run({ offerId: offer.id, agree: false }, ctx), /schon beantwortet/);
  await assert.rejects(decideCleanup.run({ offerId: offer.id, action: 'delete' }, toolCtx(lena)), /Nur der Admin/);

  const admin = app.repo.listAdmins()[0];
  const remove = () => decideCleanup.run({ offerId: offer.id, action: 'delete' }, toolCtx(admin, true));
  app.ctx.config.CLEANUP_PROTECTED = 'movie:100';
  await assert.rejects(remove(), /geschützt/);
  app.ctx.config.CLEANUP_PROTECTED = '';
  app.ctx.config.CLEANUP_GRACE = true;
  await assert.rejects(remove(), /24 Stunden/);
  app.ctx.config.CLEANUP_GRACE = false;
  const jf = app.ctx.services.jellyfin!;
  const original = jf.watchState;
  jf.watchState = async () => { throw Error('offline'); };
  await assert.rejects(remove(), /unvollständig/);
  jf.watchState = original;
  const users = jf.users;
  jf.users = async () => Array.from({length:41},(_,i) => ({id:'extra'+i,disabled:false})) as never;
  played.extra40 = {100:[1,2]};
  await assert.rejects(remove(), /noch offen/);
  jf.users = users;
  const radarr = app.ctx.services.radarr!;
  const bin = radarr.hasRecycleBin;
  radarr.hasRecycleBin = async () => false;
  await assert.rejects(remove(), /Papierkorb/);
  radarr.hasRecycleBin = async () => { throw Error('offline'); };
  await assert.rejects(remove(), /Papierkorb/);
  radarr.hasRecycleBin = bin;
  assert.deepEqual(deleted,[]);
  const res = (await decideCleanup.run({ offerId: offer.id, action: 'delete' }, toolCtx(admin, true))) as { deleted: string };
  assert.equal(res.deleted, 'Fertig-Film');
  assert.deepEqual(deleted, [1100]);
  assert.equal(app.repo.getCleanupOffer(offer.id)!.status, 'deleted');
  assert.equal(app.repo.getTicket(agreed.ticket_id!)!.status, 'resolved');
  assert.ok(app.repo.getBotRequest(offer.request_id!)!.archived_at);
  assert.ok(!app.repo.recentAvailableRequests(lena.id).some(r => r.tmdb_id === 100));
  assert.ok(!app.repo.listBotRequests().some(r => r.tmdb_id === 100));
  assert.equal(app.repo.requestsByExternalId('seerr', String(1000 + lena.id)).length, 1);
  await app.notifier.flush();
  assert.ok(sent.some(s => s.to === lena.wa_id && s.text.includes('gelöscht')));
});

test('queued cleanup questions, replies and approvals expire when the original link changes', async () => {
  const { repo, ctx, notifier } = app;
  const person = user('4915100000779', 'Test', 'jf-change');
  repo.updateUser(person.id, { seerr_user_id: 778 });
  played['jf-change'] = { 901: [1,1], 902: [1,1] };
  const add = (tmdb: number) => repo.addBotRequest({ user_id: person.id, media_type: 'movie', title: 'Linktest ' + tmdb,
    source: 'seerr', via: 'web', owner_key: 'seerr:778', external_id: String(8000 + tmdb),
    tmdb_id: tmdb, notified_at: '2021-01-02 12:00:00' });
  add(901);
  repo.deleteKv('cleanup_last_run');
  const made = await checkCleanupOffers(ctx, (userId, event, template, requestId, offerId) => {
    notifier.notify({ userId, event, template, requestId, key: 'cleanup:' + offerId });
  }, noon);
  const first = repo.getCleanupOffer(made[0])!;
  assert.equal(first.request_id, repo.botRequestsForUser(person.id)[0].id);
  repo.updateUser(person.id, { seerr_user_id: null });
  await notifier.flush();
  assert.equal(sent.some(m => m.text.includes('Linktest 901')), false);
  assert.equal(repo.getCleanupOffer(first.id)?.status, 'expired');
  await assert.rejects(answerCleanup.run({ offerId: first.id, agree: true }, toolCtx(person)));
  repo.updateUser(person.id, { seerr_user_id: 778 });
  add(902);
  const second = repo.createCleanupOffer({ ...repo.botRequestsForUser(person.id)[0], tmdb_id: 902 }, person.wa_id);
  await answerCleanup.run({offerId: second.id, agree: true}, toolCtx(person));
  const remove = () => decideCleanup.run({offerId: second.id, action:'delete'},toolCtx(repo.listAdmins()[0],true));
  const radarr = ctx.services.radarr!;
  const bin = radarr.hasRecycleBin;
  radarr.hasRecycleBin = async () => { repo.updateUser(person.id, { seerr_user_id: null }); return true; };
  try { await assert.rejects(remove(), /gültig/); } finally { radarr.hasRecycleBin = bin; }
  repo.updateUser(person.id, { seerr_user_id: 778 });
  await assert.rejects(remove(), /expired/);
  assert.equal(deleted.includes(1902), false);
  assert.equal(repo.getTicket(repo.getCleanupOffer(second.id)!.ticket_id!)?.status, 'resolved');
  repo.updateUser(person.id, { status: 'blocked' });
});

test('deleting a series retires all prior completed requests, sends only the receipt and leaves a new order intact', async () => {
  const { ctx, repo, notifier } = app;
  const person = user('4915100000780', 'Web', 'jf-web');
  const other = user('4915100000781', 'Chat', 'jf-chat');
  repo.updateUser(person.id, { seerr_user_id: 780 });
  played['jf-web'] = { 903: [3,3] };
  played['jf-chat'] = { 903: [3,3] };
  repo.addBotRequest({ user_id: person.id, media_type: 'tv', title: 'Webserie', source: 'seerr', via: 'web',
    owner_key:'seerr:780', external_id:'10001', tmdb_id:903, notified_at:'2021-01-02 12:00:00' });
  request(other.id,903,'tv','Webserie');
  const row = repo.botRequestsForUser(person.id)[0];
  const offer = repo.createCleanupOffer({...row, tmdb_id:903},person.wa_id);
  await answerCleanup.run({offerId:offer.id,agree:true},toolCtx(person));
  const remove = () => decideCleanup.run({offerId:offer.id,action:'delete'},toolCtx(repo.listAdmins()[0],true));
  const original = ctx.services.sonarr!;
  let count = 0, bin = false, removed = 0;
  ctx.services.seerr = {details: async () => ({mediaInfo:{id:123}}), removeMedia: async () => {removed++;}} as never;
  ctx.services.sonarr = {
    find: original.find, hasRecycleBin: async () => bin,
    deleteSeries: async () => {
      count++;
      repo.addBotRequest({user_id:other.id,media_type:'tv',title:'Webserie',source:'seerr',external_id:'10002',tmdb_id:903});
    },
  } as never;
  try {
    await assert.rejects(remove(), /Papierkorb/);
    assert.equal(count,0);
    assert.equal(repo.recentAvailableRequests(other.id).length,1);
    bin = true;
    await remove();
    await notifier.flush();
    assert.equal(count,1);
    assert.equal(removed,0);
    assert.equal(repo.recentAvailableRequests(person.id).length,0);
    assert.equal(repo.recentAvailableRequests(other.id).length,0);
    assert.deepEqual(repo.pendingBotRequests(other.id).map(r=>r.external_id),['10002']);
    assert.equal(sent.filter(m => m.to === person.wa_id && m.text.includes('gelöscht')).length,1);
    assert.equal(sent.filter(m => m.to === other.wa_id).length,0);
    await new SelfService().handle(ctx,person,'/anfragen');
    assert.doesNotMatch(sent.at(-1)!.text,/Webserie/);
    await new SelfService().handle(ctx,other,'/anfragen');
    assert.match(sent.at(-1)!.text,/Offen \(1\).*Webserie/s);
    assert.doesNotMatch(sent.at(-1)!.text,/Zuletzt verfügbar/);
  } finally { ctx.services.sonarr = original; delete ctx.services.seerr; }
});

test('a no is remembered and never asked again; running series are skipped; a second viewer blocks deletion', async () => {
  const mia = user('4915100000102', 'Mia', 'jf-mia');
  const ben = user('4915100000103', 'Ben', 'jf-ben');
  request(mia.id, 701, 'tv', 'Laufende Serie');
  request(mia.id, 700, 'tv', 'Beendete Serie');
  played['jf-mia'] = { 701: [10, 10], 700: [8, 8] };
  app.repo.setKv('cleanup_last_run', '2000-01-01T00:00:00Z');

  const made = await checkCleanupOffers(app.ctx, () => {}, noon);
  assert.equal(made.length, 1);
  const offer = app.repo.getCleanupOffer(made[0])!;
  assert.equal(offer.title, 'Beendete Serie'); // the running one is skipped

  await answerCleanup.run({ offerId: offer.id, agree: false }, toolCtx(mia));
  assert.ok(app.repo.listFacts(mia.id).some((f) => f.fact.includes('Beendete Serie')));
  assert.equal(app.repo.getCleanupOffer(offer.id)!.status, 'declined');
  assert.ok(app.repo.cleanupOfferFor(mia.id, 700, 'tv')); // declined: never again

  // a second viewer is in the middle of a title the first one agreed to delete
  request(mia.id, 300, 'movie', 'Gemeinsamer Film');
  const agreedOffer = app.repo.createCleanupOffer({ ...app.repo.botRequestsForUser(mia.id)[0], tmdb_id: 300 }, mia.wa_id);
  await answerCleanup.run({ offerId: agreedOffer.id, agree: true }, toolCtx(mia));
  request(ben.id, 300, 'movie', 'Gemeinsamer Film');
  const admin = app.repo.listAdmins()[0];
  await assert.rejects(decideCleanup.run({ offerId: agreedOffer.id, action: 'delete' }, toolCtx(admin, true)), /noch offen/);
  assert.equal(app.repo.getCleanupOffer(agreedOffer.id)!.status, 'agreed');
});

test('waits CLEANUP_AFTER_DAYS after the last playback and can be switched off', async () => {
  const config = app.ctx.config as { CLEANUP_OFFERS: boolean; CLEANUP_AFTER_DAYS: number };
  const tom = user('4915100000104', 'Tom', 'jf-tom');
  request(tom.id, 400, 'movie', 'Gerade gesehen');
  played['jf-tom'] = { 400: [1, 1, 2] }; // watched two days ago
  const fresh = () => {
    app.repo.setKv('cleanup_last_run', '2000-01-01T00:00:00Z');
    for (const r of app.repo.botRequestsForUser(tom.id)) app.repo.setKv(`cleanup_check:${r.id}`, '2000-01-01T00:00:00Z');
  };

  config.CLEANUP_AFTER_DAYS = 7;
  fresh();
  assert.equal((await checkCleanupOffers(app.ctx, () => {}, noon)).length, 0);

  config.CLEANUP_OFFERS = false;
  config.CLEANUP_AFTER_DAYS = 1;
  fresh();
  assert.equal((await checkCleanupOffers(app.ctx, () => {}, noon)).length, 0);

  config.CLEANUP_OFFERS = true;
  fresh();
  const made = await checkCleanupOffers(app.ctx, () => {}, noon);
  assert.equal(made.length, 1);
  assert.equal(app.repo.getCleanupOffer(made[0])!.title, 'Gerade gesehen');
});

test('Silo users: progress comes from Silo, an unseen Silo title is not offered', async () => {
  const siloSeen: Record<string, [number, number]> = { 'movie-tmdb-500': [1, 1], 'movie-tmdb-501': [0, 1] };
  app.ctx.services.silo = {
    findByTmdb: async (_t: string, tmdbId: number) => ({ id: `movie-tmdb-${tmdbId}`, tmdbId: String(tmdbId) }),
    watchState: async (username: string, itemId: string) => {
      assert.equal(username, 'sara');
      const [p, t] = siloSeen[itemId] ?? [0, 1];
      return { played: p, total: t };
    },
  } as never;
  const sara = app.repo.createUser('4915100000105', { status: 'active', display_name: 'Sara', silo_username: 'sara' });
  request(sara.id, 501, 'movie', 'Noch offen');
  request(sara.id, 500, 'movie', 'Auf Silo gesehen');
  app.repo.setKv('cleanup_last_run', '2000-01-01T00:00:00Z');
  try {
    const made = await checkCleanupOffers(app.ctx, () => {}, noon);
    assert.deepEqual(made.map((id) => app.repo.getCleanupOffer(id)!.title), ['Auf Silo gesehen']);
  } finally {
    delete app.ctx.services.silo;
  }
});
