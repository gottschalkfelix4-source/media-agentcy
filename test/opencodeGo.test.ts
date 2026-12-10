/**
 * OpenCode Go via the Console device-code sign-in: code request, polling, refresh, usage and the
 * OpenAI-compatible Go gateway. Fake fetch. Run: npm test
 */
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { OpenCodeGoProvider } from '../src/llm/opencodeGo.js';
import { OpenCodeGoAuth } from '../src/llm/opencodeGoAuth.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const tmpFile = () => path.join(mkdtempSync(path.join(tmpdir(), 'mag-opencode-')), 'opencode-go-auth.json');

const deviceCode = (extra: Record<string, unknown> = {}) =>
  json({
    device_code: 'dev-1',
    user_code: 'ABCD-EFGH',
    verification_uri_complete: 'https://opencode.ai/console/device?code=ABCD-EFGH',
    interval: 0,
    expires_in: 600,
    ...extra,
  });

const tokens = (n = 1) => json({ access_token: `at-${n}`, refresh_token: `rt-${n}`, expires_in: 3600, org_id: 'org-1' });

/** Fake OpenCode Console + Go gateway. */
function fakeOpenCode(token: (body: Record<string, unknown>) => Response, device: () => Response = () => deviceCode()) {
  const calls: { url: string; body?: Record<string, unknown>; headers?: Headers }[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
    calls.push({ url, body, headers: init?.headers ? new Headers(init.headers) : undefined });
    if (url === 'https://opencode.ai/console/auth/device/code') return device();
    if (url === 'https://opencode.ai/console/auth/device/token') return token(body ?? {});
    if (url === 'https://opencode.ai/console/api/user') return json({ id: 'u1', email: 'felix@example.com' });
    if (url === 'https://opencode.ai/console/api/orgs') return json([{ id: 'org-1', name: 'Felix Workspace' }]);
    if (url === 'https://opencode.ai/inference/go/v1/usage')
      return json({ usage: { rolling: { status: 'ok', percent: 30, resetsAt: '2026-12-10T15:00:00.000Z' }, weekly: { status: 'rate-limited', percent: 100, resetsAt: '2026-12-15T00:00:00.000Z' }, monthly: { status: 'ok', percent: 50, resetsAt: '2027-01-01T00:00:00.000Z' } } });
    throw new Error(`unexpected ${url}`);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond(), 'condition reached');
}

test('device sign-in: code request, pending/slow_down, tokens, account and workspace', async () => {
  let polls = 0;
  const { fetchImpl, calls } = fakeOpenCode((body) => {
    assert.equal(body.grant_type, 'urn:ietf:params:oauth:grant-type:device_code');
    assert.equal(body.device_code, 'dev-1');
    assert.equal(body.client_id, 'opencode-cli');
    polls++;
    if (polls === 1) return json({ error: 'authorization_pending' }, 400);
    if (polls === 2) return json({ error: 'slow_down' }, 400);
    return tokens();
  });
  const auth = new OpenCodeGoAuth(tmpFile(), fetchImpl, 1);
  const started = await auth.startLogin();
  assert.equal(started.pending?.userCode, 'ABCD-EFGH');
  assert.equal(started.pending?.url, 'https://opencode.ai/console/device?code=ABCD-EFGH');
  assert.equal(started.connected, false);
  assert.deepEqual(calls[0]!.body, { client_id: 'opencode-cli', supports_org_scope: true });

  await until(() => auth.status().connected);
  const s = auth.status();
  assert.equal(s.email, 'felix@example.com');
  assert.equal(s.orgName, 'Felix Workspace');
  assert.equal(s.pending, undefined);
  assert.equal(polls, 3);
  assert.equal(await auth.accessToken(), 'at-1');
  assert.ok(!readFileSync(auth.file, 'utf8').includes('dev-1'), 'the device code is not stored');

  const usage = await auth.usage();
  assert.equal(usage.rolling?.percent, 30);
  assert.equal(usage.weekly?.status, 'rate-limited');
  assert.equal(usage.monthly?.percent, 50);
});

test('device sign-in: declined code and untrusted verification address', async () => {
  const declined = new OpenCodeGoAuth(tmpFile(), fakeOpenCode(() => json({ error: 'access_denied' }, 400)).fetchImpl, 1);
  await declined.startLogin();
  await until(() => !declined.status().pending);
  assert.match(declined.status().error!, /abgelehnt/);
  assert.equal(declined.status().connected, false);

  const evil = new OpenCodeGoAuth(
    tmpFile(),
    fakeOpenCode(tokens, () => deviceCode({ verification_uri_complete: 'https://evil.example/device' })).fetchImpl,
    1,
  );
  await assert.rejects(evil.startLogin(), /unerwartete Bestätigungsadresse/);
});

