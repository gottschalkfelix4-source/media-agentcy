import { existsSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

if (existsSync('.env')) process.loadEnvFile('.env');

const bool = (def: boolean) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const int = (def: number) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : Number.parseInt(v, 10)));

const optStr = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' ? v.trim() : undefined));

const url = optStr.transform((v) => v?.replace(/\/+$/, ''));

const schema = z.object({
  DATA_DIR: z.string().default('./data'),
  LOG_LEVEL: z.string().default('info'),

  BOT_NAME: z.string().default('MediaBot'),
  ADMIN_NAME: z.string().default('Admin'),
  SERVER_NAME: z.string().default('unser Mediaserver'),
  ADMIN_NUMBERS: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(/[,; ]+/)
        .map((n) => n.replace(/\D/g, ''))
        .filter(Boolean),
    ),
  UNKNOWN_USER_POLICY: z.enum(['approval', 'open', 'ignore']).default('approval'),
  ONBOARD_JELLYFIN: bool(false),
  ONBOARD_SILO: bool(false),
  ONBOARD_GUIDE: optStr,

  LLM_PROVIDER: z.enum(['openrouter', 'openai', 'anthropic', 'chatgpt', 'grok', 'opencode-go', 'custom']).default('openrouter'),
  LLM_BASE_URL: url,
  LLM_API_KEY: optStr,
  LLM_MODEL: optStr,
  LLM_MODEL_ADMIN: optStr,
  LLM_TEMPERATURE: z
    .string()
    .optional()
    .transform((v) => (v ? Number.parseFloat(v) : undefined)),
  LLM_VISION: bool(true),
  VOICE_ENABLED: bool(false),
  STT_BASE_URL: url,
  STT_API_KEY: optStr,
  STT_MODEL: z.string().default('whisper-1'),
  VOICE_MAX_SECONDS: int(120),
  CHATGPT_AUTH_FILE: optStr,
  GROK_AUTH_FILE: optStr,
  OPENCODE_GO_AUTH_FILE: optStr,

  JELLYFIN_URL: url,
  JELLYFIN_API_KEY: optStr,
  JELLYFIN_PUBLIC_URL: url,
  PLEX_URL: url,
  PLEX_TOKEN: optStr,
  SILO_URL: url,
  SILO_API_KEY: optStr,
  SILO_PUBLIC_URL: url,
  SILO_ITEM_URL: optStr,
  SEERR_URL: url,
  SEERR_API_KEY: optStr,
  SEERR_PUBLIC_URL: url,
  OMBI_URL: url,
  OMBI_API_KEY: optStr,
  SONARR_URL: url,
  SONARR_API_KEY: optStr,
  BAZARR_URL: url,
  BAZARR_API_KEY: optStr,
  RADARR_URL: url,
  RADARR_API_KEY: optStr,

  REQUESTS_PER_DAY: int(10),
  REQUEST_CONFIRM: bool(true),
  MESSAGES_PER_DAY: int(60),
  TOKENS_PER_DAY: int(500000),
  MAX_MESSAGE_CHARS: int(1500),
  OFF_TOPIC_LIMIT: int(3),
  AUTOFIX_REPLACE_FILE: bool(true),
  AUTOFIX_MAX_REPLACEMENTS_PER_DAY: int(3),
  ADMIN_NOTIFY_AUTOFIX: bool(true),
  STUCK_REQUEST_DAYS: int(3),
  ACCOUNT_SYNC: bool(false),
  MORNING_HOUR: int(8),
  SUPPORT_FOLLOWUP: bool(true),
  PLAYBACK_REVIEW: bool(true),
  MEDIA_CHECK_ROOT: optStr,
  CLEANUP_GRACE: bool(false),
  CLEANUP_PROTECTED: z.string().default(''),
  CLEANUP_REQUIRE_BIN: bool(false),
  CLEANUP_OFFERS: bool(true),
  CLEANUP_AFTER_DAYS: int(7),
  OUTAGE_DETECTION: bool(true),

  NOTIFY_POLL_MINUTES: int(5),
  NOTIFY_STYLE: z.enum(['ai', 'template']).default('ai'),
  /** Notices for the same user are collected this long, so several events become one message. */
  NOTIFY_COALESCE_MS: int(1500),
  DIGEST_ENABLED: bool(false),
  DIGEST_DAY: z.enum(['mo', 'di', 'mi', 'do', 'fr', 'sa', 'so']).default('fr'),
  DIGEST_HOUR: int(18),

  HTTP_PORT: int(8080),
  HTTP_TOKEN: optStr,
  WEB_PASSWORD: optStr,
  TRUST_PROXY: bool(false),

  PROMPT_EXTRA: optStr,
  ADMIN_PROMPT_EXTRA: optStr,
  AUTONOMY: z.enum(['autonomous', 'cautious']).default('autonomous'),

  DEBOUNCE_MS: int(2500),
  HISTORY_LIMIT: int(20),
  SUMMARIZE_AFTER: int(40),
  MAX_TOOL_ROUNDS: int(12),
  MAX_TOOL_ROUNDS_ADMIN: int(25),
});

export const configSchema = schema;
export type EnvKey = keyof z.input<typeof schema>;
type Env = z.output<typeof schema>;

const defaultBaseUrl: Record<Env['LLM_PROVIDER'], string | undefined> = {
  openrouter: 'https://openrouter.ai/api/v1',
  openai: 'https://api.openai.com/v1',
  anthropic: undefined, // the SDK's default (https://api.anthropic.com)
  chatgpt: 'https://api.openai.com/v1',
  grok: 'https://api.x.ai/v1',
  'opencode-go': 'https://opencode.ai/inference/go/openai/v1',
  custom: undefined,
};

