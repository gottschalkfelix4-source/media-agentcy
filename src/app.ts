import { withFallback } from './llm/fallback.js';
import { LlmProviders } from './settings/providers.js';
import { Agent } from './agent/agent.js';
import type { AppContext, Messenger } from './agent/context.js';
import { config } from './config.js';
import { openDatabase } from './db/database.js';
import { Repo } from './db/repo.js';
import { createServices } from './integrations/index.js';
import { createProvider } from './llm/index.js';
import { logger } from './logger.js';
import { Router } from './messaging/router.js';
import { NotificationCenter } from './notifier/notifications.js';
import { Poller } from './notifier/poller.js';
import { GROUPS, LLM_KEYS, SERVICE_KEYS } from './settings/registry.js';
import { SettingsStore } from './settings/store.js';

export interface AppOptions {
  /** Non-persistent setting overrides on top of env + web UI settings (used by the local test chat). */
  runtimeOverrides?: Record<string, string>;
}

/** Wires up all components around a given messenger (WhatsApp or console). */
export function createApp(messenger: Messenger, opts: AppOptions = {}) {
  const repo = new Repo(openDatabase(config.dbFile));
  const settings = new SettingsStore(repo, opts.runtimeOverrides);
  const settingsError = settings.applyStartup();
  if (settingsError) logger.error({ error: settingsError }, 'Gespeicherte Einstellungen ungültig – nutze nur .env-Werte');
  logger.level = config.LOG_LEVEL;

  const buildProvider = () => withFallback(createProvider(config), () => {
    const id = repo.getKv('fallback_provider');
    if (!id) return;
    const profiles = new LlmProviders(repo, settings, () => true);
    if (profiles.list().active === id) return;
    const patch = profiles.patchFor(id);
    if (!patch) return;
    const alt = settings.preview(patch);
    if (!alt.ok) return;
    repo.logAction(null, null, 'llm_fallback', { provider: profiles.get(id)?.name });
    return createProvider(alt.config);
  });

  let router: Router | undefined;
  const base = {
    config,
    repo,
    services: createServices(config),
    llm: buildProvider(),
    messenger,
    logger,
    dispatchEvent: (userId: number, text: string) => router?.dispatchEvent(userId, text),
  };
  const notifier = new NotificationCenter(base, (...args) => router!.deliverNotice(...args));
  const ctx: AppContext = { ...base, notify: notifier };
  const agent = new Agent(ctx);
  router = new Router(ctx, agent);
  const poller = new Poller(ctx);

  /** Applies changed settings to the running components. */
  function applySettings(changed: string[]) {
    const keys = new Set(changed);
    if (changed.some((k) => SERVICE_KEYS.has(k))) ctx.services = createServices(config);
    if (changed.some((k) => LLM_KEYS.has(k))) ctx.llm = buildProvider();
    if (keys.has('LOG_LEVEL')) logger.level = config.LOG_LEVEL;
    if (changed.length) logger.info({ changed }, 'Einstellungen übernommen');
  }

  /** Makes sure the admin numbers exist as active admin users (needed for the web console and escalations). */
  function ensureAdminUsers() {
    for (const n of config.ADMIN_NUMBERS) {
      const u = repo.getUserByWaId(n);
      if (!u) repo.createUser(n, { status: 'active', role: 'admin', display_name: config.ADMIN_NAME });
      else if (u.role !== 'admin' || u.status !== 'active') repo.updateUser(u.id, { role: 'admin', status: 'active' });
    }
  }

  ctx.settings = {
    groups: GROUPS,
    view: () => settings.view(),
    preview: (patch) => settings.preview(patch),
    update(patch) {
      const res = settings.update(patch);
      if (!res.ok) return res;
      applySettings(res.changed);
      if (res.changed.includes('ADMIN_NUMBERS')) ensureAdminUsers();
      return { ok: true, changed: res.changed };
    },
  };

  return { ctx, agent, router, poller, notifier, repo, settings, applySettings, ensureAdminUsers };
}

export type App = ReturnType<typeof createApp>;
