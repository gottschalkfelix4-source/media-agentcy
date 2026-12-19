import type { Context, Hono } from 'hono';
import { z } from 'zod';
import type { AppContext } from '../agent/context.js';
import { address, checkSsh, diagnostic, fingerprint, identity, SshError } from '../integrations/ssh.js';
import { inspectSsh, loginFor, removeSsh, saveSsh, sshView } from '../integrations/sshStore.js';

const revision = z.object({revision:z.string()});
const connect = identity.extend({
  revision:z.string(),save:z.boolean(),secret:z.string().max(65536),
  passphrase:z.string().max(4096).optional(),
}).strict();

export function registerSsh(api:Hono,ctx:AppContext) {
  const input = async <T>(c:Context,schema:z.ZodType<T>) => schema.safeParse(await c.req.json().catch(()=>null));
  const error = (c:Context,e:unknown) => c.json({error:e instanceof SshError ? e.message : 'SSH-Anfrage fehlgeschlagen.'},502);
  const conflict = (c:Context) => c.json({error:'SSH-Einstellungen wurden geändert. Bitte neu laden.'},409);
  api.get('/ssh',c=>c.json(sshView(ctx)));
  api.post('/ssh/fingerprint',async c=>{
    const body = await input(c,address.strict());
    if (!body.success) return c.json({error:'SSH-Host ohne Protokoll und gültigen Port eingeben.'},400);
    try { return c.json({fingerprint:await fingerprint(body.data)}); }
    catch (e) { return error(c,e); }
  });
  api.post('/ssh/connect',async c=>{
    const body = await input(c,connect);
    if (!body.success) return c.json({error:'SSH-Host, Benutzer und Fingerabdruck prüfen.'},400);
    const {secret,passphrase,revision,save,...info} = body.data;
    if (revision!==sshView(ctx).revision) return conflict(c);
    try {
      const login = secret ? {...info,secret,passphrase:info.method==='key'?passphrase:undefined} : loginFor(ctx,info);
      const result = await checkSsh(login,{type:'host'});
      if (revision!==sshView(ctx).revision) return conflict(c);
      if (save) saveSsh(ctx,login);
      return c.json({result,connection:sshView(ctx)});
    } catch (e) { return error(c,e); }
  });
  api.post('/ssh/disconnect',async c=>{
    const body = await input(c,revision.strict());
    if (!body.success || body.data.revision!==sshView(ctx).revision) return conflict(c);
    removeSsh(ctx);
    return c.json(sshView(ctx));
  });
  api.post('/ssh/diagnose',async c=>{
    const body = await input(c,diagnostic);
    if (!body.success) return c.json({error:'Ungültige SSH-Diagnose.'},400);
    try { return c.json(await inspectSsh(ctx,body.data)); }
    catch (e) { return error(c,e); }
  });
}