/** Used when LLM_MODEL is empty. */
export const DEFAULT_MODEL: Record<Env['LLM_PROVIDER'], string> = {
  openrouter: 'openai/gpt-4.1-mini',
  openai: 'gpt-4.1-mini',
  anthropic: 'claude-opus-5-5',
  chatgpt: '', // first model of the signed-in account
  grok: 'grok-4.7',
  'opencode-go': 'deepseek-v4.1-flash',
  custom: 'openai/gpt-4.1-mini',
};

function derive(env: Env) {
  const dataDir = path.resolve(env.DATA_DIR);
  const model = env.LLM_MODEL ?? DEFAULT_MODEL[env.LLM_PROVIDER];
  return {
    ...env,
    dataDir,
    dbFile: path.join(dataDir, 'media-agentcy.db'),
    waAuthDir: path.join(dataDir, 'whatsapp-auth'),
    llm: {
      provider: env.LLM_PROVIDER,
      baseUrl: env.LLM_BASE_URL ?? defaultBaseUrl[env.LLM_PROVIDER],
      apiKey: env.LLM_API_KEY,
      model,
      adminModel: env.LLM_MODEL_ADMIN ?? model,
      temperature: env.LLM_TEMPERATURE,
      vision: env.LLM_VISION,
      chatgptAuthFile: env.CHATGPT_AUTH_FILE ?? path.join(dataDir, 'chatgpt-auth.json'),
      grokAuthFile: env.GROK_AUTH_FILE ?? path.join(dataDir, 'grok-auth.json'),
      opencodeGoAuthFile: env.OPENCODE_GO_AUTH_FILE ?? path.join(dataDir, 'opencode-go-auth.json'),
    },
  };
}

export type Config = ReturnType<typeof derive>;

/** Builds a config from raw string values (env vars, optionally overlaid with settings from the web UI). */
export function buildConfig(source: Record<string, string | undefined>): { ok: true; config: Config } | { ok: false; error: string } {
  // Empty values count as unset (Unraid and docker-compose pass blank template fields as "").
  const parsed = schema.safeParse(Object.fromEntries(Object.entries(source).filter(([, v]) => v !== undefined && v.trim() !== '')));
  if (!parsed.success) return { ok: false, error: z.prettifyError(parsed.error) };
  const c = derive(parsed.data);
  if (c.llm.provider === 'custom' && !c.llm.baseUrl) {
    return { ok: false, error: 'LLM_PROVIDER=custom braucht LLM_BASE_URL (OpenAI-kompatibler Endpoint, z.B. http://ollama:11434/v1)' };
  }
  for (const k of ['DEBOUNCE_MS', 'HISTORY_LIMIT', 'SUMMARIZE_AFTER', 'MAX_TOOL_ROUNDS', 'MAX_TOOL_ROUNDS_ADMIN', 'REQUESTS_PER_DAY', 'MESSAGES_PER_DAY', 'TOKENS_PER_DAY', 'MAX_MESSAGE_CHARS', 'OFF_TOPIC_LIMIT', 'NOTIFY_POLL_MINUTES', 'NOTIFY_COALESCE_MS', 'AUTOFIX_MAX_REPLACEMENTS_PER_DAY', 'STUCK_REQUEST_DAYS', 'CLEANUP_AFTER_DAYS', 'DIGEST_HOUR', 'VOICE_MAX_SECONDS'] as const) {
    if (!Number.isFinite(c[k]) || c[k] < 0) return { ok: false, error: `${k} muss eine Zahl ≥ 0 sein` };
  }
  if (c.DIGEST_HOUR > 23) return { ok: false, error: 'DIGEST_HOUR muss zwischen 0 und 23 liegen' };
  if (!Number.isInteger(c.MORNING_HOUR) || c.MORNING_HOUR < -1 || c.MORNING_HOUR > 23)
    return { ok:false, error:'MORNING_HOUR muss zwischen -1 und 23 liegen' };
  if (c.SILO_ITEM_URL) {
    const item = URL.parse(c.SILO_ITEM_URL);
    if (!item || !c.SILO_ITEM_URL.includes('{id}') || !c.SILO_PUBLIC_URL || item.origin !== URL.parse(c.SILO_PUBLIC_URL)?.origin ||
        !/^https?:$/.test(item.protocol) || item.username || item.password || /token|api[_-]?key|password/i.test(item.href))
      return {ok:false,error:'SILO_ITEM_URL braucht {id} und die öffentliche Silo-Adresse ohne Zugangsdaten.'};
  }
  if (c.LLM_TEMPERATURE !== undefined && !(Number.isFinite(c.LLM_TEMPERATURE) && c.LLM_TEMPERATURE >= 0 && c.LLM_TEMPERATURE <= 2)) {
    return { ok: false, error: 'LLM_TEMPERATURE muss eine Zahl zwischen 0 und 2 sein' };
  }
  return { ok: true, config: c };
}

const initial = buildConfig(process.env);
if (!initial.ok) {
  console.error('Ungültige Konfiguration:\n' + initial.error);
  process.exit(1);
}

/**
 * The live config. It is mutated in place when settings change in the web UI,
 * so always read values at use time (config.X) instead of copying them.
 */
export const config: Config = initial.config;

export function replaceConfig(next: Config) {
  // Unset optional values are missing from `next` entirely, so drop them explicitly –
  // otherwise a removed setting (e.g. PLEX_URL) would keep its old value until a restart.
  for (const k of Object.keys(config)) if (!(k in next)) delete (config as Record<string, unknown>)[k];
  Object.assign(config, next);
}
