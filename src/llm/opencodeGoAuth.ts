import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { LLMError } from './types.js';

/**
 * OpenCode Go (the paid subscription inside OpenCode) via Console's OAuth device-code
 * sign-in (RFC 8628), the same flow OpenCode, OpenClaw and Pi use:
 * the admin opens the verification page, confirms the code shown in the web UI, and we
 * poll the token endpoint in the background.
 *
 * Go inference is OpenAI-compatible at https://opencode.ai/inference/go; the access
 * token is sent as a Bearer token. Usage counts against the Go plan's monthly allowance.
 *
 * Credentials live in one file in DATA_DIR (0600, written atomically), never in the browser.
 */

const CONSOLE = 'https://opencode.ai/console';
const DEVICE_CODE_URL = `${CONSOLE}/auth/device/code`;
const TOKEN_URL = `${CONSOLE}/auth/device/token`;
const USER_URL = `${CONSOLE}/api/user`;
const ORGS_URL = `${CONSOLE}/api/orgs`;
export const OPENCODE_GO_API = 'https://opencode.ai/inference/go/openai/v1';
export const OPENCODE_GO_MODELS = 'https://opencode.ai/inference/go/v1/models';
export const OPENCODE_GO_USAGE = 'https://opencode.ai/inference/go/v1/usage';
const CLIENT_ID = 'opencode-cli';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
/** Refresh a little before the access token runs out. */
const REFRESH_MARGIN_MS = 5 * 60_000;
const TERMINAL_REFRESH_ERRORS = new Set(['invalid_grant', 'invalid_request', 'access_denied', 'unauthorized_client']);

interface Account {
  email?: string;
  account_id?: string;
  org_id?: string;
  org_name?: string;
  access_token?: string;
  refresh_token?: string;
  /** Unix ms. */
  expires_at?: number;
  saved_at: string;
}

interface StoredFile {
  account?: Account;
}

interface Pending {
  deviceCode: string;
  userCode: string;
  url: string;
  intervalMs: number;
  expiresAt: number;
  /** Bumped per sign-in, so an older poll loop stops when a new one starts. */
  generation: number;
}

export interface OpenCodeGoStatus {
  connected: boolean;
  email?: string;
  orgName?: string;
  expiresAt?: string;
  /** A sign-in waiting for confirmation in the browser. */
  pending?: { userCode: string; url: string; expiresAt: string };
  /** Why the last sign-in didn't finish (declined, expired, network). Cleared by the next one. */
  error?: string;
  authFile: string;
}

export interface OpenCodeGoMeter {
  status?: string;
  percent?: number;
  resetsAt?: string;
}

export interface OpenCodeGoUsage {
  rolling?: OpenCodeGoMeter;
  weekly?: OpenCodeGoMeter;
  monthly?: OpenCodeGoMeter;
}

type Fetch = typeof fetch;

export class OpenCodeGoAuth {
  private pending?: Pending;
  private generation = 0;
  private lastError?: string;
  private refreshing?: Promise<Account>;

  constructor(
    readonly file: string,
    private readonly fetchImpl: Fetch = fetch,
    /** Tests shorten the poll interval. */
    private readonly minIntervalMs = 1000,
  ) {}

  /** Workspace id for the Go request headers (optional, but helps routing on multi-workspace accounts). */
  orgId(): string | undefined {
    return this.read().account?.org_id;
  }

  status(): OpenCodeGoStatus {
    const a = this.read().account;
    const p = this.pending && this.pending.expiresAt > Date.now() ? this.pending : undefined;
    return {
      connected: !!a?.refresh_token,
      email: a?.email,
      orgName: a?.org_name,
      expiresAt: a?.expires_at ? new Date(a.expires_at).toISOString() : undefined,
      pending: p ? { userCode: p.userCode, url: p.url, expiresAt: new Date(p.expiresAt).toISOString() } : undefined,
      error: this.lastError,
      authFile: this.file,
    };
  }

