import { randomUUID } from 'node:crypto';
import type { Hono, Context } from 'hono';
import { z } from 'zod';
import type { Repo } from '../db/repo.js';
import { UnraidClient, UnraidError, unraidEndpoint } from '../integrations/unraid.js';

// Kept separate from portable settings and the settings tools available to the chat agent.
const storage = 'unraid:connection';
const target = z.object({ id:z.string().min(1).max(512), name:z.string().min(1).max(255) });
const revision = z.object({ revision:z.string() });
const connect = revision.extend({ url:z.string().trim().min(1).max(1024), key:z.string().trim().max(4096).regex(/^[!-~]*$/) });
const config = connect.extend({ allowed:z.array(target) });
type Config = z.infer<typeof config>;
type Target = z.infer<typeof target>;
const matches = (a:Target,b:Target) => a.id === b.id && a.name === b.name;

function available(rows:Awaited<ReturnType<UnraidClient['containers']>>, item:Target) {
  const found = rows.filter(c => c.id === item.id || c.name === item.name);
  return found.length === 1 && matches(found[0],item) && !found[0].own && found[0].state === 'running';
}

export function registerUnraid(api:Hono, repo:Repo) {
  const load = () => {
    const raw = repo.getKv(storage);
    return raw ? config.parse(JSON.parse(raw)) : undefined;
  };
  const view = (current?:Config) => ({
    url:current?.url ?? '', revision:current?.revision ?? '', allowed:current?.allowed ?? [],
  });
  const save = (next:Config) => {
    const updated = {...next,revision:randomUUID()};
    repo.setKv(storage,JSON.stringify(updated));
    return view(updated);
  };
  const conflict = (c:Context) => c.json({error:'Die Verbindung wurde geändert. Bitte neu laden.'},409);
  const error = (c:Context,err:unknown) => c.json({error:err instanceof UnraidError ? err.message : 'Unraid-Anfrage fehlgeschlagen.'},502);
  const input = async <T>(c:Context,schema:z.ZodType<T>) => schema.safeParse(await c.req.json().catch(() => undefined));
  const pending = new Set<string>();

  api.get('/unraid',c => c.json(view(load())));
  api.post('/unraid/connect',async c => {
    const body = await input(c,connect.extend({save:z.boolean()}));
    if (!body.success) return c.json({error:'Serveradresse und Schlüssel prüfen.'},400);
    const previous = load();
    const currentRevision = () => load()?.revision ?? '';
    if (body.data.revision !== currentRevision()) return conflict(c);
    try {
      const url = unraidEndpoint(body.data.url);
      const key = body.data.key || (previous?.url === url ? previous.key : '');
      if (!key) return c.json({error:'Für diese Serveradresse ist ein neuer API-Schlüssel erforderlich.'},400);
      const rows = await new UnraidClient(url,key).containers();
      if (body.data.revision !== currentRevision()) return conflict(c);
      if (body.data.save) {
        const unchanged = previous?.url === url && previous.key === key;
        save({url,key,revision:'',allowed:unchanged ? previous.allowed : []});
        repo.logAction(null,null,'unraid_connected',{count:rows.length});
      }
      return c.json({ count:rows.length });
    } catch (err) { return error(c,err); }
  });
  api.post('/unraid/disconnect',async c => {
    const body = await input(c,revision);
    if (!body.success || load()?.revision !== body.data.revision) return conflict(c);
    repo.deleteKv(storage);
    repo.logAction(null,null,'unraid_disconnected',{});
    return c.json({ok:true});
  });
  api.get('/unraid/containers',async c => {
    const current = load();
    if (!current) return c.json({error:'Unraid ist nicht eingerichtet.'},409);
    try {
      const rows = await new UnraidClient(current.url,current.key).containers();
      if (load()?.revision !== current.revision) return conflict(c);
      return c.json({revision:current.revision,rows});
    } catch (err) { return error(c,err); }
  });
  api.post('/unraid/grant',async c => {
    const body = await input(c,revision.extend({target,allow:z.boolean()}));
    const current = load();
    if (!current || !body.success || current.revision !== body.data.revision) return conflict(c);
    const {target:item,allow} = body.data;
    const allowed = current.allowed.filter(t => t.name !== item.name && t.id !== item.id);
    if (allow) {
      try {
        const rows = await new UnraidClient(current.url,current.key).containers();
        if (load()?.revision !== current.revision) return conflict(c);
        if (!available(rows,item)) return c.json({error:'Nur eindeutig zugeordnete, laufende Fremdcontainer können freigegeben werden.'},409);
      } catch (err) { return error(c,err); }
      allowed.push(item);
    }
    const next = save({...current,allowed});
    repo.logAction(null,null,'unraid_grant',{container:item.name,allow});
    return c.json(next);
  });
  api.post('/unraid/restart',async c => {
    const body = await input(c,revision.extend({target,confirm:z.string()}));
    const current = load();
    if (!current || !body.success || current.revision !== body.data.revision) return conflict(c);
    const {target:item,confirm} = body.data;
    if (item.name !== confirm || !current.allowed.some(t => matches(t,item)))
      return c.json({error:'Freigabe oder exakte Namensbestätigung fehlt.'},403);
    const limitKey = 'unraid:attempts:' + current.url + ':' + item.name;
    if (pending.has(limitKey)) return c.json({error:'Neustart läuft bereits.'},409);
    pending.add(limitKey);
    const client = new UnraidClient(current.url,current.key);
    let requested = false;
    try {
      const rows = await client.containers();
      if (load()?.revision !== current.revision) return conflict(c);
      if (!available(rows,item)) return c.json({error:'Container geändert oder gestoppt. Bitte die Liste aktualisieren.'},409);
      const now = Date.now();
      const attempts = (JSON.parse(repo.getKv(limitKey) ?? '[]') as number[]).filter(ts => now-ts < 86400000);
      if (attempts.length >= 2 || attempts.some(ts => now-ts < 3600000))
        return c.json({error:'Neustartlimit erreicht. Eine Stunde Abstand und maximal zwei Versuche in 24 Stunden.'},429);
      repo.setKv(limitKey,JSON.stringify([...attempts,now]));
      repo.logAction(null,null,'unraid_requested',{container:item.name});
      requested = true;
      await client.restart(item.id);
      const after = await client.containers();
      const running = available(after,item);
      repo.logAction(null,null,'unraid_result',{container:item.name,running});
      return c.json({running});
    } catch (err) {
      if (requested) repo.logAction(null,null,'unraid_unconfirmed',{container:item.name});
      return error(c,err);
    } finally { pending.delete(limitKey); }
  });
}
