import type { AppContext, Notifier, UserNotice } from '../agent/context.js';
import { normalizeTitle } from '../integrations/http.js';

/**
 * Central path for notifications to users.
 *
 * All sources (poller, Hermes, ticket updates, ...) report facts through `notify` with a stable key.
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
}

/** Key for "the title is available now", shared by every source (bot request, Seerr, Ombi, auto-fix watch). */
export function availabilityKey(title?: string | null, tmdbId?: number | null, mediaType?: 'movie' | 'tv') {
  // "Dune (2021)" and "Dune" are the same title for this purpose. A year that belongs to the name
  // ("Blade Runner 2049", "1917") stays untouched because it is not in parentheses.
  const cleaned = title?.replace(/[([{]\s*(19|20)\d{2}\s*[)\]}]/g, '') ?? '';
  const normalized = normalizeTitle(cleaned);
  const prefix = mediaType ? `available:${mediaType}` : 'available';
  return normalized ? `${prefix}:${normalized}` : `${prefix}:tmdb:${tmdbId ?? 'unknown'}`;
}

/** Key for the final message about a ticket, so Hermes and the web UI can't both send one. */
export const ticketFinalKey = (ticketId: number) => `ticket:${ticketId}:final`;

export class NotificationCenter implements Notifier {
  private buffer = new Map<number, BufferedNotice[]>();
  private timer?: NodeJS.Timeout;
  private pending = new Set<Promise<void>>();

  constructor(private readonly ctx: Omit<AppContext, 'notify'>) {}

  notify(notice: UserNotice): boolean {
    const mode = notice.mode ?? this.ctx.config.NOTIFY_STYLE;
    const dedupe = notice.dedupe ?? (notice.key ? DEFAULT_DEDUPE_MS : 'once');

    if (notice.key && this.alreadySent(notice.userId, notice.key, dedupe)) return false;
    const list = this.buffer.get(notice.userId) ?? [];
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
    kept.push({ ...notice, markKeys: markKeys.length ? markKeys : undefined, mode, dedupe });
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
    void p.finally(() => this.pending.delete(p));
  }

  private alreadySent(userId: number, key: string, dedupe: 'once' | number) {
    if (dedupe === 'once') return this.ctx.repo.wasNotified(NOTICE_SOURCE, key, userId);
    return this.ctx.repo.wasNotifiedWithin(NOTICE_SOURCE, key, userId, dedupe);
  }

  private remember(userId: number, key: string | undefined) {
    if (key) this.ctx.repo.markNotified(NOTICE_SOURCE, key, userId);
  }

  private async flushUser(userId: number): Promise<void> {
    const list = this.buffer.get(userId);
    if (!list?.length) return;
    this.buffer.delete(userId);
    // Remember before sending: a second event arriving during the send must not duplicate it.
    for (const n of list) {
      this.remember(userId, n.key);
      for (const key of n.markKeys ?? []) this.remember(userId, key);
    }

    const user = this.ctx.repo.getUser(userId);
    if (!user || user.status !== 'active') {
      this.ctx.logger.debug({ user: userId, count: list.length }, 'Benachrichtigung für inaktiven Nutzer verworfen');
      return;
    }

    const fixed = list.filter((n) => n.mode === 'template');
    if (fixed.length) await this.sendFixed(userId, fixed.map((n) => n.template));

    const ai = list.filter((n) => n.mode === 'ai');
    if (ai.length) {
      this.ctx.dispatchEvent(userId, mergeEvents(ai.map((n) => n.event)));
      if (list.length > 1) this.ctx.logger.info({ user: userId, count: list.length }, 'Benachrichtigungen gebündelt');
    }
  }

  private async sendFixed(userId: number, texts: string[]) {
    const user = this.ctx.repo.getUser(userId);
    if (!user) return;
    const text = [...new Set(texts)].join('\n\n');
    try {
      await this.ctx.messenger.sendText(user, text);
      this.ctx.repo.addMessage(userId, 'assistant', text);
    } catch (err) {
      this.ctx.logger.warn({ err, user: userId }, 'Benachrichtigung konnte nicht gesendet werden');
    }
  }
}

function mergeEvents(events: string[]) {
  const unique = [...new Set(events)];
  if (unique.length === 1) return unique[0]!;
  return `Mehrere Ereignisse auf einmal. Fasse sie in EINER kurzen Nachricht zusammen und erzähle nichts doppelt:\n${unique
    .map((e, i) => `${i + 1}. ${e}`)
    .join('\n')}`;
}
