import { z } from 'zod';
import { defineTool, ToolError } from './tool.js';
import { diagnostic, SshError } from '../integrations/ssh.js';
import { inspectSsh } from '../integrations/sshStore.js';

export const sshReport = defineTool({
  name:'ssh_diagnose',
  description:'Nur lesend am eingerichteten SSH-Host. host für RAM, Last und Laufzeit, docker für Containerzustände, syslog für Fehlerzahlen der letzten 300 Systemlogzeilen, logs mit container für bis zu 300 Zeilen der letzten 15 Minuten. Keine Rohlogs.',
  schema:z.strictObject({type:z.enum(['host','docker','syslog','logs']),container:z.string().optional()}),
  async run(args,ctx) {
    if (!ctx.isAdmin) throw new ToolError('Nur Admins.');
    const task = diagnostic.safeParse(args);
    if (!task.success) throw new ToolError('Nur für logs einen exakten Containernamen angeben.');
    try { return await inspectSsh(ctx,task.data); }
    catch (e) { throw new ToolError(e instanceof SshError ? e.message : 'SSH-Diagnose fehlgeschlagen.'); }
  },
});
