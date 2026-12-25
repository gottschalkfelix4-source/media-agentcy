/**
 * Central user notifications: dedupe, cooldown and batching.
 * Run: npm test
 */
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { AppContext } from '../src/agent/context.js';
import type { Config } from '../src/config.js';
import { openDatabase } from '../src/db/database.js';
import { Repo } from '../src/db/repo.js';
import type { Logger } from '../src/logger.js';
import { NotificationCenter, availabilityKey, ticketFinalKey } from '../src/notifier/notifications.js';

const db = openDatabase(path.join(mkdtempSync(path.join(tmpdir(), 'mag-notify-')), 'test.db'));
const repo = new Repo(db);
after(() => db.close());

const logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
} as unknown as Logger;

function setup(style: 'ai' | 'template' = 'ai') {
  const config = { NOTIFY_STYLE: style, NOTIFY_COALESCE_MS: 60_000 } as unknown as Config;
  const sent: { text: string; user: number }[] = [];
  const events: { userId: number; text: string }[] = [];
  const ctx = {
    config,
    repo,
    services: {},
    llm: {},
    messenger: {
      async sendText(user: { id: number }, text: string) {
        sent.push({ user: user.id, text });
      },
    },
    logger,
    dispatchEvent(userId: number, text: string) {
      events.push({ userId, text });
    },
  } as unknown as Omit<AppContext, 'notify'>;
  return { notifier: new NotificationCenter(ctx), sent, events, config };
}

test('same key is only announced once, different keys are bundled into one message', async () => {
  const { notifier, events } = setup('ai');
  const user = repo.createUser('4915100000301', { status: 'active' });

  assert.equal(notifier.notify({ userId: user.id, key: 'a', event: 'Ereignis A', template: 'A' }), true);
  assert.equal(notifier.notify({ userId: user.id, key: 'b', event: 'Ereignis B', template: 'B' }), true);
  assert.equal(notifier.notify({ userId: user.id, key: 'a', event: 'Ereignis A nochmal', template: 'A' }), false, 'queued key is not queued twice');

  await notifier.flush();
  assert.equal(events.length, 1, 'both events become one agent run');
  assert.match(events[0]!.text, /Ereignis A/);
  assert.match(events[0]!.text, /Ereignis B/);
  assert.match(events[0]!.text, /EINER kurzen Nachricht/, 'the agent is told to combine them');

  assert.equal(notifier.notify({ userId: user.id, key: 'a', event: 'Ereignis A', template: 'A' }), false, 'already sent before');
  assert.equal(notifier.notify({ userId: user.id, key: 'b', event: 'Ereignis B', template: 'B' }), false, 'already sent before');
});

test('template style sends one combined fixed message', async () => {
  const { notifier, sent } = setup('template');
  const user = repo.createUser('4915100000302', { status: 'active' });

  notifier.notify({ userId: user.id, key: 'movie:1', event: 'e1', template: '🎬 Film 1 ist da' });
  notifier.notify({ userId: user.id, key: 'movie:2', event: 'e2', template: '🎬 Film 2 ist da' });
  await notifier.flush();

  assert.equal(sent.length, 1);
  assert.match(sent[0]!.text, /Film 1/);
  assert.match(sent[0]!.text, /Film 2/);
});

test('same title from different sources shares the availability key', () => {
  assert.equal(availabilityKey('Dune (2021)', 438631, 'movie'), availabilityKey('Dune', 438631, 'movie'));
  assert.equal(availabilityKey('Dune', undefined, 'movie'), 'available:movie:dune');
  assert.notEqual(availabilityKey('Dune', undefined, 'movie'), availabilityKey('Dune', undefined, 'tv'), 'film and series stay apart');
  assert.notEqual(availabilityKey('Dune', undefined, 'movie'), availabilityKey('Dune: Part Two', undefined, 'movie'));
  assert.equal(availabilityKey('1917', undefined, 'movie'), 'available:movie:1917', 'a number that is the title is not stripped');
  assert.notEqual(availabilityKey('Blade Runner 2049', undefined, 'movie'), availabilityKey('Blade Runner', undefined, 'movie'));
  assert.equal(availabilityKey(undefined, 123, 'movie'), 'available:movie:tmdb:123');
  assert.equal(availabilityKey('', 123, 'movie'), 'available:movie:tmdb:123');
  assert.equal(ticketFinalKey(7), 'ticket:7:final');
});

test('a cooldown key can be sent again later', async () => {
  const { notifier, sent } = setup('template');
  const user = repo.createUser('4915100000303', { status: 'active' });
  const notice = { userId: user.id, key: 'cooldown', dedupe: 200 as const, event: 'e', template: 'Hinweis' };

  assert.equal(notifier.notify(notice), true);
  await notifier.flush();
  assert.equal(sent.length, 1);
  assert.equal(notifier.notify(notice), false, 'still inside the cooldown');
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(notifier.notify(notice), true, 'cooldown is over');
  await notifier.flush();
});

