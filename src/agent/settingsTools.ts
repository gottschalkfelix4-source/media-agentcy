import { z } from 'zod';
import type { Services } from '../integrations/index.js';
import { createProvider } from '../llm/index.js';
import { LLM_KEYS } from '../settings/registry.js';
import { defineTool, ToolError, type ToolContext } from './tool.js';

function control(ctx: ToolContext) {
  if (!ctx.isAdmin) throw new ToolError('Nur für Admins.');
  if (!ctx.settings) throw new ToolError('Einstellungen sind hier nicht verfügbar.');
  return ctx.settings;
}

const clip = (v: string | null, n = 160) => (v && v.length > n ? `${v.slice(0, n)}…` : v);

export const listSettings = defineTool({
  name: 'list_settings',
  description: `Zeigt die Einstellungen des Bots (dieselben wie auf der Einstellungsseite der Weboberfläche).
Ohne Gruppe: Übersicht aller Gruppen mit Schlüssel und aktuellem Wert. Mit group oder search: Details inkl. Hilfetext, Optionen und Standardwert.
Secrets (API-Keys, Tokens) werden nie im Klartext gezeigt, nur ob sie gesetzt sind.`,
  schema: z.object({
    group: z.string().optional().describe('Gruppen-ID, z. B. general, access, llm, prompt, autofix, notify, tuning'),
    search: z.string().optional().describe('Suchbegriff in Schlüssel, Bezeichnung oder Hilfetext'),
  }),
  async run({ group, search }, ctx) {
    const s = control(ctx);
    const all = s.view();
    const q = search?.toLowerCase();
    const detailed = !!(group || q);
    const items = all.filter(
      (v) => (!group || v.group === group) && (!q || `${v.key} ${v.label} ${v.help ?? ''}`.toLowerCase().includes(q)),
    );
    if (detailed && !items.length) throw new ToolError(`Nichts gefunden. Gruppen: ${s.groups.map((g) => g.id).join(', ')}`);
    const row = (v: (typeof all)[number]) => {
      const value = v.type === 'secret' ? (v.isSet ? `(gesetzt${v.hint ? ` ${v.hint}` : ''})` : '(leer)') : (v.value ?? `(Standard: ${v.default ?? 'leer'})`);
      if (!detailed) return `${v.key}=${clip(value, 80)}${v.readOnly ? ' [nur per Umgebungsvariable]' : ''}`;
      return {
        key: v.key,
        label: v.label,
        type: v.type,
        value: clip(value, 600),
        default: v.default,
        source: v.source,
        options: v.options?.map((o) => `${o.value} = ${o.label}`),
        help: v.help,
        readOnly: v.readOnly || undefined,
        restart: v.restart || undefined,
      };
    };
    if (detailed) return { settings: items.map(row) };
    return Object.fromEntries(s.groups.map((g) => [`${g.id} (${g.label})`, items.filter((v) => v.group === g.id).map(row)]));
  },
});

