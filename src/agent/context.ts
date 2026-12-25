import type { Config } from '../config.js';
import type { Repo, User } from '../db/repo.js';
import type { Services } from '../integrations/index.js';
import type { LLMProvider } from '../llm/index.js';
import type { Logger } from '../logger.js';
import type { SettingGroup } from '../settings/registry.js';
import type { SettingsPatch, SettingView } from '../settings/store.js';

/** Read and change the app's settings at runtime (same store as the web UI). */
export interface SettingsControl {
  groups: SettingGroup[];
  view(): SettingView[];
  /** Validates a patch without saving it. */
  preview(patch: SettingsPatch): { ok: true; config: Config } | { ok: false; error: string };
  /** Saves a patch and applies it to the running components. */
  update(patch: SettingsPatch): { ok: true; changed: string[] } | { ok: false; error: string };
}

/** Transport for outgoing messages (WhatsApp, console, ...). */
export interface Messenger {
  sendText(user: User, text: string): Promise<void>;
  /** Image from a URL with a caption. Optional: without it the caption goes out as text. */
  sendImage?(user: User, url: string, caption: string): Promise<void>;
  setTyping?(user: User, typing: boolean): Promise<void>;
}

/** One user notification. The central notifier dedupes it and picks AI or fixed text. */
export interface UserNotice {
  userId: number;
  /** Local bot_requests row. Revalidate it before delivery, including delayed retries. */
  requestId?: number;
  /** Explicit personal watchlist subscription, separate from a request. */
  follow?: { type: 'movie' | 'tv'; tmdb: number };
  /**
   * Stable key for dedupe. Same key → the user hears about it only once (or once per cooldown).
   * Use the same key for every source that reports the same fact.
   */
  key?: string;
  /** "once" = forever, a number = cooldown in ms. Default: 7 days when a key is set. */
  dedupe?: 'once' | number;
  /** Prompt for the agent (NOTIFY_STYLE=ai). */
  event: string;
  /** Fixed WhatsApp text (NOTIFY_STYLE=template, or mode="template"). */
  template: string;
  /** Overrides NOTIFY_STYLE for this notice. */
  mode?: 'ai' | 'template';
  /** Send right away instead of collecting for a moment. */
  immediate?: boolean;
  /**
   * Additional facts this message already covers (e.g. a request completion also resolves a ticket).
   * They are marked as reported, but do not prevent this notice itself from being sent.
   */
  markKeys?: string[];
}

export interface Notifier {
  fixed?(userId: number, text: string): Promise<boolean>;
  /** Returns false when the same notice was already sent (or is already queued). */
  notify(notice: UserNotice): boolean;
  /** Delivers everything that is currently queued. */
  flush(): Promise<void>;
}

export interface AppContext {
  config: Config;
  repo: Repo;
  services: Services;
  llm: LLMProvider;
  messenger: Messenger;
  logger: Logger;
  /** Missing in tests and tools that run without the settings store. */
  settings?: SettingsControl;
  /** Queue a system event for a user; the agent writes a message to them about it. */
  dispatchEvent(userId: number, eventText: string): void;
  /** Central path for user notifications: dedupes, batches and chooses AI or fixed wording. */
  notify: Notifier;
}

/**
 * Sends a message to all admins and stores it in their chat history so the
 * admin agent has the context when the admin replies.
 */
export async function notifyAdmins(ctx: AppContext, text: string) {
  const admins = ctx.repo.listAdmins();
  if (!admins.length) {
    ctx.logger.warn({ text }, 'Keine Admins registriert – Admin-Nachricht nicht zugestellt (ADMIN_NUMBERS setzen und einmal an den Bot schreiben)');
    return;
  }
  for (const admin of admins) {
    try {
      if (ctx.notify?.fixed) { await ctx.notify.fixed(admin.id, text); continue; }
      await ctx.messenger.sendText(admin, text);
      ctx.repo.addMessage(admin.id, 'assistant', text);
    } catch (err) {
      ctx.logger.error({ err, admin: admin.id }, 'Admin-Benachrichtigung fehlgeschlagen');
    }
  }
}

export function userLabel(u: User) {
  const name = u.display_name ?? u.push_name ?? 'Unbekannt';
  const phone = u.wa_id.startsWith('lid:') ? u.wa_id : `+${u.wa_id}`;
  return `${name} (#${u.id}, ${phone})`;
}