  /** Requests a device code and starts polling in the background. The UI shows the code and polls status(). */
  async startLogin(): Promise<OpenCodeGoStatus> {
    const res = await this.postJson(DEVICE_CODE_URL, { client_id: CLIENT_ID, supports_org_scope: true }).catch((err: Error) => {
      throw new LLMError(`OpenCode-Anmeldedienst nicht erreichbar: ${err.message}`);
    });
    const data = (await res.json().catch(() => ({}))) as {
      device_code?: string;
      user_code?: string;
      verification_uri?: string;
      verification_uri_complete?: string;
      interval?: number;
      expires_in?: number;
      error?: string;
      error_description?: string;
    };
    if (!res.ok || !data.device_code || !data.user_code || !(data.verification_uri_complete || data.verification_uri)) {
      throw new LLMError(
        `OpenCode-Anmeldung konnte nicht gestartet werden: ${data.error_description ?? data.error ?? `HTTP ${res.status}`}`,
        res.status,
      );
    }
    const raw = data.verification_uri_complete ?? data.verification_uri!;
    let url: URL;
    try {
      url = new URL(raw, `${CONSOLE}/`);
    } catch {
      throw new LLMError('OpenCode hat eine ungültige Bestätigungsadresse geliefert – Anmeldung abgebrochen.');
    }
    if (url.protocol !== 'https:' || !(url.hostname === 'opencode.ai' || url.hostname.endsWith('.opencode.ai'))) {
      throw new LLMError('OpenCode hat eine unerwartete Bestätigungsadresse geliefert – Anmeldung abgebrochen.');
    }
    this.pending = {
      deviceCode: data.device_code,
      userCode: data.user_code,
      url: url.href,
      intervalMs: Math.max(this.minIntervalMs, (data.interval ?? 5) * 1000),
      expiresAt: Date.now() + (data.expires_in && data.expires_in > 0 ? data.expires_in : 600) * 1000,
      generation: ++this.generation,
    };
    this.lastError = undefined;
    void this.poll(this.pending);
    return this.status();
  }

  cancelLogin() {
    this.pending = undefined;
    this.generation++;
  }

  /** Polls the token endpoint until the code is confirmed, declined or expired. */
  private async poll(p: Pending) {
    let interval = p.intervalMs;
    const current = () => this.pending?.generation === p.generation;
    const fail = (msg: string) => {
      if (!current()) return;
      this.pending = undefined;
      this.lastError = msg;
    };
    while (current()) {
      await sleep(interval);
      if (!current()) return;
      if (Date.now() > p.expiresAt) return fail('Der Code ist abgelaufen. Bitte noch einmal auf „Mit OpenCode anmelden“ klicken.');
      let res: Response;
      try {
        res = await this.postJson(TOKEN_URL, { grant_type: DEVICE_GRANT, device_code: p.deviceCode, client_id: CLIENT_ID });
      } catch {
        // Network hiccup: keep trying until the code expires.
        interval = Math.min(interval * 2, 30_000);
        continue;
      }
      const tokens = (await res.json().catch(() => ({}))) as TokenResponse;
      if (res.ok && tokens.access_token) {
        if (!current()) return;
        if (!tokens.refresh_token) return fail('OpenCode hat keinen Refresh-Token geliefert – die Anmeldung würde nach einer Stunde verfallen. Bitte erneut versuchen.');
        const account: Account = {
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token,
          expires_at: Date.now() + (tokens.expires_in ?? 3600) * 1000,
          org_id: tokens.org_id ?? undefined,
          saved_at: new Date().toISOString(),
        };
        // Account/workspace labels are nice to show, but not required for inference.
        const [user, orgs] = await Promise.all([
          this.getJson<{ id?: string; email?: string }>(USER_URL, tokens.access_token).catch(() => undefined),
          this.getJson<{ id?: string; name?: string }[]>(ORGS_URL, tokens.access_token).catch(() => undefined),
        ]);
        if (user) {
          if (typeof user.email === 'string') account.email = user.email;
          if (typeof user.id === 'string') account.account_id = user.id;
        }
        const list = Array.isArray(orgs)
          ? orgs.filter((o): o is { id: string; name: string } => !!o && typeof o === 'object' && typeof (o as { id?: unknown }).id === 'string' && typeof (o as { name?: unknown }).name === 'string')
          : [];
        const selected = account.org_id ? list.find((o) => o.id === account.org_id) : list.length === 1 ? list[0] : undefined;
        if (selected) {
          account.org_id = selected.id;
          account.org_name = selected.name;
        }
        // A cancel or a newer sign-in may have happened while the account was being fetched.
        if (!current()) return;
        this.write({ account });
        this.pending = undefined;
        return;
      }
      switch (tokens.error) {
        case 'authorization_pending':
          continue;
        case 'slow_down':
          // RFC 8628: 5 s more on every slow_down (scaled down in tests).
          interval += 5 * this.minIntervalMs;
          continue;
        case 'access_denied':
          return fail('Die Anmeldung wurde bei OpenCode abgelehnt.');
        case 'expired_token':
          return fail('Der Code ist abgelaufen. Bitte noch einmal auf „Mit OpenCode anmelden“ klicken.');
        default:
          if (res.status >= 500 || res.status === 429) {
            interval = Math.min(interval * 2, 30_000);
            continue;
          }
          return fail(`OpenCode-Anmeldung fehlgeschlagen: ${tokens.error_description ?? tokens.error ?? `HTTP ${res.status}`}`);
      }
    }
  }

  /** Signs out locally. OpenCode Console has no token-revoke endpoint in the device flow. */
  async logout(): Promise<{ revoked: boolean }> {
    this.cancelLogin();
    this.lastError = undefined;
    this.write({});
    return { revoked: false };
  }

