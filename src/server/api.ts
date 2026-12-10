import { Hono, type Context } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { streamSSE } from 'hono/streaming';
import QRCode from 'qrcode';
import { z } from 'zod';
import type { App } from '../app.js';
import { blockedBy, limitStatus, resetLimits } from '../agent/abuse.js';
import { userLabel } from '../agent/context.js';
import { isEmail, onboardOnApproval, onboardSilo, onboardUser, type OnboardResult } from '../agent/onboarding.js';
import { handToHermes, hermesEnabled } from '../agent/hermes.js';
import { config, type Config } from '../config.js';
import type { TicketStatus, User, UserPatch } from '../db/repo.js';
import { bus, type AppEvent } from '../events.js';
import { createServices, enabledServices, pingAll, type Services } from '../integrations/index.js';
import { createProvider, LLMError } from '../llm/index.js';
import { chatgptAuth, REDIRECT_URI } from '../llm/chatgptAuth.js';
import { grokAuth } from '../llm/grokAuth.js';
import { opencodeGoAuth } from '../llm/opencodeGoAuth.js';
import { recentLogs } from '../logger.js';
import { LlmProviders, VALUE_KEYS, type ProviderPatch } from '../settings/providers.js';
import { GROUPS } from '../settings/registry.js';
import type { WhatsAppClient } from '../whatsapp/client.js';
import { SESSION_COOKIE, type WebAuth } from './auth.js';
import { syncRequests } from '../notifier/requestSync.js';
import { ticketFinalKey } from '../notifier/notifications.js';
import { getMaintenance, getOutage, setMaintenance } from '../notifier/outage.js';
import { mergeAccounts, missingLinks, normalizePhone, type MediaAccountLists } from './userImport.js';

export interface ApiDeps {
  app: App;
  auth: WebAuth;
  whatsapp?: WhatsAppClient;
  startedAt: Date;
  version: string;
}

class HttpError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 502,
    message: string,
  ) {
    super(message);
  }
}

const TICKET_STATUSES = ['open', 'auto_fixing', 'escalated', 'resolved', 'closed'] as const;
const ACTIVE_TICKETS: TicketStatus[] = ['open', 'auto_fixing', 'escalated'];

const importWelcomeEvent = (adminName: string, displayName?: string | null) =>
  `${adminName} hat dich gerade für diesen Nutzer${displayName ? ` (Name: ${displayName})` : ''} eingerichtet. Der Nutzer hat dir noch nie geschrieben und kennt dich noch nicht. Schreib ihm eine kurze erste Nachricht: wer du bist, dass ${adminName} dich eingerichtet hat, und in 2-3 Sätzen, wobei du helfen kannst (Filme/Serien anfragen, Probleme melden, Benachrichtigung wenn Anfragen fertig sind).`;

/** What the web UI gets back about an onboarding, never the password. */
const onboardingInfo = (r: OnboardResult | undefined) => ({
  jellyfinUser: r?.jellyfin?.username,
  siloUser: r?.silo?.username,
  siloWaitingForEmail: r?.siloWaitingForEmail ?? false,
  errors: r?.errors ?? [],
});

const welcomeEvent = (displayName?: string | null, note?: string) =>
  `Der Admin hat dich gerade freigeschaltet. Begrüße den Nutzer kurz${displayName ? ` (Name: ${displayName})` : ''}, stell dich vor und erkläre in 2-3 Sätzen, wobei du helfen kannst (Filme/Serien anfragen, Probleme melden, Benachrichtigung wenn Anfragen fertig sind). Beantworte ggf. auch seine erste Nachricht aus dem Verlauf.${note ? ` ${note}` : ''}`;

async function body<S extends z.ZodType>(c: Context, schema: S): Promise<z.output<S>> {
  const raw = await c.req.json().catch(() => {
    throw new HttpError(400, 'Ungültiges JSON');
  });
  const res = schema.safeParse(raw);
  if (!res.success) throw new HttpError(400, z.prettifyError(res.error));
  return res.data;
}

const idParam = (c: Context, name = 'id') => {
  const n = Number(c.req.param(name));
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Ungültige ID');
  return n;
};

/**
 * Address used for the login lockout. X-Forwarded-For is set by the client unless a proxy overwrites it,
 * so it only counts with TRUST_PROXY – and then only its last hop, the one our own proxy appended.
 */
