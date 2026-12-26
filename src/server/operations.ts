import type { Hono } from 'hono';
import { registerUnraid } from './unraid.js';
import { registerSsh } from './ssh.js';
import { z } from 'zod';
import type { App } from '../app.js';
import type { Config } from '../config.js';
import type { Operations, Simulation } from '../operations.types.js';
import type { LlmProviders } from '../settings/providers.js';
import { lastGoodBackup, snapshots } from '../db/backups.js';
import { Repo } from '../db/repo.js';
import { requestView } from '../db/requestOwnership.js';
import { openDatabase } from '../db/database.js';
import { userSystemPrompt, adminSystemPrompt } from '../agent/prompts.js';
import { userTools } from '../agent/userTools.js';
import { adminTools } from '../agent/adminTools.js';
import { toSpec } from '../agent/tool.js';
import { createProvider } from '../llm/index.js';
import { readInfra, requestRestart } from '../notifier/infra.js';

export function registerOperations(api: Hono, app: App, profiles: LlmProviders, configFor: (id: string) => Config) {
  const { repo, ctx, poller, settings } = app;
  registerUnraid(api, repo);
  registerSsh(api, ctx);
  const portable = () => settings.view().filter(d => !d.readOnly && d.type !== 'secret' &&
    ['cleanup','notify','tuning','digest','abuse','autofix'].includes(d.group));
  api.post('/operations/restart', async c => {
    const body = z.object({name:z.string(),confirm:z.string()}).safeParse(await c.req.json());
    if (!body.success || body.data.name!==body.data.confirm || !requestRestart(body.data.name))
      return c.json({error:'Keine Freigabe, ungültige Bestätigung oder Auftrag ausstehend.'},409);
    repo.logAction(null,null,'infra_requested',{container:body.data.name});
    return c.json({queued:true});
  });
  api.get('/operations', c => {
    const tasks: Operations['tasks'] = [];
    for (const u of repo.listUsers('pending')) tasks.push({ label: 'Freischaltung · ' + (u.display_name ?? u.push_name ?? u.wa_id), link: '/users/' + u.id });
    const decisions = repo.listCleanupOffers(['agreed']);
    for (const offer of decisions) tasks.push({ label:'Löschfreigabe · Angebot ' + offer.id + ' · ' + offer.title, link:'/console' });
    for (const t of repo.listTickets({ statuses: ['escalated'], limit: 200 })) if (!decisions.some(o => o.ticket_id === t.id)) tasks.push({ label: '#' + t.id + ' · ' + t.title, link: '/tickets?id=' + t.id });
    const view = requestView(repo, ctx.services);
    for (const r of repo.pendingBotRequests()) {
      if (view(r).hold_reason) continue;
      if (ctx.config.STUCK_REQUEST_DAYS && Date.now() - Date.parse(r.created_at + 'Z') > ctx.config.STUCK_REQUEST_DAYS * 86400000)
        tasks.push({ label: 'Überfällig · ' + r.title, link: '/requests?q=' + encodeURIComponent(r.title) });
    }
    const failedDeliveries = Number(repo.db.prepare("SELECT count(*) AS n FROM outbox WHERE status='failed'").get()?.n);
    const deliveries = repo.db.prepare(`SELECT id,user_id,status,attempts,updated,due FROM outbox
      ORDER BY CASE status WHEN 'failed' THEN 0 WHEN 'retry' THEN 1 ELSE 2 END, updated DESC LIMIT 100`).all() as unknown as Operations['deliveries'];
    const backups = snapshots(ctx.config.dbFile);
    const audit = repo.getKv('audit_result');
    return c.json({
      tasks, deliveries, jobs: poller.status(), audit: audit ? JSON.parse(audit) : undefined,
      infra: readInfra(),
      backups: backups.names, lastBackup: lastGoodBackup(ctx.config.dbFile, backups), failedDeliveries,
      fallback: repo.getKv('fallback_provider') || '',
      providers: profiles.list().providers.filter(p => p.configured).map(({id,name,active}) => ({id,name,active})),
    } satisfies Operations);
  });

  api.post('/operations/run/:name', async c => {
    const name = c.req.param('name');
    if (!poller.status().some(j => j.name === name)) return c.json({ error: 'Aufgabe unbekannt' },404);
    const ok = await poller.runOnce(name);
    return ok ? c.json({ ok }) : c.json({ error: 'Aufgabe belegt oder fehlgeschlagen. Verlauf und Logs prüfen.' },409);
  });
  api.post('/operations/retry/:id', async c => {
    const id = Number(c.req.param('id'));
    if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: 'Ungültige Nummer' },400);
    await app.notifier.retryDue(id);
    const row = repo.db.prepare('SELECT status FROM outbox WHERE id=?').get(id);
    return row?.status === 'sent' ? c.json({ok:true}) : c.json({ error: 'Nachricht konnte nicht versendet werden.' },409);
  });
  api.post('/operations/fallback', async c => {
    const id = (await c.req.json())?.id;
    if (id !== '' && !profiles.list().providers.some(p => p.id === id && p.configured && !p.active))
      return c.json({ error: 'Bitte einen anderen eingerichteten Anbieter wählen.' },400);
    repo.setKv('fallback_provider',id);
    return c.json({ok:true});
  });
  api.get('/operations/settings', c => c.json(Object.fromEntries(portable().filter(d => d.value !== null).map(d => [d.key,d.value]))));
  api.post('/operations/settings', async c => {
    const result = z.record(z.string(),z.string().max(4000)).safeParse(await c.req.json());
    const allowed = new Set<string>(portable().map(d => d.key));
    if (!result.success || Object.keys(result.data).some(k => !allowed.has(k))) return c.json({ error: 'Ungültige oder nicht übertragbare Einstellungen' },400);
    const updated = ctx.settings!.update(result.data);
    if (!updated.ok) return c.json({ error: updated.error },400);
    repo.logAction(null,null,'web_settings',{ changed: updated.changed });
    return c.json({ok:true});
  });
  api.post('/operations/simulate', async c => {
    const request = z.object({ id: z.string(), admin: z.boolean(), text: z.string().trim().min(1).max(4000),
      prompt: z.string().max(12000), model: z.string().max(150) }).safeParse(await c.req.json());
    if (!request.success) return c.json({error:'Testnachricht und Anbieter prüfen.'},400);
    const { id, admin, text, prompt, model } = request.data;
    const profile = profiles.list().providers.find(p => p.id === id && p.configured);
    if (!profile) return c.json({error:'Anbieter nicht eingerichtet'},400);
    const cfg = configFor(id);
    // Synthetic identity, empty history and no tool execution, including admin tools.
    const scratch = new Repo(openDatabase(':memory:'));
    let system: string;
    try {
      const user = scratch.createUser('000000', { status:'active', role:admin ? 'admin' : 'user', display_name:'Test' });
      system = (admin ? adminSystemPrompt : userSystemPrompt)(cfg, ctx.services, scratch, user);
    } finally { scratch.db.close(); }
    const result = await createProvider(cfg).complete({
      model: model.trim() || (admin ? cfg.llm.adminModel : cfg.llm.model),
      messages: [{ role:'system',content:system + '\n' + prompt }, { role:'user', content:text }],
      tools: (admin ? adminTools : userTools).map(toSpec),
    });
    return c.json({ provider:profile.name, answer:result.content ?? '', calls:result.toolCalls.map(({name,arguments: args}) => ({name,arguments:args})) } satisfies Simulation);
  });
}
