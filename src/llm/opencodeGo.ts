import { OPENCODE_GO_API, OPENCODE_GO_MODELS, type OpenCodeGoAuth } from './opencodeGoAuth.js';
import { OpenAIChatProvider } from './openaiChat.js';
import { LLMError } from './types.js';

/**
 * OpenCode Go subscription: the OpenAI-compatible Go gateway with an OAuth access token
 * instead of an API key. Usage counts against the Go plan's monthly allowance.
 */
export class OpenCodeGoProvider extends OpenAIChatProvider {
  constructor(private readonly go: { auth: OpenCodeGoAuth; model: string; temperature?: number }) {
    super('opencode-go', {
      baseUrl: OPENCODE_GO_API,
      token: (force) => go.auth.accessToken(force),
      model: go.model,
      temperature: go.temperature,
      extraHeaders: {
        'user-agent': 'media-agentcy',
        'x-opencode-client': 'media-agentcy',
      },
      requestHeaders: (req): Record<string, string> => {
        const headers: Record<string, string> = {};
        if (req.sessionId) headers['x-opencode-session'] = req.sessionId;
        const org = go.auth.orgId?.();
        if (org) headers['x-opencode-org-id'] = org;
        return headers;
      },
    });
  }

  async listModels(): Promise<string[]> {
    const get = async (force: boolean) => {
      const token = await this.go.auth.accessToken(force);
      const org = this.go.auth.orgId?.();
      return fetch(OPENCODE_GO_MODELS, {
        headers: {
          accept: 'application/json',
          authorization: `Bearer ${token}`,
          'user-agent': 'media-agentcy',
          ...(org ? { 'x-opencode-org-id': org } : {}),
        },
        signal: AbortSignal.timeout(20_000),
      });
    };
    let res = await get(false);
    if (res.status === 401) res = await get(true);
    if (!res.ok) throw this.httpError(res.status, await res.text().catch(() => ''));
    const data = (await res.json()) as {
      data?: (string | { id?: string; type?: string; capabilities?: { tools?: { supported?: boolean } } })[];
    };
    const out: string[] = [];
    for (const row of data.data ?? []) {
      if (typeof row === 'string') {
        if (row.trim()) out.push(row);
        continue;
      }
      const id = row?.id?.trim();
      if (!id) continue;
      // Decision and embedding models can't answer chat messages.
      if (row.type && row.type !== 'chat') continue;
      if (/embedding|^jev(?:-|$)/i.test(id)) continue;
      if (row.capabilities?.tools?.supported === false) continue;
      out.push(id);
    }
    return [...new Set(out)].sort();
  }

  protected override httpError(status: number, text: string) {
    if (status === 401) {
      return new LLMError(
        'OpenCode Go: Die Anmeldung ist abgelaufen oder wurde widerrufen. In der Web-Oberfläche unter Einstellungen → KI-Anbieter → OpenCode Go neu verbinden.',
        status,
      );
    }
    if (status === 403) {
      return new LLMError(
        `OpenCode Go: Dieses Konto hat kein aktives Go-Abo (HTTP 403). Im OpenCode Console ein Go-, Go-Plus- oder Go-Teams-Abo abschließen. ${text.slice(0, 200)}`,
        status,
      );
    }
    if (status === 429) return new LLMError(`OpenCode Go: Nutzungslimit erreicht – später noch einmal versuchen. ${text.slice(0, 200)}`, status);
    return super.httpError(status, text);
  }
}