export const updateSettings = defineTool({
  name: 'update_settings',
  description: `Ändert Einstellungen des Bots dauerhaft (wie die Einstellungsseite). Wirkt sofort, ohne Neustart.
- values: Schlüssel → neuer Wert als Text. Bool: "true"/"false". Listen: kommagetrennt. null = eigenen Wert entfernen (zurück auf Standard/Umgebungsvariable).
- Den Schlüssel vorher mit list_settings nachsehen, nicht raten.
- Beim Wechsel von KI-Anbieter/Modell wird die neue Verbindung erst getestet; schlägt der Test fehl, wird nichts gespeichert (außer skipTest).`,
  schema: z.object({
    values: z.record(z.string(), z.string().nullable()),
    skipTest: z.boolean().optional().describe('KI-Verbindungstest überspringen (nur wenn der Admin das ausdrücklich will)'),
  }),
  async run({ values, skipTest }, ctx) {
    const s = control(ctx);
    if (!Object.keys(values).length) throw new ToolError('Keine Werte angegeben.');
    const preview = s.preview(values);
    if (!preview.ok) throw new ToolError(preview.error);
    if (!skipTest && Object.keys(values).some((k) => LLM_KEYS.has(k))) {
      const cfg = preview.config;
      try {
        await createProvider(cfg).complete({
          model: cfg.llm.adminModel,
          messages: [
            { role: 'system', content: 'Verbindungstest. Antworte nur mit OK.' },
            { role: 'user', content: 'Test' },
          ],
        });
      } catch (err) {
        throw new ToolError(`Test mit der neuen KI-Einstellung fehlgeschlagen, nichts gespeichert: ${(err as Error).message}`);
      }
    }
    const res = s.update(values);
    if (!res.ok) throw new ToolError(res.error);
    ctx.repo.logAction(ctx.user.id, null, 'chat_settings', { changed: res.changed });
    const restart = s.view().filter((v) => res.changed.includes(v.key) && v.restart).map((v) => v.key);
    return {
      ok: true,
      changed: res.changed,
      unchanged: Object.keys(values).filter((k) => !res.changed.includes(k)),
      note: restart.length ? `Erst nach einem Neustart wirksam: ${restart.join(', ')}` : 'Sofort wirksam.',
    };
  },
});

const SERVICE_BASE: Record<keyof Services, string> = {
  jellyfin: 'Jellyfin-API ab Server-Root, z. B. /System/Info, /Library/Refresh, /ScheduledTasks',
  plex: 'Plex-API ab Server-Root, z. B. /library/sections, /status/sessions',
  silo: 'Silo-API ab Server-Root, z. B. /api/v2/admin/users, /api/v2/admin/sessions, /api/v2/libraries, POST /api/v2/scan (Katalog-Routen brauchen den Header X-Profile-Id, Doku unter /api/v2/docs)',
  seerr: 'Jellyseerr/Overseerr ab /api/v1, z. B. /request?take=20, /settings/main',
  ombi: 'Ombi ab /api, z. B. /v1/Request/movie',
  sonarr: 'Sonarr ab /api/v3, z. B. /queue, /wanted/missing, /command, /system/task',
  radarr: 'Radarr ab /api/v3, z. B. /queue, /wanted/missing, /command, /indexer',
};

export const serviceApi = defineTool({
  name: 'service_api',
  description: `Freier Zugriff auf die APIs der verbundenen Dienste, für alles, was die anderen Werkzeuge nicht abdecken (Einstellungen in Sonarr/Radarr, Indexer prüfen, Aufgaben starten, Warteschlange aufräumen, Jellyfin-Aufgaben usw.).
Pfade relativ zur Basis des Dienstes:
${Object.entries(SERVICE_BASE)
  .map(([k, v]) => `- ${k}: ${v}`)
  .join('\n')}
GET ist immer erlaubt. POST/PUT/DELETE verändern etwas: nur, wenn der Admin es will oder es eindeutig zur Lösung gehört; Löschen vorher bestätigen lassen.`,
  schema: z.object({
    service: z.enum(['jellyfin', 'plex', 'silo', 'seerr', 'ombi', 'sonarr', 'radarr']),
    method: z.enum(['GET', 'POST', 'PUT', 'DELETE']).default('GET'),
    path: z.string().describe('z. B. /queue'),
    query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    body: z.unknown().optional(),
  }),
  async run({ service, method, path, query, body }, ctx) {
    if (!ctx.isAdmin) throw new ToolError('Nur für Admins.');
    if (!path.startsWith('/') || /(^|\/)\.\.(\/|$)|^\/\//.test(path)) throw new ToolError('Pfad muss mit / beginnen und darf kein .. enthalten.');
    const client = ctx.services[service];
    if (!client) throw new ToolError(`${service} ist nicht konfiguriert.`);
    const res = await client.api.request(method, path, { query, body });
    if (method !== 'GET') ctx.repo.logAction(ctx.user.id, null, 'chat_service_api', { service, method, path });
    return res ?? { ok: true };
  },
});

export const settingsTools = [listSettings, updateSettings, serviceApi];
