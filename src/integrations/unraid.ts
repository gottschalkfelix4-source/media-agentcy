import { z } from 'zod';

export class UnraidError extends Error {}

export function unraidEndpoint(value: string) {
  const url = URL.parse(value.trim());
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
      url.search || url.hash || !['/', '/graphql', '/graphql/'].includes(url.pathname)) {
    throw new UnraidError('Gib die Unraid-Webadresse mit http:// oder https:// ein, optional mit /graphql.');
  }
  return url.origin + '/graphql';
}

const container = z.object({
  id: z.string().min(1).max(512),
  names: z.array(z.string()),
  state: z.string(),
  status: z.string().nullable(),
});
const inventory = z.object({ docker: z.object({ containers: z.array(container) }) });
const restarted = z.object({ docker: z.object({ restart: z.object({ id: z.string() }) }) });

export class UnraidClient {
  private readonly endpoint: string;
  constructor(url: string, private readonly key: string) {
    this.endpoint = unraidEndpoint(url);
  }

  private async request<T>(query: string, schema: z.ZodType<T>, id?: string): Promise<T> {
    let response: Response;
    let payload: unknown;
    try {
      response = await fetch(this.endpoint, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(id ? 45000 : 10000),
        headers: { 'Content-Type': 'application/json', 'x-api-key': this.key },
        body: JSON.stringify({ query, variables: id ? { id } : {} }),
      });
      payload = await response.json().catch(() => undefined);
    } catch {
      throw new UnraidError('Unraid antwortet nicht. Adresse, Netzwerk, Weiterleitungen und Zertifikat prüfen.');
    }
    const result = z.object({
      data: z.unknown().optional(), errors: z.array(z.object({ message:z.string() })).optional(),
    }).safeParse(payload);
    const errors = result.success ? result.data.errors ?? [] : [];
    // GraphQL can return HTTP 200 on authorization or schema errors. Never forward a server response verbatim.
    if ([401,403].includes(response.status) || errors.some(e => /forbidden|permission|unauthori|access denied|api key/i.test(e.message)))
      throw new UnraidError(id ? 'Neustart abgelehnt. Docker-Recht UPDATE_ANY prüfen.' : 'Zugriff abgelehnt. API-Schlüssel und Docker-Recht READ_ANY prüfen.');
    if (id && errors.some(e => /cannot query field.*restart/i.test(e.message)))
      throw new UnraidError('Diese Unraid-API unterstützt docker.restart nicht. Bitte die API aktualisieren.');
    if (!response.ok || !result.success || errors.length)
      throw new UnraidError('Unraid konnte die GraphQL-Anfrage nicht ausführen. API-Adresse und Berechtigungen prüfen.');
    const data = schema.safeParse(result.data.data);
    if (!data.success) throw new UnraidError('Unerwartetes Antwortformat der Unraid-API.');
    return data.data;
  }

  async containers() {
    const data = await this.request('query MediaAgentcy { docker { containers { id names state status } } }', inventory);
    return data.docker.containers.map(item => {
      const name = item.names[0]?.replace(/^\//, '');
      if (!name || !/^[a-z0-9][a-z0-9_.-]*$/i.test(name)) throw new UnraidError('Ungültiger Containername von Unraid.');
      const own = [process.env.HOST_CONTAINERNAME, 'media-agentcy'].some(n => n?.toLowerCase() === name.toLowerCase())
        || (!!process.env.HOSTNAME && item.id.split(':').at(-1)?.startsWith(process.env.HOSTNAME));
      return { id:item.id, name, state:item.state.toLowerCase(), status:item.status ?? '', own:!!own };
    }).sort((a,b) => a.name.localeCompare(b.name));
  }

  async restart(id: string) {
    const data = await this.request(
      'mutation Restart($id: PrefixedID!) { docker { restart(id: $id) { id } } }', restarted, id);
    if (data.docker.restart.id !== id) throw new UnraidError('Unraid hat die Container-ID nicht bestätigt.');
  }
}
