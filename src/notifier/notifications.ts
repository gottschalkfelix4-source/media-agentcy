import type { AppContext, Notifier, UserNotice } from '../agent/context.js';
import { ownsRequest, validCleanup } from '../db/requestOwnership.js';
import type { User } from '../db/repo.js';
import { normalizeTitle } from '../integrations/http.js';
import { quietUntil } from '../messaging/selfService.js';

/**
 * Central path for notifications to users.
 *
 * All sources (poller, ticket updates, ...) report facts through `notify` with a stable key.
 * The notifier:
 * - drops facts that were already reported (dedupe key, persisted in the `notified` table),
 * - collects notices for the same user for a short moment and sends one message instead of several,
 * - chooses AI wording or a fixed template in one place.
 */

const NOTICE_SOURCE = 'notice';
/** How long a key suppresses the same fact by default. */
const DEFAULT_DEDUPE_MS = 7 * 86_400_000;

interface BufferedNotice extends UserNotice {
  mode: 'ai' | 'template';
  dedupe: 'once' | number;
  requestRecipient?: string;
}

const destination = (user: User) => JSON.stringify([user.wa_id, user.wa_jid]);

/** Key for "the title is available now", shared by every source (bot request, Seerr, Ombi, auto-fix watch). */
export function availabilityKey(title?: string | null, tmdbId?: number | null, mediaType?: 'movie' | 'tv') {
  // "Dune (2021)" and "Dune" are the same title for this purpose. A year that belongs to the name
  // ("Blade Runner 2049", "1917") stays untouched because it is not in parentheses.
  const cleaned = title?.replace(/[([{]\s*(19|20)\d{2}\s*[)\]}]/g, '') ?? '';
  const normalized = normalizeTitle(cleaned);
  const prefix = mediaType ? `available:${mediaType}` : 'available';
  return normalized ? `${prefix}:${normalized}` : `${prefix}:tmdb:${tmdbId ?? 'unknown'}`;
}

/** Key for the final message about a ticket, so the poller and the web UI can't both send one. */
export const ticketFinalKey = (ticketId: number) => `ticket:${ticketId}:final`;

interface Delivery {
  id: number;
  user_id: number;
  mode: string;
  payload: string;
  reply: string | null;
  attempts: number;
  recipient: string | null;
}

export class NotificationCenter implements Notifier {
  private buffer = new Map<number, BufferedNotice[]>();
  private timer?: NodeJS.Timeout;
  private pending = new Set<Promise<void>>();

  constructor(private readonly ctx: Omit<AppContext, 'notify'>,
    private readonly deliver?: (userId: number, event: string, cached: string | null, save: (reply: string) => void, valid: () => boolean) => Promise<boolean | void>) {
    const db = ctx.repo.db;
    db.exec("UPDATE outbox SET status='retry' WHERE status='sending'");
    for (const row of db.prepare("SELECT * FROM outbox WHERE status='buffered'").all() as unknown as Delivery[]) {
      this.buffer.set(row.user_id, [...(this.buffer.get(row.user_id) ?? []), ...JSON.parse(row.payload)]);
    }
    if (this.buffer.size) this.timer = setTimeout(() => void this.flush(), 15000);
  }