  /** A valid access token, refreshed when needed. `force`: the API just refused it (401). */
  async accessToken(force = false): Promise<string> {
    let a = this.read().account;
    if (!a?.refresh_token) throw new LLMError('OpenCode Go ist nicht verbunden. In der Web-Oberfläche unter Einstellungen → KI-Anbieter → OpenCode Go auf „Mit OpenCode anmelden“ klicken.');
    if (force || !a.access_token || !a.expires_at || a.expires_at - Date.now() < REFRESH_MARGIN_MS) a = await this.refresh(force ? a.access_token : undefined);
    return a.access_token!;
  }

  /** Current Go allowance (5-hour, weekly and monthly meters). */
  async usage(): Promise<OpenCodeGoUsage> {
    const get = async (force: boolean) => {
      const token = await this.accessToken(force);
      const org = this.orgId();
      return this.fetchImpl(OPENCODE_GO_USAGE, {
        headers: { accept: 'application/json', authorization: `Bearer ${token}`, 'user-agent': 'media-agentcy', ...(org ? { 'x-opencode-org-id': org } : {}) },
        signal: AbortSignal.timeout(20_000),
      });
    };
    let res = await get(false);
    if (res.status === 401) res = await get(true);
    const text = await res.text().catch(() => '');
    if (!res.ok) throw new LLMError(`OpenCode Go: Kontingent nicht abrufbar (HTTP ${res.status}) ${text.slice(0, 200)}`, res.status);
    const data = JSON.parse(text) as { usage?: OpenCodeGoUsage };
    return data.usage ?? {};
  }

  /** One refresh at a time: OpenCode rotates the refresh token, so parallel refreshes would invalidate the session. */
  private refresh(rejected?: string): Promise<Account> {
    this.refreshing ??= this.doRefresh(rejected).finally(() => (this.refreshing = undefined));
    return this.refreshing;
  }

  private async doRefresh(rejected?: string): Promise<Account> {
    const a = this.read().account;
    if (!a?.refresh_token) throw new LLMError('OpenCode Go ist nicht verbunden.');
    // Another caller may have refreshed while we waited (then the token differs from the rejected one).
    if (a.access_token && a.access_token !== rejected && a.expires_at && a.expires_at - Date.now() >= REFRESH_MARGIN_MS) return a;
    let res: Response;
    try {
      res = await this.postJson(TOKEN_URL, { grant_type: 'refresh_token', refresh_token: a.refresh_token, client_id: CLIENT_ID });
    } catch (err) {
      throw new LLMError(`OpenCode-Token konnte nicht erneuert werden (Netzwerk): ${(err as Error).message}`);
    }
    const tokens = (await res.json().catch(() => ({}))) as TokenResponse;
    if (!res.ok || !tokens.access_token) {
      const code = tokens.error ?? '';
      if (TERMINAL_REFRESH_ERRORS.has(code)) {
        this.write({ account: { ...a, access_token: undefined, refresh_token: undefined, expires_at: undefined } });
        throw new LLMError('Die OpenCode-Go-Anmeldung ist abgelaufen oder wurde widerrufen. Bitte in der Web-Oberfläche neu verbinden.', 401);
      }
      throw new LLMError(`OpenCode-Token konnte nicht erneuert werden: ${code || `HTTP ${res.status}`}`, res.status);
    }
    const next: Account = {
      ...a,
      access_token: tokens.access_token,
      // Keep the old refresh token if the server didn't rotate it.
      refresh_token: tokens.refresh_token ?? a.refresh_token,
      expires_at: Date.now() + (tokens.expires_in ?? 3600) * 1000,
      saved_at: new Date().toISOString(),
    };
    if (tokens.org_id) next.org_id = tokens.org_id;
    this.write({ account: next });
    return next;
  }

  private postJson(url: string, body: Record<string, unknown>) {
    return this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': 'media-agentcy' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  }

  private async getJson<T>(url: string, token: string): Promise<T> {
    const res = await this.fetchImpl(url, {
      headers: { accept: 'application/json', authorization: `Bearer ${token}`, 'user-agent': 'media-agentcy' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return (await res.json()) as T;
  }

  private read(): StoredFile {
    if (!existsSync(this.file)) return {};
    try {
      return JSON.parse(readFileSync(this.file, 'utf8')) as StoredFile;
    } catch {
      return {};
    }
  }

  private write(data: StoredFile) {
    mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    renameSync(tmp, this.file);
  }
}

interface TokenResponse {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  org_id?: string | null;
  error?: string;
  error_description?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One instance per credential file, so a pending sign-in and a running refresh survive provider re-creation. */
const instances = new Map<string, OpenCodeGoAuth>();
export function opencodeGoAuth(file: string, fetchImpl?: Fetch, minIntervalMs?: number) {
  const key = path.resolve(file);
  let a = instances.get(key);
  if (!a || fetchImpl) {
    a = new OpenCodeGoAuth(key, fetchImpl, minIntervalMs);
    instances.set(key, a);
  }
  return a;
}
