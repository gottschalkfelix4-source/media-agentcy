/**
 * Renders the README screenshots (docs/screenshots/*.png) and the Unraid icon from the demo server.
 * Uses a locally installed Chrome/Edge in headless mode via the DevTools protocol – no extra dependencies.
 *
 *   npm run build:web && npm run demo        (in one shell)
 *   npm run screenshots                       (in another)
 *
 *   npm run screenshots -- --preview    → check search and navigation, write only dist/previews/
 *
 * Env: DEMO_URL (default http://127.0.0.1:8090), DEMO_PASSWORD (default demo), CHROME (browser path).
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const BASE = process.env.DEMO_URL ?? 'http://127.0.0.1:8090';
const preview = process.argv.includes('--preview');
const OUT = path.resolve(import.meta.dirname, preview ? '../dist/previews' : '../docs/screenshots');
const ICON = path.resolve(import.meta.dirname, '../unraid/icon.png');
const PORT = 9333;

const shots: { name: string; path: string; width: number; height: number; scale?: number; mobile?: boolean; theme?: 'dark' | 'light' }[] = [
  { name: 'dashboard', path: '/', width: 1440, height: 900 },
  { name: 'users', path: '/users', width: 1440, height: 760 },
  { name: 'user-chat', path: '/users/3', width: 1440, height: 860 },
  { name: 'user-memory', path: '/users/2?tab=memory', width: 1440, height: 640 },
  { name: 'user-import', path: '/users/import', width: 1440, height: 900 },
  { name: 'ticket', path: '/tickets?id=1', width: 1440, height: 900 },
  { name: 'settings', path: '/settings?group=llm', width: 1440, height: 980 },
  { name: 'dashboard-light', path: '/', width: 1440, height: 900, theme: 'light' },
  { name: 'dashboard-mobile', path: '/', width: 390, height: 844, scale: 2, mobile: true },
  { name: 'mobile', path: '/users/2', width: 390, height: 844, scale: 2, mobile: true },
];

if (preview) shots.splice(0, shots.length,
  { name:'desktop', path:'/', width:1440, height:940, theme:'light', scale:1 },
  { name:'mobile', path:'/', width:390, height:844, mobile:true, scale:1 },
  { name:'dark', path:'/', width:1280, height:910, scale:1 },
);

function findBrowser() {
  const candidates = [
    process.env.CHROME,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ];
  const found = candidates.find((c) => c && existsSync(c));
  if (!found) throw new Error('Kein Chrome/Edge gefunden – Pfad per CHROME=… angeben');
  return found;
}

/** Minimal DevTools-protocol client over the built-in WebSocket. */
async function connect(wsUrl: string) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = rej;
  });
  let id = 0;
  const pending = new Map<number, { res: (v: any) => void; rej: (e: Error) => void }>();
  const listeners = new Map<string, (() => void)[]>();
  ws.onmessage = (e) => {
    const msg = JSON.parse(String(e.data));
    if (msg.id && pending.has(msg.id)) {
      const p = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (msg.error) p.rej(new Error(msg.error.message));
      else p.res(msg.result);
    } else if (msg.method) {
      for (const l of listeners.get(msg.method) ?? []) l();
      listeners.delete(msg.method);
    }
  };
  return {
    send: (method: string, params: object = {}) =>
      new Promise<any>((res, rej) => {
        pending.set(++id, { res, rej });
        ws.send(JSON.stringify({ id, method, params }));
      }),
    once: (method: string) => new Promise<void>((res) => listeners.set(method, [...(listeners.get(method) ?? []), res])),
    close: () => ws.close(),
  };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const login = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: process.env.DEMO_PASSWORD ?? 'demo' }),
  });
  if (!login.ok) throw new Error(`Login am Demo-Server fehlgeschlagen (${login.status}) – läuft "npm run demo"?`);
  const session = /ma_session=([^;]+)/.exec(login.headers.get('set-cookie') ?? '')?.[1];
  if (!session) throw new Error('Kein Session-Cookie erhalten');

  const browser = spawn(findBrowser(), [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${mkdtempSync(path.join(tmpdir(), 'ma-shots-'))}`,
    '--hide-scrollbars',
    '--no-first-run',
    '--lang=de-DE',
    'about:blank',
  ]);
  try {
    let target: { webSocketDebuggerUrl: string } | undefined;
    for (let i = 0; i < 50 && !target; i++) {
      await sleep(200);
      target = await fetch(`http://127.0.0.1:${PORT}/json/list`)
        .then((r) => r.json() as Promise<{ type: string; webSocketDebuggerUrl: string }[]>)
        .then((l) => l.find((t) => t.type === 'page'))
        .catch(() => undefined);
    }
    if (!target) throw new Error('Browser nicht erreichbar');
    const cdp = await connect(target.webSocketDebuggerUrl);
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp.send('Network.setCookie', { name: 'ma_session', value: session, url: BASE, httpOnly: true });

    const go = async (url: string) => {
      const loaded = cdp.once('Page.loadEventFired');
      await cdp.send('Page.navigate', { url });
      await loaded;
    };

    mkdirSync(OUT, { recursive: true });
    for (const s of shots) {
      await cdp.send('Emulation.setDeviceMetricsOverride', { width: s.width, height: s.height, deviceScaleFactor: s.scale ?? 1.5, mobile: !!s.mobile });
      await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: s.theme ?? 'dark' }] });
      await go(`${BASE}${s.path}`);
      // Wait until all loading spinners are gone, then for animations to settle.
      for (let i = 0; i < 40; i++) {
        await sleep(250);
        const { result } = await cdp.send('Runtime.evaluate', { expression: "document.querySelectorAll('.animate-spin').length" });
        if (i >= 4 && result.value === 0) break;
      }
      await sleep(preview ? 100 : 700);
      if (preview) {
        const { result } = await cdp.send('Runtime.evaluate', {expression:`document.body.scrollWidth <= innerWidth &&
          document.body.innerText.includes("Nachrichtenverlauf") &&
          document.querySelector('a[href="/operations?tab=Versand"]')?.innerText.includes('1 WhatsApp-Nachricht fehlgeschlagen') &&
          document.querySelector('a[href="/operations?tab=Versand"]')?.innerText.includes('Nutzer #') &&
          !!document.querySelector('a[href="/operations?tab=Sicherungen"] time[datetime]')`});
        if (!result.value) throw Error('Layout prüfen: ' + s.name);
      }
      const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
      writeFileSync(path.join(OUT, `${s.name}.png`), Buffer.from(data, 'base64'));
      console.log(`✓ ${s.name}.png`);
    }

    if (preview) {
      const check = async (expression: string) => {
        for (let i=0; i<100; i++) {
          const {result} = await cdp.send('Runtime.evaluate', {expression});
          if (result.value) return;
          await sleep(100);
        }
        throw Error('UI check failed: '+expression);
      };
      await cdp.send('Input.dispatchKeyEvent', {type:'keyDown', key:'k', modifiers:2});
      await check("document.activeElement?.getAttribute('aria-label')==='Suchen'");
      await cdp.send('Input.insertText', {text:'Severance'});
      await check("document.querySelector('dialog a')?.innerText.includes('Severance')");
      await cdp.send('Input.dispatchKeyEvent', {type:'keyDown', key:'Enter'});
      await check("location.search.includes('Severance') && document.querySelector('tbody')?.rows.length===1");
      await go(BASE+'/requests?filter=waiting');
      await check("document.querySelector('tbody')?.rows.length===2 && document.querySelector('tbody').innerText.includes('Teilweise verfügbar')");
      await go(BASE+'/requests?filter=unverified');
      await check("document.querySelector('tbody')?.rows.length===1 && document.querySelector('tbody').innerText.includes('Ombi inaktiv')");
      await cdp.send('Runtime.evaluate', {expression:"document.querySelector('input[aria-label=\"Anfragen durchsuchen\"]').focus()"});
      await cdp.send('Input.insertText', {text:'Severance'});
      await check("location.search.includes('Severance') && document.body.innerText.includes('Filter zurücksetzen')");
      await cdp.send('Runtime.evaluate', {expression:"[...document.querySelectorAll('button')].find(b=>b.innerText==='Filter zurücksetzen').click()"});
      await check("!location.search && document.querySelector('tbody')?.rows.length===4");
      const requests = await cdp.send('Page.captureScreenshot', {format:'png'});
      writeFileSync(path.join(OUT,'requests.png'),Buffer.from(requests.data,'base64'));
      await go(BASE+'/operations?tab=Versand');
      await check("document.querySelector('main [aria-current]')?.innerText==='Versand'");
      await cdp.send('Emulation.setDeviceMetricsOverride', {width:360,height:800,deviceScaleFactor:1,mobile:true});
      for (const route of ['/requests','/tickets','/operations','/users','/settings','/']) {
        await go(BASE+route);
        await check("document.querySelector('main h1') && document.body.scrollWidth <= innerWidth");
        if (route === '/requests') {
          await check("document.body.innerText.includes('Ombi inaktiv') && document.body.innerText.includes('Teilweise verfügbar') && document.body.scrollWidth <= innerWidth");
          const mobile = await cdp.send('Page.captureScreenshot', {format:'png'});
          writeFileSync(path.join(OUT,'requests-mobile.png'),Buffer.from(mobile.data,'base64'));
        }
      }
      await go(BASE+'/settings?group=unraid');
      await check("document.body.innerText.includes('Unraid-API-Schlüssel') && document.body.innerText.includes('SSH-Host') && document.querySelectorAll('input[type=password]').length>=2 && document.body.scrollWidth <= innerWidth");
      await cdp.send('Runtime.evaluate', {expression:"document.querySelector('a[href=\"/operations?tab=Unraid\"]').click()"});
      await check("document.querySelector('a[href=\"/settings?group=unraid\"]') && document.body.scrollWidth <= innerWidth");
      await cdp.send('Emulation.setDeviceMetricsOverride', {width:1440,height:940,deviceScaleFactor:1,mobile:false});
      await cdp.send('Runtime.evaluate', {expression:"document.querySelector('a[href=\"/settings?group=unraid\"]').click()"});
      await check("document.body.innerText.includes('SSH testen') && document.body.innerText.includes('Prüfen und speichern')");
      await sleep(350);
      const {data} = await cdp.send('Page.captureScreenshot', {format:'png'});
      writeFileSync(path.join(OUT,'unraid.png'),Buffer.from(data,'base64'));
      console.log('Search, filters, tabs, Unraid setup and mobile widths OK');
      cdp.close();
      return;
    }

    // App icon for Unraid: the favicon rendered at 512 px with a transparent background.
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 512, height: 512, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } });
    await go(`${BASE}/favicon.svg`);
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' });
    mkdirSync(path.dirname(ICON), { recursive: true });
    writeFileSync(ICON, Buffer.from(data, 'base64'));
    console.log('✓ unraid/icon.png');
    cdp.close();
  } finally {
    browser.kill();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