  notify(notice: UserNotice): boolean {
    const mode = notice.mode ?? this.ctx.config.NOTIFY_STYLE;
    const dedupe = notice.dedupe ?? (notice.key ? DEFAULT_DEDUPE_MS : 'once');
    const user = this.ctx.repo.getUser(notice.userId);
    const requestRecipient = notice.requestId !== undefined && user ? destination(user) : undefined;
    if (!this.permitted({ ...notice, requestRecipient }, user)) return false;

    if (notice.key && this.alreadySent(notice.userId, notice.key, dedupe)) return false;
    const list = (this.buffer.get(notice.userId) ?? []).filter(n => this.permitted(n, user));
    // The same fact can arrive from several sources within one poll run. A queued notice can also
    // already cover this key through markKeys (e.g. a watch message covers "title is available").
    if (notice.key && (list.some((n) => n.key === notice.key) || list.some((n) => n.markKeys?.includes(notice.key!)))) return false;

    // This notice may cover facts that are still queued from an earlier source. Drop those and
    // carry their keys over, so they are not announced again later.
    const covered = new Set(notice.markKeys ?? []);
    const dropped = covered.size ? list.filter((n) => n.key && covered.has(n.key)) : [];
    const kept = dropped.length ? list.filter((n) => !dropped.includes(n)) : list;
    const inherited = dropped.flatMap((n) => [n.key, ...(n.markKeys ?? [])]).filter((k): k is string => !!k);
    const markKeys = [...new Set([...(notice.markKeys ?? []), ...inherited])];
    kept.push({ ...notice, requestRecipient, markKeys: markKeys.length ? markKeys : undefined, mode, dedupe });
    const db = this.ctx.repo.db;
    db.exec('BEGIN');
    try {
      db.prepare("DELETE FROM outbox WHERE user_id=? AND status='buffered'").run(notice.userId);
      for (const kind of ['ai', 'template']) {
        const batch = kept.filter(n => n.mode === kind);
        if (batch.length) db.prepare('INSERT INTO outbox(user_id,mode,payload,updated,recipient) VALUES(?,?,?,?,?)')
          .run(notice.userId, kind, JSON.stringify(batch), Date.now(), user?.wa_id ?? null);
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
    this.buffer.set(notice.userId, kept);

    const wait = this.ctx.config.NOTIFY_COALESCE_MS;
    if (notice.immediate || wait <= 0) {
      this.track(this.flushUser(notice.userId));
    } else {
      this.timer ??= setTimeout(() => void this.flush(), wait);
    }
    return true;
  }

  async flush(): Promise<void> {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const userIds = [...this.buffer.keys()];
    await Promise.allSettled(userIds.map((id) => this.flushUser(id)));
    if (this.pending.size) await Promise.allSettled([...this.pending]);
  }

  private track(p: Promise<void>) {
    this.pending.add(p);
    void p.catch(err => this.ctx.logger.error({err}, 'Versandwarteschlange')).finally(() => this.pending.delete(p));
  }

  private alreadySent(userId: number, key: string, dedupe: 'once' | number) {
    if (dedupe === 'once') return this.ctx.repo.wasNotified(NOTICE_SOURCE, key, userId);
    return this.ctx.repo.wasNotifiedWithin(NOTICE_SOURCE, key, userId, dedupe);
  }

  private remember(userId: number, key: string | undefined) {
    if (key) this.ctx.repo.markNotified(NOTICE_SOURCE, key, userId);
  }

  private permitted(n: Pick<BufferedNotice, 'userId' | 'key' | 'requestId' | 'requestRecipient' | 'follow'>, user?: User) {
    if (n.userId !== undefined && n.userId !== user?.id) return false;
    if (n.key?.startsWith('cleanup:') || n.key?.startsWith('cleanup-deleted:')) {
      if (!user || !n.requestId || n.requestRecipient !== destination(user)) return false;
      const parts = /^(cleanup|cleanup-deleted):([1-9]\d*)$/.exec(n.key);
      if (!parts) return false;
      const offer = this.ctx.repo.getCleanupOffer(Number(parts[2]));
      return !!offer && offer.request_id === n.requestId && offer.user_id === user.id &&
        validCleanup(this.ctx.repo, offer, parts[1] === 'cleanup' ? 'asked' : 'deleted');
    }
    if (n.requestId === undefined) {
      if (n.key?.startsWith('partial:')) return false;
      if (n.follow && user) {
        const row = this.ctx.repo.db.prepare('SELECT title FROM follows WHERE user_id=? AND type=? AND tmdb=?')
          .get(user.id, n.follow.type, n.follow.tmdb);
        return !!row && (!n.key?.startsWith('available:') || n.key === availabilityKey(String(row.title), n.follow.tmdb, n.follow.type));
      }
      return !n.key?.startsWith('available:');
    }
    if (!user || n.requestRecipient !== destination(user)) return false;
    const r = this.ctx.repo.getBotRequest(n.requestId);
    if (!r || r.user_id !== user.id || !ownsRequest(this.ctx.repo, r)) return false;
    if (n.key?.startsWith('available:')) return n.key === availabilityKey(r.title, r.tmdb_id, r.media_type);
    if (n.key?.startsWith('partial:')) return r.media_type === 'tv' && n.key === 'partial:' + r.id;
    return true;
  }

  private async flushUser(userId: number): Promise<void> {
    const list = this.buffer.get(userId);
    if (!list?.length) return;
    const db = this.ctx.repo.db;
    // Reserve dedupe keys and release durable batches atomically. Delivery is tracked separately.
    db.exec('BEGIN');
    let rows: Delivery[];
    try {
      const user = this.ctx.repo.getUser(userId);
      for (const n of list) {
        if (!this.permitted(n, user)) continue;
        this.remember(userId, n.key);
        for (const key of n.markKeys ?? []) this.remember(userId, key);
      }
      rows = db.prepare("UPDATE outbox SET status='retry' WHERE user_id=? AND status='buffered' RETURNING *")
        .all(userId) as unknown as Delivery[];
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
    this.buffer.delete(userId);
    await Promise.all(rows.map(row => this.send(row)));
  }

  async fixed(userId: number, text: string) {
    const row = this.ctx.repo.db.prepare("INSERT INTO outbox(user_id,mode,payload,status,updated,recipient) VALUES(?,'template',?,'retry',?,?) RETURNING *")
      .get(userId, JSON.stringify([{ template:text }]), Date.now(), this.ctx.repo.getUser(userId)?.wa_id ?? null) as unknown as Delivery;
    await this.send(row);
    return this.ctx.repo.db.prepare('SELECT status FROM outbox WHERE id=?').get(row.id)?.status === 'sent';
  }

  async retryDue(id?: number) {
    const db = this.ctx.repo.db;
    if (id !== undefined) db.prepare("UPDATE outbox SET status='retry', attempts=0, due=0 WHERE id=? AND status IN ('failed','retry')").run(id);
    const rows = db.prepare("SELECT * FROM outbox WHERE status='retry' AND due<=? AND (? IS NULL OR id=?) ORDER BY id LIMIT 10")
      .all(Date.now(), id ?? null, id ?? null) as unknown as Delivery[];
    await Promise.all(rows.map(row => this.send(row)));
  }

  private async send(row: Delivery) {
    const { repo, messenger, logger } = this.ctx;
    const db = repo.db;
    if (!db.prepare("UPDATE outbox SET status='sending', attempts=attempts+1 WHERE id=? AND status='retry'").run(row.id).changes) return;
    const user = repo.getUser(row.user_id);
    const finish = (status: string) => db.prepare("UPDATE outbox SET status=?, payload='[]', reply=NULL, updated=? WHERE id=?")
      .run(status, Date.now(), row.id);
    if (!user || user.status !== 'active' || user.wa_id !== row.recipient) { finish('cancelled'); return; }
    const original: BufferedNotice[] = JSON.parse(row.payload);
    const batch = original.filter(n => this.permitted(n, user));
    if (!batch.length) { finish('cancelled'); return; }
    if (batch.length !== original.length) {
      // A cached AI reply may still mention a removed request in a mixed batch.
      row.reply = null;
      db.prepare('UPDATE outbox SET payload=?,reply=NULL WHERE id=?').run(JSON.stringify(batch), row.id);
    }
    const due = quietUntil(repo.getKv('quiet:' + user.id));
    if (due && batch.some(n => n.event !== undefined)) {
      db.prepare("UPDATE outbox SET status='retry', attempts=attempts-1, due=? WHERE id=?").run(due, row.id);
      return;
    }
    let text: string | undefined;
    try {
      if (row.mode === 'template') {
        text = [...new Set(batch.map(n => n.template))].join('\n\n');
        await messenger.sendText(user, text);
      } else {
        const event = mergeEvents(batch.map(n => n.event));
        if (this.deliver) {
          const valid = () => {
            const current = repo.getUser(user.id);
            return current?.status === 'active' && current.wa_id === row.recipient && batch.every(n => this.permitted(n, current));
          };
          const delivered = await this.deliver(user.id, event, row.reply, reply => {
            db.prepare('UPDATE outbox SET reply=? WHERE id=?').run(reply, row.id);
          }, valid);
          if (delivered === false) { finish('cancelled'); return; }
        } else await this.ctx.dispatchEvent(user.id, event);
      }
    } catch (err) {
      const now = Date.now();
      repo.logAction(user.id, null, 'notice_error', { id: row.id, attempt: row.attempts + 1 });
      db.prepare('UPDATE outbox SET status=?, due=?, updated=? WHERE id=?')
        .run(row.attempts >= 5 ? 'failed' : 'retry', now + 30000 * 2 ** row.attempts, now, row.id);
      logger.warn({ err, user: user.id }, 'Versand fehlgeschlagen');
      return;
    }
    finish('sent');
    if (text) repo.addMessage(user.id, 'assistant', text);
    repo.logAction(user.id, null, 'notice_sent', { id: row.id, count: batch.length });
  }
}

function mergeEvents(events: string[]) {
  const unique = [...new Set(events)];
  if (unique.length === 1) return unique[0]!;
  return `Mehrere Ereignisse auf einmal. Fasse sie in EINER kurzen Nachricht zusammen und erzähle nichts doppelt:\n${unique
    .map((e, i) => `${i + 1}. ${e}`)
    .join('\n')}`;
}