test('refresh: rotated token is kept, parallel callers share one refresh, invalid_grant signs out', async () => {
  let refreshes = 0;
  let mode: 'ok' | 'dead' = 'ok';
  const { fetchImpl } = fakeOpenCode((body) => {
    if (body.grant_type !== 'refresh_token') return tokens();
    refreshes++;
    if (mode === 'dead') return json({ error: 'invalid_grant' }, 400);
    assert.equal(body.refresh_token, 'rt-1');
    assert.equal(body.client_id, 'opencode-cli');
    return json({ access_token: `at-r${refreshes}`, refresh_token: `rt-r${refreshes}`, expires_in: 3600, org_id: 'org-1' });
  });
  const auth = new OpenCodeGoAuth(tmpFile(), fetchImpl, 1);
  await auth.startLogin();
  await until(() => auth.status().connected);

  const [a, b] = await Promise.all([auth.accessToken(true), auth.accessToken(true)]);
  assert.equal(a, 'at-r1');
  assert.equal(b, 'at-r1');
  assert.equal(refreshes, 1);
  const stored = JSON.parse(readFileSync(auth.file, 'utf8'));
  assert.equal(stored.account.refresh_token, 'rt-r1', 'rotated refresh token is persisted');
  assert.equal(stored.account.email, 'felix@example.com', 'account metadata survives a refresh');

  mode = 'dead';
  await assert.rejects(auth.accessToken(true), /abgelaufen oder wurde widerrufen/);
  assert.equal(auth.status().connected, false);
});

test('logout clears the local session', async () => {
  const auth = new OpenCodeGoAuth(tmpFile(), fakeOpenCode(() => tokens()).fetchImpl, 1);
  await auth.startLogin();
  await until(() => auth.status().connected);
  assert.deepEqual(await auth.logout(), { revoked: false });
  assert.equal(auth.status().connected, false);
  assert.equal(auth.status().email, undefined);
});

test('provider: Go chat completions with OAuth token and session header, 401 retry, model filter', async () => {
  const auth = { accessToken: async (force = false) => (force ? 'fresh' : 'stale'), orgId: () => 'org-1' } as unknown as OpenCodeGoAuth;
  const provider = new OpenCodeGoProvider({ auth, model: 'deepseek-v4.1-flash' });
  const seen: { url: string; auth: string | null; session: string | null; client: string | null; org: string | null; body: any }[] = [];
  let next: Response[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({
      url: String(input),
      auth: headers.get('authorization'),
      session: headers.get('x-opencode-session'),
      client: headers.get('x-opencode-client'),
      org: headers.get('x-opencode-org-id'),
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    return next.shift()!;
  }) as typeof fetch;
  try {
    next = [
      new Response('unauthorized', { status: 401 }),
      json({ choices: [{ message: { content: 'OK' } }], usage: { prompt_tokens: 3, completion_tokens: 1 } }),
    ];
    const res = await provider.complete({ messages: [{ role: 'user', content: 'Test' }], sessionId: 'media-agentcy-user-7' });
    assert.equal(res.content, 'OK');
    assert.equal(seen[0]!.url, 'https://opencode.ai/inference/go/openai/v1/chat/completions');
    assert.equal(seen[0]!.auth, 'Bearer stale');
    assert.equal(seen[0]!.session, 'media-agentcy-user-7');
    assert.equal(seen[0]!.client, 'media-agentcy');
    assert.equal(seen[0]!.org, 'org-1');
    assert.equal(seen[1]!.auth, 'Bearer fresh');
    assert.equal(seen[1]!.body.model, 'deepseek-v4.1-flash');

    next = [
      json({
        data: [
          { id: 'deepseek-v4.1-flash', type: 'chat', capabilities: { tools: { supported: true } } },
          { id: 'text-embedding-3-small', type: 'embedding' },
          { id: 'jev-1.14', type: 'decision' },
          { id: 'no-tools', type: 'chat', capabilities: { tools: { supported: false } } },
          'glm-5.3',
        ],
      }),
    ];
    assert.deepEqual(await provider.listModels(), ['deepseek-v4.1-flash', 'glm-5.3']);

    next = [json({ error: { message: 'subscription required' } }, 403)];
    await assert.rejects(provider.complete({ messages: [{ role: 'user', content: 'Test' }] }), /kein aktives Go-Abo.*HTTP 403/s);
  } finally {
    globalThis.fetch = orig;
  }
});