export function clientIp(c: Context, trustProxy: boolean) {
  const socket = (c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress;
  if (trustProxy) {
    const hops = c.req.header('x-forwarded-for')?.split(',').map((h) => h.trim()).filter(Boolean);
    if (hops?.length) return hops[hops.length - 1];
  }
  return socket ?? '?';
}

/** Session cookie options; behind a TLS-terminating proxy the request URL is http:, so trust X-Forwarded-Proto there. */
function cookieOptions(c: Context, maxAge: number) {
  const https = c.req.url.startsWith('https:') || (config.TRUST_PROXY && c.req.header('x-forwarded-proto')?.split(',')[0].trim() === 'https');
  return { httpOnly: true, sameSite: 'Strict' as const, path: '/', maxAge, secure: https };
}

const errText = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** Model ids of a provider: its own listing if it has one, else the OpenAI-compatible /models. */
async function listModels(cfg: Config): Promise<string[]> {
  const provider = createProvider(cfg);
  if (provider.listModels) return (await provider.listModels()).sort();
  const { llm } = cfg;
  const res = await fetch(`${llm.baseUrl}/models`, { headers: llm.apiKey ? { authorization: `Bearer ${llm.apiKey}` } : {}, signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { data?: { id: string; supported_parameters?: string[] }[] };
  // OpenRouter tells which models support tools – only those work for the agent.
  return (data.data ?? [])
    .filter((m) => !m.supported_parameters || m.supported_parameters.includes('tools'))
    .map((m) => m.id)
    .sort();
}

async function testService(target: string, cfg: Config): Promise<string> {
  if (target === 'llm') {
    const llm = createProvider(cfg);
    const started = Date.now();
    const res = await llm.complete({
      model: cfg.llm.model,
      messages: [
        { role: 'system', content: 'Du bist ein Verbindungstest. Antworte nur mit dem Wort OK.' },
        { role: 'user', content: 'Test' },
      ],
    });
    return `Antwort von ${cfg.llm.model} in ${((Date.now() - started) / 1000).toFixed(1)} s: „${(res.content ?? '').trim().slice(0, 60)}“`;
  }
  const s = createServices(cfg)[target as keyof Services];
  if (!s) throw new Error('URL und API-Key/Token ausfüllen');
  switch (target) {
    case 'jellyfin': {
      const jf = s as NonNullable<Services['jellyfin']>;
      const info = await jf.systemInfo();
      const users = await jf.users();
      return `Verbunden: Jellyfin ${info.Version}, ${users.length} Benutzer`;
    }
    case 'plex': {
      const plex = s as NonNullable<Services['plex']>;
      const r = await plex.ping();
      const sections = await plex.sections();
      return `Verbunden: Plex ${r.version}, ${sections.length} Bibliotheken`;
    }
    case 'silo': {
      const silo = s as NonNullable<Services['silo']>;
      const r = await silo.ping();
      const [users, libs] = await Promise.all([silo.users(), silo.libraries()]);
      return `Verbunden: Silo${r.version ? ` ${r.version}` : ''} als ${r.name ?? '?'}, ${users.length} Konten, ${libs.length} Bibliotheken`;
    }
    case 'seerr': {
      const seerr = s as NonNullable<Services['seerr']>;
      const r = await seerr.ping();
      const users = await seerr.users();
      return `Verbunden: Version ${r.version}, ${users.length} Benutzer`;
    }
    case 'sonarr':
    case 'radarr': {
      const arr = s as NonNullable<Services['radarr']>;
      const r = await arr.ping();
      const health = await arr.health();
      return `Verbunden: Version ${r.version}${health.length ? `, ${health.length} Warnung(en): ${health[0].message}` : ', keine Warnungen'}`;
    }
    default: {
      await s.ping();
      return 'Verbunden';
    }
  }
}

export function createApi(deps: ApiDeps) {
  const { app, auth, whatsapp } = deps;
  const { repo, router, poller, settings, ctx } = app;
  const api = new Hono();

  let serviceCache: { at: number; data: Record<string, string> } | undefined;
  async function serviceStatus(force = false) {
    if (!force && serviceCache && Date.now() - serviceCache.at < 30_000) return serviceCache.data;
    const data = await pingAll(ctx.services);
    serviceCache = { at: Date.now(), data };
    return data;
  }

  const getUserOr404 = (id: number) => {
    const u = repo.getUser(id);
    if (!u) throw new HttpError(404, 'Nutzer nicht gefunden');
    return u;
  };

  const consoleAdmin = (): User => {
    app.ensureAdminUsers();
    const admin = repo.listAdmins()[0];
    if (!admin) throw new HttpError(409, 'Keine Admin-Nummer eingetragen. Lege sie unter Einstellungen → Allgemein fest.');
    return admin;
  };

  api.onError((err, c) => {
    if (err instanceof HttpError) return c.json({ error: err.message }, err.status);
    ctx.logger.error({ err, path: c.req.path }, 'API-Fehler');
    return c.json({ error: errText(err) }, 500);
  });

  // ---------------------------------------------------------------- auth

  api.get('/auth/me', (c) => c.json({ authenticated: auth.validSession(getCookie(c, SESSION_COOKIE)), passwordFromEnv: auth.passwordFromEnv, botName: ctx.config.BOT_NAME }));

  api.post('/auth/login', async (c) => {
    const { password } = await body(c, z.object({ password: z.string().min(1) }));
    const res = await auth.login(password, clientIp(c, ctx.config.TRUST_PROXY), c.req.header('user-agent'));
    if (!res.ok) return c.json({ error: res.error }, 401);
    setCookie(c, SESSION_COOKIE, res.token, cookieOptions(c, res.maxAge));
    return c.json({ ok: true });
  });

  api.post('/auth/logout', (c) => {
    auth.logout(getCookie(c, SESSION_COOKIE));
    deleteCookie(c, SESSION_COOKIE, { path: '/' });
    return c.json({ ok: true });
  });

  // Everything below needs a session.
  api.use('*', async (c, next) => {
    if (!auth.validSession(getCookie(c, SESSION_COOKIE))) return c.json({ error: 'Nicht angemeldet' }, 401);
    // CSRF: the cookie is SameSite=Strict; additionally require JSON for requests that could be sent by a plain HTML form.
    // (Cross-origin DELETE/PATCH/PUT always need a CORS preflight, which we never grant.)
    if (c.req.method === 'POST' && !c.req.header('content-type')?.includes('application/json')) {
      return c.json({ error: 'Content-Type muss application/json sein' }, 415);
    }
    await next();
  });

  api.post('/auth/password', async (c) => {
    const { current, next } = await body(c, z.object({ current: z.string(), next: z.string() }));
    const err = await auth.changePassword(current, next);
    if (err) throw new HttpError(400, err);
    const res = await auth.login(next, 'local', c.req.header('user-agent'));
    if (res.ok) setCookie(c, SESSION_COOKIE, res.token, cookieOptions(c, res.maxAge));
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- live events (SSE)

  api.get('/events', (c) =>
    streamSSE(c, async (stream) => {
      let logPending = false;
      const off = bus.onEvent((e: AppEvent) => {
        if (e.type === 'log') {
          if (logPending) return;
          logPending = true;
          setTimeout(() => {
            logPending = false;
            void stream.writeSSE({ data: JSON.stringify(e) }).catch(() => undefined);
          }, 1000);
          return;
        }
        void stream.writeSSE({ data: JSON.stringify(e) }).catch(() => undefined);
      });
      const ping = setInterval(() => void stream.writeSSE({ event: 'ping', data: '' }).catch(() => undefined), 25_000);
      await stream.writeSSE({ event: 'hello', data: '{}' });
      await new Promise<void>((resolve) => stream.onAbort(resolve));
      clearInterval(ping);
      off();
    }),
  );

  // ---------------------------------------------------------------- overview

  api.get('/overview', async (c) => {
    const byStatus = Object.fromEntries(repo.countUsersByStatus().map((r) => [r.status, r.c]));
    const tickets = Object.fromEntries(repo.countTicketsByStatus().map((r) => [r.status, r.c]));
    const runtime = router.runtimeSnapshot();
    const busy = Object.entries(runtime)
      .filter(([, r]) => r.state !== 'idle')
      .map(([id, r]) => {
        const u = repo.getUser(Number(id));
        return { userId: Number(id), name: u ? (u.display_name ?? u.push_name ?? u.wa_id) : `#${id}`, ...r };
      });
    return c.json({
      bot: {
        name: ctx.config.BOT_NAME,
        version: deps.version,
        startedAt: deps.startedAt.toISOString(),
        llm: { provider: ctx.config.llm.provider, model: ctx.config.llm.model, adminModel: ctx.config.llm.adminModel },
        whatsapp: whatsapp ? { state: whatsapp.state, me: whatsapp.me, connectedSince: whatsapp.connectedSince } : { state: 'disabled' },
        poller: { busy: poller.busy, lastRun: poller.lastRun, intervalMinutes: ctx.config.NOTIFY_POLL_MINUTES },
        services: enabledServices(ctx.services),
        adminNumbers: ctx.config.ADMIN_NUMBERS.length,
      },
      users: { total: Object.values(byStatus).reduce((a, b) => a + b, 0), active: byStatus.active ?? 0, pending: byStatus.pending ?? 0, blocked: byStatus.blocked ?? 0 },
      tickets: { ...tickets, active: ACTIVE_TICKETS.reduce((a, s) => a + (tickets[s] ?? 0), 0) },
      messages: {
        today: repo.countSince('messages', 'start of day', "AND role = 'user'"),
        week: repo.countSince('messages', '-7 days', "AND role = 'user'"),
        byDay: repo.messagesByDay(14),
      },
      requests: { week: repo.countSince('bot_requests', '-7 days'), total: repo.countSince('bot_requests', '-100 years'), pending: repo.pendingBotRequests().length },
      usage: { today: repo.usageTotals('start of day'), month: repo.usageTotals('-30 days') },
      busy,
      pendingUsers: repo.listUsers('pending').map((u) => ({ id: u.id, name: u.display_name ?? u.push_name, wa_id: u.wa_id, created_at: u.created_at })),
      escalated: repo.listTicketsWithUser({ statuses: ['escalated'], limit: 10 }),
      activity: repo.listActions({ limit: 12 }),
    });
  });

  api.get('/services', async (c) => c.json(await serviceStatus(c.req.query('refresh') === '1')));

  api.get('/now-playing', async (c) => {
    const { jellyfin, plex, silo } = ctx.services;
    const users = repo.listUsers();
    const bySilo = new Map(users.filter((u) => u.silo_username).map((u) => [u.silo_username!.toLowerCase(), u]));
    const byJf = new Map(users.filter((u) => u.jellyfin_username).map((u) => [u.jellyfin_username!.toLowerCase(), u]));
    const byPlex = new Map(users.filter((u) => u.plex_username).map((u) => [u.plex_username!.toLowerCase(), u]));
    const out: { server: string; user?: string; userId?: number; title?: string; device?: string; method?: string; paused?: boolean }[] = [];
    const errors: string[] = [];
    if (jellyfin) {
      try {
        for (const s of await jellyfin.sessions()) {
          if (!s.nowPlaying) continue;
          const u = s.user ? byJf.get(s.user.toLowerCase()) : undefined;
          out.push({ server: 'Jellyfin', user: s.user, userId: u?.id, title: s.nowPlaying, device: [s.client, s.device].filter(Boolean).join(' · '), method: s.playMethod });
        }
      } catch (err) {
        errors.push(`Jellyfin: ${errText(err)}`);
      }
    }
    if (plex) {
      try {
        for (const s of await plex.sessions()) {
          const u = s.user ? byPlex.get(s.user.toLowerCase()) : undefined;
          out.push({ server: 'Plex', user: s.user, userId: u?.id, title: s.title, device: s.player, method: s.video, paused: s.state === 'paused' });
        }
      } catch (err) {
        errors.push(`Plex: ${errText(err)}`);
      }
    }
    if (silo) {
      try {
        for (const s of await silo.sessions()) {
          const u = s.user ? bySilo.get(s.user.toLowerCase()) : undefined;
          const who = s.profile && s.profile !== s.user ? `${s.user} (${s.profile})` : s.user;
          out.push({ server: 'Silo', user: who, userId: u?.id, title: s.title, device: s.client, method: s.method, paused: s.paused });
        }
      } catch (err) {
        errors.push(`Silo: ${errText(err)}`);
      }
    }
    return c.json({ sessions: out, errors });
  });

  // ---------------------------------------------------------------- users

  api.get('/users', (c) => {
    const runtime = router.runtimeSnapshot();
    return c.json(
      repo.userOverview().map((u) => ({
        ...u,
        summary: undefined,
        last_message: u.last_message?.slice(0, 140) ?? null,
        runtime: runtime[u.id] ?? { state: 'idle', queued: 0 },
      })),
    );
  });

  api.post('/users', async (c) => {
    const b = await body(
      c,
      z.object({
        phone: z.string(),
        display_name: z.string().trim().min(1).optional(),
        status: z.enum(['active', 'pending', 'blocked']).default('active'),
        /** Create a Jellyfin account right away, send the credentials and a welcome (active users only). */
        onboard: z.boolean().optional(),
      }),
    );
    const p = normalizePhone(b.phone);
    if ('error' in p) throw new HttpError(400, p.error);
    if (repo.getUserByWaId(p.phone)) throw new HttpError(409, 'Diese Nummer gibt es schon');
    const onboard = b.onboard && b.status === 'active';
    if (onboard && !ctx.services.jellyfin) throw new HttpError(400, 'Jellyfin ist nicht konfiguriert');
    if (onboard && !b.display_name) throw new HttpError(400, 'Für das Jellyfin-Konto brauche ich einen Namen');
    const u = repo.createUser(p.phone, { display_name: b.display_name ?? null, status: b.status });
    repo.logAction(u.id, null, 'web_user_created', { phone: p.phone });
    if (!onboard) return c.json(u);
    const onboarding = await onboardOnApproval(ctx, u, true);
    ctx.dispatchEvent(u.id, welcomeEvent(u.display_name, onboarding?.note));
    return c.json({ ...repo.getUser(u.id), onboarding: onboardingInfo(onboarding) });
  });

  api.get('/users/:id', (c) => {
    const u = getUserOr404(idParam(c));
    return c.json({
      user: u,
      label: userLabel(u),
      runtime: router.runtimeFor(u.id),
      facts: repo.listFacts(u.id),
      tickets: repo.listTicketsWithUser({ userId: u.id, limit: 50 }),
      requests: repo.listBotRequests({ userId: u.id, limit: 50 }),
      usage: { month: repo.usageTotals('-30 days', u.id), total: repo.usageTotals('-100 years', u.id), byDay: repo.usageByDay(30, u.id) },
      stats: {
        messages: repo.countMessages(u.id),
        unsummarized: repo.unsummarizedCount(u.id),
        requestsToday: repo.countActionsSince(u.id, 'request_media', '-1 day'),
      },
      limits: { ...limitStatus(ctx, u.id), blocked: blockedBy(ctx, u) ?? null },
      isAdminNumber: ctx.config.ADMIN_NUMBERS.includes(u.wa_id),
    });
  });

  api.patch('/users/:id', async (c) => {
    const id = idParam(c);
    const before = getUserOr404(id);
    const b = await body(
      c,
      z.object({
        display_name: z.string().trim().nullable().optional(),
        status: z.enum(['active', 'pending', 'blocked']).optional(),
        role: z.enum(['user', 'admin']).optional(),
        jellyfin_username: z.string().trim().nullable().optional(),
        jellyfin_user_id: z.string().trim().nullable().optional(),
        plex_username: z.string().trim().nullable().optional(),
        silo_username: z.string().trim().nullable().optional(),
        email: z
          .string()
          .trim()
          .refine((v) => v === '' || isEmail(v), 'Keine gültige E-Mail-Adresse')
          .nullable()
          .optional(),
        seerr_user_id: z.number().int().nullable().optional(),
        ombi_username: z.string().trim().nullable().optional(),
        summary: z.string().nullable().optional(),
        bot_paused: z.boolean().optional(),
        digest: z.boolean().optional(),
        welcome: z.boolean().optional(),
        /** Create a Jellyfin account on approval; omitted = setting ONBOARD_JELLYFIN. */
        onboard: z.boolean().optional(),
      }),
    );
    if (before.role === 'admin' && b.status && b.status !== 'active' && ctx.config.ADMIN_NUMBERS.includes(before.wa_id)) {
      throw new HttpError(400, 'Admin-Nummern können nicht gesperrt werden – erst aus den Admin-Nummern entfernen.');
    }
    const { welcome, bot_paused, digest, onboard, ...rest } = b;
    const patch: UserPatch = {};
    for (const [k, v] of Object.entries(rest)) if (v !== undefined) (patch as Record<string, unknown>)[k] = v === '' ? null : v;
    if (bot_paused !== undefined) patch.bot_paused = bot_paused ? 1 : 0;
    if (digest !== undefined) patch.digest = digest ? 1 : 0;
    // Jellyfin name given without id → look up the id.
    if (patch.jellyfin_username && b.jellyfin_user_id === undefined && ctx.services.jellyfin) {
      const jf = (await ctx.services.jellyfin.users().catch(() => [])).find((x) => x.name.toLowerCase() === patch.jellyfin_username!.toLowerCase());
      patch.jellyfin_user_id = jf?.id ?? null;
    }
    if (patch.jellyfin_username === null) patch.jellyfin_user_id = null;
    repo.updateUser(id, patch);
    repo.logAction(id, null, 'web_user_updated', { fields: Object.keys(patch) });
    let onboarding: Awaited<ReturnType<typeof onboardOnApproval>>;
    if (b.status === 'active' && before.status !== 'active' && welcome !== false) {
      onboarding = await onboardOnApproval(ctx, repo.getUser(id)!, onboard);
      ctx.dispatchEvent(id, welcomeEvent(patch.display_name ?? before.display_name, onboarding?.note));
    }
    return c.json({ ...repo.getUser(id), ...(onboarding ? { onboarding: onboardingInfo(onboarding) } : {}) });
  });

  api.get('/maintenance', (c) =>
    c.json({ maintenance: getMaintenance(repo) ?? null, outage: getOutage(repo) ?? null, detection: ctx.config.OUTAGE_DETECTION }),
  );

  api.put('/maintenance', async (c) => {
    const b = await body(c, z.object({ message: z.string().trim().max(500).nullable(), hours: z.number().positive().max(168).optional() }));
    const r = await setMaintenance(ctx, b.message || null, b.hours);
    return c.json({ maintenance: r.maintenance ?? null, outage: getOutage(repo) ?? null, detection: ctx.config.OUTAGE_DETECTION, notified: r.notified });
  });

  /** Create a Jellyfin account (+ Jellyseerr import) and send the credentials to the user. */
  api.post('/users/:id/onboard', async (c) => {
    const u = getUserOr404(idParam(c));
    if (!ctx.services.jellyfin) throw new HttpError(400, 'Jellyfin ist nicht konfiguriert');
    if (u.jellyfin_user_id || u.jellyfin_username) throw new HttpError(409, 'Nutzer hat schon ein Jellyfin-Konto');
    const r = await onboardUser(ctx, u).catch((err: Error) => {
      throw new HttpError(502, `Jellyfin: ${err.message}`);
    });
    return c.json({ user: repo.getUser(u.id), jellyfinUser: r.jellyfin?.username, seerrUserId: r.seerrUserId, errors: r.errors });
  });

  /**
   * Create a Silo account and send the credentials. Without an e-mail address (given or stored) the user is
   * marked as waiting and the bot asks him for it in the chat.
   */
  api.post('/users/:id/onboard-silo', async (c) => {
    const u = getUserOr404(idParam(c));
    const b = await body(c, z.object({ email: z.string().trim().optional() }));
    if (!ctx.services.silo) throw new HttpError(400, 'Silo ist nicht konfiguriert');
    if (u.silo_username) throw new HttpError(409, 'Nutzer hat schon ein Silo-Konto');
    if (u.status !== 'active') throw new HttpError(400, 'Nutzer erst freischalten');
    if (b.email && !isEmail(b.email)) throw new HttpError(400, 'Keine gültige E-Mail-Adresse');
    const r = await onboardSilo(ctx, u, b.email || undefined).catch((err: Error) => {
      throw new HttpError(502, `Silo: ${err.message}`);
    });
    if (r.siloWaitingForEmail) ctx.dispatchEvent(u.id, `[Silo-Konto] ${ctx.config.ADMIN_NAME} möchte dir ein Silo-Konto einrichten. ${r.note}`);
    repo.logAction(u.id, null, 'web_silo_onboard', { waitingForEmail: !!r.siloWaitingForEmail });
    return c.json({ user: repo.getUser(u.id), ...onboardingInfo(r) });
  });

  api.delete('/users/:id', (c) => {
    const u = getUserOr404(idParam(c));
    if (ctx.config.ADMIN_NUMBERS.includes(u.wa_id)) throw new HttpError(400, 'Admin-Nummern können nicht gelöscht werden');
    repo.deleteUser(u.id);
    repo.logAction(null, null, 'web_user_deleted', { user: userLabel(u) });
    return c.json({ ok: true });
  });

  api.get('/users/:id/messages', (c) => {
    const id = idParam(c);
    getUserOr404(id);
    const before = Number(c.req.query('before')) || undefined;
    const limit = Math.min(200, Number(c.req.query('limit')) || 60);
    return c.json(repo.messagePage(id, { beforeId: before, limit }));
  });

  api.post('/users/:id/messages', async (c) => {
    const u = getUserOr404(idParam(c));
    const { text, mode } = await body(c, z.object({ text: z.string().trim().min(1).max(4000), mode: z.enum(['direct', 'ai']).default('direct') }));
    if (u.status !== 'active') throw new HttpError(400, `Nutzer ist ${u.status}`);
    if (mode === 'ai') {
      ctx.dispatchEvent(u.id, `Der Admin (${ctx.config.ADMIN_NAME}) möchte dem Nutzer Folgendes mitteilen: "${text}". Richte es freundlich in deinem Stil aus.`);
      return c.json({ ok: true, queued: true });
    }
    try {
      await ctx.messenger.sendText(u, text);
    } catch (err) {
      throw new HttpError(502, `Senden fehlgeschlagen: ${errText(err)}`);
    }
    repo.addMessage(u.id, 'assistant', text, 'admin');
    repo.logAction(u.id, null, 'web_message', { length: text.length });
    return c.json({ ok: true });
  });

  api.post('/users/:id/reset-history', (c) => {
    const u = getUserOr404(idParam(c));
    repo.clearHistory(u.id);
    repo.logAction(u.id, null, 'web_reset_history', {});
    return c.json({ ok: true });
  });

  api.post('/users/:id/reset-limits', (c) => {
    const u = getUserOr404(idParam(c));
    resetLimits(ctx, u.id);
    return c.json({ ok: true });
  });

  api.post('/users/:id/facts', async (c) => {
    const u = getUserOr404(idParam(c));
    const { fact } = await body(c, z.object({ fact: z.string().trim().min(1).max(300) }));
    return c.json({ id: repo.addFact(u.id, fact, 'admin') });
  });

  api.delete('/users/:id/facts/:factId', (c) => {
    const u = getUserOr404(idParam(c));
    if (!repo.deleteFact(u.id, idParam(c, 'factId'))) throw new HttpError(404, 'Eintrag nicht gefunden');
    return c.json({ ok: true });
  });

  api.get('/users/:id/playback', async (c) => {
    const u = getUserOr404(idParam(c));
    const { jellyfin, plex, silo } = ctx.services;
    const safe = async <T>(fn: () => Promise<T>) => {
      try {
        return await fn();
      } catch (err) {
        return { error: errText(err) };
      }
    };
    return c.json({
      configured: { jellyfin: !!jellyfin, plex: !!plex, silo: !!silo },
      jellyfin: jellyfin && u.jellyfin_user_id ? { sessions: await safe(() => jellyfin.sessions(u.jellyfin_user_id!)), activity: await safe(() => jellyfin.activity({ userId: u.jellyfin_user_id!, limit: 40 }).then((a) => a.slice(0, 15))) } : null,
      plex: plex && u.plex_username ? { sessions: await safe(() => plex.sessions(u.plex_username!)) } : null,
      silo: silo && u.silo_username ? { sessions: await safe(() => silo.sessions(u.silo_username!)) } : null,
    });
  });

  api.get('/media-accounts', async (c) => {
    const { jellyfin, silo, seerr } = ctx.services;
    const out: { jellyfin?: { id: string; name: string }[]; silo?: { id: string; name: string }[]; seerr?: { id: number; name: string }[]; errors: string[] } = { errors: [] };
    if (jellyfin) {
      try {
        out.jellyfin = (await jellyfin.users()).map((u) => ({ id: u.id, name: u.name }));
      } catch (err) {
        out.errors.push(`Jellyfin: ${errText(err)}`);
      }
    }
    if (silo) {
      try {
        out.silo = (await silo.users()).map((u) => ({ id: u.id, name: u.username }));
      } catch (err) {
        out.errors.push(`Silo: ${errText(err)}`);
      }
    }
    if (seerr) {
      try {
        out.seerr = (await seerr.users()).map((u) => ({ id: u.id, name: u.displayName ?? u.username ?? u.jellyfinUsername ?? u.plexUsername ?? u.email ?? `#${u.id}` }));
      } catch (err) {
        out.errors.push(`Jellyseerr: ${errText(err)}`);
      }
    }
    return c.json(out);
  });

  // ---------------------------------------------------------------- user import

  api.get('/user-import/candidates', async (c) => {
    const { jellyfin, plex, silo, seerr } = ctx.services;
    const lists: MediaAccountLists = {};
    const errors: string[] = [];
    await Promise.all([
      jellyfin && jellyfin.users().then((l) => (lists.jellyfin = l), (err) => errors.push(`Jellyfin: ${errText(err)}`)),
      plex && plex.users().then((l) => (lists.plex = l), (err) => errors.push(`Plex: ${errText(err)}`)),
      silo && silo.users().then((l) => (lists.silo = l), (err) => errors.push(`Silo: ${errText(err)}`)),
      seerr && seerr.users().then((l) => (lists.seerr = l), (err) => errors.push(`Jellyseerr: ${errText(err)}`)),
    ]);
    const users = repo.listUsers();
    const candidates = mergeAccounts(lists, users);
    // Known users get the accounts they are still missing (e.g. Jellyfin for users imported from Plex).
    const linked: string[] = [];
    for (const { userId, patch } of missingLinks(candidates, users)) {
      repo.updateUser(userId, patch);
      repo.logAction(userId, null, 'web_user_linked', patch);
      const u = repo.getUser(userId)!;
      linked.push(u.display_name ?? u.push_name ?? `+${u.wa_id}`);
    }
    return c.json({ sources: { jellyfin: !!jellyfin, plex: !!plex, silo: !!silo, seerr: !!seerr }, candidates, linked, errors });
  });

  api.post('/user-import', async (c) => {
    const b = await body(
      c,
      z.object({
        users: z
          .array(
            z.object({
              phone: z.string(),
              display_name: z.string().trim().max(80).nullish(),
              jellyfin_user_id: z.string().trim().nullish(),
              jellyfin_username: z.string().trim().nullish(),
              plex_username: z.string().trim().nullish(),
              silo_username: z.string().trim().nullish(),
              email: z.string().trim().nullish(),
              seerr_user_id: z.number().int().nullish(),
            }),
          )
          .min(1)
          .max(500),
        status: z.enum(['active', 'pending']).default('active'),
        welcome: z.boolean().default(false),
      }),
    );
    const seen = new Set<string>();
    const results: { phone: string; ok: boolean; action?: 'created' | 'updated'; userId?: number; error?: string }[] = [];
    for (const row of b.users) {
      const p = normalizePhone(row.phone);
      if ('error' in p) {
        results.push({ phone: row.phone, ok: false, error: p.error });
        continue;
      }
      if (seen.has(p.phone)) {
        results.push({ phone: row.phone, ok: false, error: 'Nummer kommt doppelt vor' });
        continue;
      }
      seen.add(p.phone);

      const links: UserPatch = {};
      if (row.jellyfin_username) Object.assign(links, { jellyfin_username: row.jellyfin_username, jellyfin_user_id: row.jellyfin_user_id ?? null });
      if (row.plex_username) links.plex_username = row.plex_username;
      if (row.silo_username) links.silo_username = row.silo_username;
      if (row.seerr_user_id != null) links.seerr_user_id = row.seerr_user_id;

      const existing = repo.getUserByWaId(p.phone);
      // An account may belong to only one bot user.
      const taken = repo
        .listUsers()
        .find(
          (u) =>
            u.id !== existing?.id &&
            ((links.jellyfin_username && u.jellyfin_username?.toLowerCase() === links.jellyfin_username.toLowerCase()) ||
              (links.plex_username && u.plex_username?.toLowerCase() === links.plex_username.toLowerCase()) ||
              (links.silo_username && u.silo_username?.toLowerCase() === links.silo_username.toLowerCase()) ||
              (links.seerr_user_id != null && u.seerr_user_id === links.seerr_user_id)),
        );
      if (taken) {
        results.push({ phone: row.phone, ok: false, error: `Konto ist schon mit ${userLabel(taken)} verknüpft` });
        continue;
      }

      let userId: number;
      let activated = false;
      if (existing) {
        const patch: UserPatch = { ...links };
        if (!existing.display_name && row.display_name) patch.display_name = row.display_name;
        if (!existing.email && row.email && isEmail(row.email)) patch.email = row.email;
        if (existing.status === 'pending' && b.status === 'active') {
          patch.status = 'active';
          activated = true;
        }
        repo.updateUser(existing.id, patch);
        userId = existing.id;
      } else {
        userId = repo.createUser(p.phone, { ...links, display_name: row.display_name || null, email: row.email && isEmail(row.email) ? row.email : null, status: b.status }).id;
        activated = b.status === 'active';
      }
      repo.logAction(userId, null, 'web_user_imported', { phone: p.phone, accounts: Object.keys(links), updated: !!existing });
      if (b.welcome && activated) {
        const u = repo.getUser(userId)!;
        ctx.dispatchEvent(userId, existing ? welcomeEvent(u.display_name) : importWelcomeEvent(ctx.config.ADMIN_NAME, u.display_name));
      }
      results.push({ phone: row.phone, ok: true, action: existing ? 'updated' : 'created', userId });
    }
    return c.json({ results });
  });

  // ---------------------------------------------------------------- tickets

  api.get('/tickets', (c) => {
    const status = c.req.query('status');
    const statuses = status === 'active' ? ACTIVE_TICKETS : status ? (status.split(',').filter((s) => (TICKET_STATUSES as readonly string[]).includes(s)) as TicketStatus[]) : undefined;
    return c.json(repo.listTicketsWithUser({ statuses, userId: Number(c.req.query('userId')) || undefined, limit: 300 }));
  });

  api.get('/tickets/:id', (c) => {
    const t = repo.getTicket(idParam(c));
    if (!t) throw new HttpError(404, 'Ticket nicht gefunden');
    const u = repo.getUser(t.user_id);
    return c.json({
      ticket: { ...t, actions: JSON.parse(t.actions), media_ref: t.media_ref ? JSON.parse(t.media_ref) : null },
      user: u ? { id: u.id, label: userLabel(u), name: u.display_name ?? u.push_name ?? u.wa_id } : null,
      watches: repo.watchesForTicket(t.id),
      log: repo.listActions({ ticketId: t.id, limit: 50 }),
      hermes: {
        enabled: hermesEnabled(ctx.config),
        handoffs: repo.handoffsForTicket(t.id).map(({ token_hash: _, ...h }) => h),
      },
    });
  });

  api.post('/tickets/:id/hermes', async (c) => {
    const t = repo.getTicket(idParam(c));
    if (!t) throw new HttpError(404, 'Ticket nicht gefunden');
    if (t.status === 'resolved' || t.status === 'closed') throw new HttpError(400, 'Ticket ist schon erledigt.');
    const { note } = await body(c, z.object({ note: z.string().trim().max(1000).optional() }));
    const r = await handToHermes(ctx, { ticket: t, note: note || undefined });
    if (!r.ok) throw new HttpError(502, r.error);
    if (t.status !== 'escalated') repo.updateTicket(t.id, { status: 'escalated' });
    return c.json({ ok: true });
  });

  api.patch('/tickets/:id', async (c) => {
    const id = idParam(c);
    const t = repo.getTicket(id);
    if (!t) throw new HttpError(404, 'Ticket nicht gefunden');
    const b = await body(
      c,
      z.object({
        status: z.enum(TICKET_STATUSES).optional(),
        severity: z.enum(['low', 'normal', 'high', 'critical']).optional(),
        diagnosis: z.string().optional(),
        resolution: z.string().optional(),
        notifyUser: z.boolean().default(false),
        messageToUser: z.string().optional(),
      }),
    );
    const { notifyUser, messageToUser, ...patch } = b;
    repo.updateTicket(id, patch);
    repo.appendTicketAction(id, 'admin (Web)', Object.entries(patch).map(([k, v]) => `${k}: ${v}`).join(', ') || 'Notiz');
    if (patch.status === 'resolved' || patch.status === 'closed') repo.closeWatchesForTicket(id);
    if (notifyUser) {
      const done = patch.status === 'resolved' || patch.status === 'closed';
      ctx.notify.notify({
        userId: t.user_id,
        ...(done ? { key: ticketFinalKey(t.id), dedupe: 'once' as const } : {}),
        event: done
          ? `Dein Problem-Ticket #${t.id} ("${t.title}") wurde vom Admin gelöst.${patch.resolution ? ` Lösung: ${patch.resolution}.` : ''}${messageToUser ? ` Hinweis vom Admin: ${messageToUser}` : ''} Informiere den Nutzer kurz und frag, ob jetzt alles klappt.`
          : `Update zu Problem-Ticket #${t.id} ("${t.title}") vom Admin: ${messageToUser ?? patch.diagnosis ?? `Status jetzt ${patch.status ?? t.status}`}. Informiere den Nutzer kurz.`,
        template: done
          ? `✅ Dein Problem „${t.title}“ (#${t.id}) wurde gelöst.${patch.resolution ? `\n${patch.resolution}` : ''}${messageToUser ? `\n${messageToUser}` : ''}\nSag gern kurz Bescheid, ob jetzt alles klappt.`
          : `ℹ️ Update zu „${t.title}“ (#${t.id}): ${messageToUser ?? patch.diagnosis ?? `Status jetzt ${patch.status ?? t.status}`}`,
      });
    }
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- requests / activity / logs / usage

  api.post('/requests/sync', async (c) => {
    if (!ctx.services.seerr && !ctx.services.ombi) throw new HttpError(400, 'Weder Jellyseerr noch Ombi ist eingerichtet.');
    return c.json(await syncRequests(ctx, { full: true }));
  });

  api.get('/requests', (c) => c.json(repo.listBotRequests({ userId: Number(c.req.query('userId')) || undefined, limit: 300 })));

  api.get('/activity', (c) => c.json(repo.listActions({ userId: Number(c.req.query('userId')) || undefined, limit: Math.min(500, Number(c.req.query('limit')) || 200) })));

  api.get('/logs', (c) =>
    c.json(recentLogs({ afterId: Number(c.req.query('after')) || 0, minLevel: Number(c.req.query('level')) || 0, limit: Math.min(1000, Number(c.req.query('limit')) || 300) })),
  );

  api.get('/usage', (c) => {
    const users = repo.userOverview().filter((u) => u.tokens_30d > 0).sort((a, b) => b.tokens_30d - a.tokens_30d).slice(0, 10);
    return c.json({
      today: repo.usageTotals('start of day'),
      week: repo.usageTotals('-7 days'),
      month: repo.usageTotals('-30 days'),
      byDay: repo.usageByDay(30),
      byModel: repo.usageByModel('-30 days'),
      topUsers: users.map((u) => ({ id: u.id, name: u.display_name ?? u.push_name ?? u.wa_id, tokens: u.tokens_30d })),
    });
  });

  // ---------------------------------------------------------------- admin console & broadcast

  api.get('/console', (c) => {
    const admin = consoleAdmin();
    // Hide what was there before the last "clear history" (the messages stay in the user's history).
    const clearedAt = Number(repo.getKv(`console_cleared:${admin.id}`) ?? 0);
    const messages = repo.messagePage(admin.id, { limit: 80 }).filter((m) => m.id > clearedAt);
    return c.json({ admin: { id: admin.id, label: userLabel(admin) }, runtime: router.runtimeFor(admin.id), messages });
  });

  api.post('/console', async (c) => {
    const admin = consoleAdmin();
    const { text } = await body(c, z.object({ text: z.string().trim().min(1).max(4000) }));
    const reply = await router.ask(admin.id, text);
    return c.json({ reply });
  });

  api.delete('/console', (c) => {
    const admin = consoleAdmin();
    repo.clearHistory(admin.id);
    const last = repo.messagePage(admin.id, { limit: 1 })[0];
    repo.setKv(`console_cleared:${admin.id}`, String(last?.id ?? 0));
    bus.emitEvent({ type: 'message', userId: admin.id });
    return c.json({ ok: true });
  });

  api.post('/broadcast', async (c) => {
    const { text } = await body(c, z.object({ text: z.string().trim().min(1).max(4000) }));
    const users = repo.listUsers('active').filter((u) => u.role !== 'admin');
    repo.logAction(null, null, 'web_broadcast', { recipients: users.length, text: text.slice(0, 200) });
    void (async () => {
      let sent = 0;
      for (const u of users) {
        try {
          await ctx.messenger.sendText(u, text);
          repo.addMessage(u.id, 'assistant', text, 'admin');
          sent++;
        } catch (err) {
          ctx.logger.warn({ err, user: u.id }, 'Broadcast an Nutzer fehlgeschlagen');
        }
      }
      ctx.logger.info({ sent, total: users.length }, 'Broadcast abgeschlossen');
    })();
    return c.json({ ok: true, recipients: users.length });
  });

  api.post('/poll', async (c) => {
    await poller.runOnce();
    return c.json({ ok: true, lastRun: poller.lastRun });
  });

  // ---------------------------------------------------------------- WhatsApp

  api.get('/whatsapp', async (c) => {
    if (!whatsapp) return c.json({ state: 'disabled' });
    return c.json({
      state: whatsapp.state,
      me: whatsapp.me,
      connectedSince: whatsapp.connectedSince,
      qr: whatsapp.latestQr ? await QRCode.toDataURL(whatsapp.latestQr, { width: 320, margin: 1 }) : null,
    });
  });

  api.post('/whatsapp/logout', async (c) => {
    if (!whatsapp) throw new HttpError(400, 'WhatsApp ist deaktiviert');
    await whatsapp.logout();
    repo.logAction(null, null, 'web_whatsapp_logout', {});
    return c.json({ ok: true });
  });

  api.post('/whatsapp/restart', async (c) => {
    if (!whatsapp) throw new HttpError(400, 'WhatsApp ist deaktiviert');
    await whatsapp.restart();
    return c.json({ ok: true });
  });

  // ---------------------------------------------------------------- settings

  const settingsView = () => ({ groups: GROUPS, settings: settings.view(), passwordFromEnv: auth.passwordFromEnv });

  api.get('/settings', (c) => c.json(settingsView()));

  const patchSchema = z.object({ values: z.record(z.string(), z.string().nullable()) });

  const applyPatch = (values: Record<string, string | null>) => {
    const res = settings.update(values);
    if (!res.ok) throw new HttpError(400, res.error);
    app.applySettings(res.changed);
    serviceCache = undefined;
    if (res.changed.includes('ADMIN_NUMBERS')) app.ensureAdminUsers();
    if (res.changed.length) repo.logAction(null, null, 'web_settings', { changed: res.changed });
    return res.changed;
  };

  api.put('/settings', async (c) => {
    const { values } = await body(c, patchSchema);
    const changed = applyPatch(values);
    return c.json({ ...settingsView(), changed });
  });

  // ---------------------------------------------------------------- AI providers (one page each)

  const gpt = () => chatgptAuth(ctx.config.llm.chatgptAuthFile);
  const grok = () => grokAuth(ctx.config.llm.grokAuthFile);
  const opencodeGo = () => opencodeGoAuth(ctx.config.llm.opencodeGoAuthFile);
  const providers = new LlmProviders(repo, settings, (kind) =>
    kind === 'chatgpt' ? gpt().status().connected : kind === 'grok' ? grok().status().connected : opencodeGo().status().connected,
  );
  const providerDraft = z
    .object(Object.fromEntries(VALUE_KEYS.map((k) => [k, z.string().max(4000).nullable().optional()])) as Record<(typeof VALUE_KEYS)[number], z.ZodOptional<z.ZodNullable<z.ZodString>>>)
    .default({});
  const previewFor = (id: string, draft: ProviderPatch) => {
    const patch = providers.patchFor(id, draft);
    if (!patch) throw new HttpError(404, 'Anbieter nicht gefunden');
    const preview = settings.preview(patch);
    if (!preview.ok) throw new HttpError(400, preview.error);
    return { patch, config: preview.config };
  };

  api.get('/llm/providers', (c) => c.json(providers.list()));

  api.post('/llm/providers', async (c) => {
    const { name } = await body(c, z.object({ name: z.string().trim().min(1).max(60) }));
    return c.json(providers.create(name));
  });

  api.put('/llm/providers/:id', async (c) => {
    const id = c.req.param('id');
    const { name, values } = await body(c, z.object({ name: z.string().trim().max(60).optional(), values: providerDraft }));
    if (!providers.get(id)) throw new HttpError(404, 'Anbieter nicht gefunden');
    // The active provider changes the running bot, so it has to be valid before it is saved.
    if (providers.list().active === id) previewFor(id, values);
    const res = providers.update(id, values, name);
    if (res.livePatch) applyPatch(res.livePatch);
    return c.json(providers.list());
  });

  api.post('/llm/providers/:id/activate', (c) => {
    const id = c.req.param('id');
    const { patch } = previewFor(id, {});
    applyPatch(patch);
    providers.setActive(id);
    repo.logAction(null, null, 'web_llm_provider', { provider: providers.get(id)?.name });
    return c.json(providers.list());
  });

  api.delete('/llm/providers/:id', (c) => {
    const res = providers.remove(c.req.param('id'));
    if (res === 'not_found') throw new HttpError(404, 'Anbieter nicht gefunden');
    if (res === 'builtin') throw new HttpError(400, 'Eingebaute Anbieter können nicht gelöscht werden');
    if (res === 'active') throw new HttpError(409, 'Der aktive Anbieter kann nicht gelöscht werden – erst einen anderen verwenden');
    return c.json(providers.list());
  });

  api.post('/llm/providers/:id/test', async (c) => {
    const { values } = await body(c, z.object({ values: providerDraft }));
    try {
      return c.json({ ok: true, message: await testService('llm', previewFor(c.req.param('id'), values).config) });
    } catch (err) {
      return c.json({ ok: false, message: err instanceof HttpError ? err.message : errText(err) });
    }
  });

  api.post('/llm/providers/:id/models', async (c) => {
    const { values } = await body(c, z.object({ values: providerDraft }));
    try {
      return c.json({ models: await listModels(previewFor(c.req.param('id'), values).config) });
    } catch (err) {
      return c.json({ models: [], error: `Modell-Liste nicht abrufbar: ${err instanceof HttpError ? err.message : errText(err)}` });
    }
  });

  api.post('/settings/test', async (c) => {
    const { target, values } = await body(c, z.object({ target: z.enum(['llm', 'jellyfin', 'plex', 'silo', 'seerr', 'ombi', 'sonarr', 'radarr']), values: patchSchema.shape.values.default({}) }));
    const preview = settings.preview(values);
    if (!preview.ok) return c.json({ ok: false, message: preview.error });
    try {
      return c.json({ ok: true, message: await testService(target, preview.config) });
    } catch (err) {
      return c.json({ ok: false, message: errText(err) });
    }
  });

  api.post('/settings/models', async (c) => {
    const { values } = await body(c, patchSchema);
    const preview = settings.preview(values);
    if (!preview.ok) return c.json({ models: [], error: preview.error });
    try {
      return c.json({ models: await listModels(preview.config) });
    } catch (err) {
      return c.json({ models: [], error: `Modell-Liste nicht abrufbar: ${errText(err)}` });
    }
  });

  // ---------------------------------------------------------------- ChatGPT plan (Sign in with ChatGPT)

  const asBadRequest = (err: unknown): never => {
    throw err instanceof LLMError ? new HttpError(400, err.message) : err;
  };

  api.get('/chatgpt', (c) => c.json(gpt().status()));

  api.post('/chatgpt/login', async (c) => {
    const { consent } = await body(c, z.object({ consent: z.boolean().default(false) }));
    return c.json({ url: gpt().startLogin({ consent }), redirectUri: REDIRECT_URI });
  });

  api.post('/chatgpt/callback', async (c) => {
    const { url } = await body(c, z.object({ url: z.string().trim().min(1).max(8000) }));
    const res = await gpt().completeLogin(url).catch(asBadRequest);
    ctx.logger.info({ email: res.status.email, planUsage: res.status.planUsage }, 'ChatGPT verbunden');
    return c.json(res);
  });

  api.post('/chatgpt/logout', async (c) => {
    const { revoked } = await gpt().logout();
    ctx.logger.info({ revoked }, 'ChatGPT getrennt');
    return c.json({ revoked, status: gpt().status() });
  });

  // ---------------------------------------------------------------- Grok plan (xAI device-code sign-in)

  api.get('/grok', (c) => c.json(grok().status()));

  api.post('/grok/login', async (c) => c.json(await grok().startLogin().catch(asBadRequest)));

  api.post('/grok/cancel', (c) => {
    grok().cancelLogin();
    return c.json(grok().status());
  });

  api.post('/grok/logout', async (c) => {
    const { revoked } = await grok().logout();
    ctx.logger.info({ revoked }, 'Grok getrennt');
    return c.json({ revoked, status: grok().status() });
  });

  // ---------------------------------------------------------------- OpenCode Go plan (Console device-code sign-in)

  api.get('/opencode-go', (c) => c.json(opencodeGo().status()));

  api.post('/opencode-go/login', async (c) => c.json(await opencodeGo().startLogin().catch(asBadRequest)));

  api.post('/opencode-go/cancel', (c) => {
    opencodeGo().cancelLogin();
    return c.json(opencodeGo().status());
  });

  api.post('/opencode-go/logout', async (c) => {
    const { revoked } = await opencodeGo().logout();
    ctx.logger.info({ revoked }, 'OpenCode Go getrennt');
    return c.json({ revoked, status: opencodeGo().status() });
  });

  api.get('/opencode-go/usage', async (c) => {
    try {
      return c.json({ usage: await opencodeGo().usage() });
    } catch (err) {
      throw new HttpError(502, errText(err));
    }
  });

  return api;
}