test('markKeys records facts that the message already covers', async () => {
  const { notifier, events } = setup('ai');
  const user = repo.createUser('4915100000305', { status: 'active' });

  notifier.notify({
    userId: user.id,
    key: 'watch:1:done',
    markKeys: ['ticket:7:final', availabilityKey('Dune (2021)', undefined, 'movie')],
    event: 'Die neue Version von Dune ist da',
    template: 'Dune ist da',
  });
  await notifier.flush();
  assert.equal(events.length, 1);

  assert.equal(
    notifier.notify({ userId: user.id, key: ticketFinalKey(7), event: 'Ticket gelöst', template: 'Ticket gelöst' }),
    false,
    'a later ticket resolution is already covered by the watch message',
  );
  assert.equal(
    notifier.notify({ userId: user.id, key: availabilityKey('Dune', undefined, 'movie'), event: 'Dune verfügbar', template: 'Dune verfügbar' }),
    false,
    'a later availability message is already covered by the watch message',
  );
});

test('markKeys also replaces a queued availability message from the same run', async () => {
  const { notifier, events } = setup('ai');

  const first = repo.createUser('4915100000306', { status: 'active' });
  repo.addBotRequest({ user_id: first.id, media_type: 'movie', title: 'Arrival', tmdb_id: 329865, source: 'seerr', external_id: '43' });
  notifier.notify({ userId: first.id, key: 'watch:2:done', markKeys: [availabilityKey('Arrival', undefined, 'movie')], event: 'Arrival ist da', template: 'Arrival ist da' });
  assert.equal(
    notifier.notify({ userId: first.id, requestId: repo.botRequestsForUser(first.id)[0].id, key: availabilityKey('Arrival', undefined, 'movie'), event: 'Arrival verfügbar', template: 'Arrival verfügbar' }),
    false,
    'the watch message already covers it',
  );

  const second = repo.createUser('4915100000307', { status: 'active' });
  repo.addBotRequest({ user_id: second.id, media_type: 'movie', title: 'Arrival', tmdb_id: 329865, source: 'seerr', external_id: '44' });
  assert.equal(notifier.notify({ userId: second.id, requestId: repo.botRequestsForUser(second.id)[0].id, key: availabilityKey('Arrival', undefined, 'movie'), event: 'Arrival verfügbar', template: 'Arrival verfügbar' }), true);
  notifier.notify({ userId: second.id, key: 'watch:3:done', markKeys: [availabilityKey('Arrival', undefined, 'movie')], event: 'Arrival ist da', template: 'Arrival ist da' });

  await notifier.flush();
  assert.equal(events.length, 2, 'one message per user');
  assert.match(events[0]!.text, /Arrival ist da/);
  assert.doesNotMatch(events[0]!.text, /Arrival verfügbar/);
  assert.match(events[1]!.text, /Arrival ist da/);
  assert.doesNotMatch(events[1]!.text, /Arrival verfügbar/);
});

test('availability requires an owned request or a matching personal watchlist entry', async () => {
  const { notifier, sent } = setup('template');
  const user = repo.createUser('4915100000308', { status: 'active' });
  const notice = { userId: user.id, template: 'Arrival', event: 'Arrival', key: availabilityKey('Arrival', 329865, 'movie') };
  assert.equal(notifier.notify(notice), false);
  assert.equal(notifier.notify({ ...notice, key: 'partial:13' }), false);
  const follow = { type: 'movie', tmdb: 329865 } as const;
  assert.equal(notifier.notify({ ...notice, follow }), false);
  db.prepare('INSERT INTO follows VALUES(?,?,?,?,?)').run(user.id, follow.type, follow.tmdb, 'Arrival', '{}');
  assert.equal(notifier.notify({ ...notice, follow }), true);
  db.prepare('DELETE FROM follows WHERE user_id=?').run(user.id);
  await notifier.flush();
  assert.deepEqual(sent, []);
  db.prepare('INSERT INTO follows VALUES(?,?,?,?,?)').run(user.id, follow.type, follow.tmdb, 'Arrival', '{}');
  assert.equal(notifier.notify({ ...notice, follow }), true);
  await notifier.flush();
  assert.deepEqual(sent.map(s => s.user), [user.id]);
});

test('pending users get no message', async () => {
  const { notifier, sent, events } = setup('ai');
  const user = repo.createUser('4915100000304', { status: 'pending' });
  assert.equal(notifier.notify({ userId: user.id, key: 'x', event: 'e', template: 't' }), true);
  await notifier.flush();
  assert.equal(sent.length, 0);
  assert.equal(events.length, 0);
});
