import { createHash } from 'node:crypto';
import { hermesCallback } from '../src/agent/hermes.js';
import { Poller } from '../src/notifier/poller.js';
import { recommendations } from '../src/agent/discovery.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dailyBackup, restore, snapshots } from '../src/db/backups.js';
import { openDatabase } from '../src/db/database.js';
import { Repo } from '../src/db/repo.js';
import { NotificationCenter } from '../src/notifier/notifications.js';
import { withFallback } from '../src/llm/fallback.js';
import { LLMError } from '../src/llm/types.js';
import { checkFollows, discovery } from '../src/agent/discovery.js';
import { auditLibrary } from '../src/notifier/audit.js';
import type { ToolContext } from '../src/agent/tool.js';

function setup() {
  const file = path.join(mkdtempSync(path.join(tmpdir(),'media-ops-')),'app.db');
  const repo = new Repo(openDatabase(file));
  const user = repo.createUser('1234567',{ status:'active' });
  const sent: string[] = [];
  const ctx = {
    repo, user, services:{}, logger:{ warn() {}, debug() {}, info() {} },
    config:{ NOTIFY_STYLE:'template', NOTIFY_COALESCE_MS:10000 },
    messenger:{ async sendText(_:unknown, text:string) { sent.push(text); } },
  } as unknown as ToolContext;
  ctx.notify = new NotificationCenter(ctx);
  return {file,repo,user,ctx,sent};
}

test('failed WhatsApp delivery survives restart, simultaneous retries send once', async () => {
  const { file,repo,user,ctx,sent } = setup();
  const send = ctx.messenger.sendText;
  ctx.messenger.sendText = async () => { throw Error('offline'); };
  const msg = {userId:user.id,key:'film',template:'Film verfügbar',event:'ok'};
  ctx.notify.notify(msg);
  await ctx.notify.flush();
  assert.equal(repo.db.prepare('SELECT status FROM outbox').get()?.status,'retry');
  repo.db.close();
  ctx.repo = new Repo(openDatabase(file));
  ctx.messenger.sendText = send;
  const restarted = new NotificationCenter(ctx);
  assert.equal(restarted.notify(msg),false);
  ctx.repo.db.exec('UPDATE outbox SET due=0');
  await Promise.all([restarted.retryDue(),restarted.retryDue()]);
  assert.deepEqual(sent,['Film verfügbar']);
  assert.equal(ctx.repo.db.prepare('SELECT status FROM outbox').get()?.status,'sent');
  ctx.repo.db.close();
});

test('retry reuses rendered AI text, stops after six attempts, supports manual resend', async () => {
  const {repo,user,ctx} = setup();
  let generated = 0;
  let offline = true;
  const center = new NotificationCenter(ctx,async (_,event,cached,save) => {
    if (!cached) { generated++; save(event); }
    if (offline) throw Error('offline');
  });
  center.notify({userId:user.id,mode:'ai',template:'A',event:'B'});
  await center.flush();
  for (let i=0;i<6;i++) {
    repo.db.exec('UPDATE outbox SET due=0');
    await center.retryDue();
  }
  assert.equal(repo.db.prepare('SELECT attempts FROM outbox').get()?.attempts,6);
  assert.equal(repo.db.prepare('SELECT status FROM outbox').get()?.status,'failed');
  offline=false;
  await center.retryDue(1);
  assert.equal(generated,1);
  assert.equal(repo.db.prepare('SELECT status FROM outbox').get()?.status,'sent');
  repo.db.close();
});

test('daily snapshot is unique, validates the requested name and restores an offline SQLite database',async () => {
  const {file,repo} = setup();
  repo.setKv('test','old');
  await dailyBackup(repo.db,file);
  repo.setKv('test','new');
  await dailyBackup(repo.db,file);
  repo.db.close();
  const {names} = snapshots(file);
  assert.equal(names.length,1);
  await assert.rejects(restore(file,'../wrong.db'));
  await restore(file,names[0]);
  const restored = new Repo(openDatabase(file));
  assert.equal(restored.getKv('test'),'old');
  restored.db.close();
});

test('fallback uses its own model and excludes provider-specific assistant data',async () => {
  let status = 503;
  const provider = withFallback({name:'one',async complete(){throw new LLMError('down',status);}},() => ({
    name:'two', async complete(req) {
      assert.equal(req.model,undefined);
      assert.equal((req.messages[0] as any).raw,undefined);
      return {content:'ok',toolCalls:[]};
    }
  }));
  assert.equal((await provider.complete({model:'other',messages:[{role:'assistant',content:'x',raw:{provider:'one',data:'private'}}]})).content,'ok');
  status=400;
  await assert.rejects(provider.complete({messages:[]}));
});

test('follows report a new season once and can be removed',async () => {
  const {repo,ctx,sent} = setup();
  const seasons = [{seasonNumber:1,status:5}];
  ctx.services.seerr = {details:async () => ({name:'Serie',mediaInfo:{status:4,seasons}})} as never;
  await discovery.run({action:'follow',type:'tv',tmdb:4},ctx);
  seasons.push({seasonNumber:2,status:5});
  await checkFollows(ctx);
  await checkFollows(ctx);
  await ctx.notify.flush();
  assert.equal(sent.length,1);
  assert.match(sent[0],/Staffel 2/);
  await discovery.run({action:'remove',type:'tv',tmdb:4},ctx);
  assert.deepEqual(await discovery.run({action:'list'},ctx),[]);
  repo.db.close();
});

test('media audit detects storage, queue, missing files and audio without mutations',async () => {
  const {repo,ctx} = setup();
  ctx.services.radarr = {
    diskSpace:async () => [{path:'/media',freePercent:3}],
    queue:async () => [{title:'Test',problems:['failed']}], health:async () => [],
    allMovies:async () => [{hasFile:true,title:'Film',movieFile:{size:0,languages:[{name:'English'}]}}],
  } as never;
  await auditLibrary(ctx);
  assert.equal(JSON.parse(repo.getKv('audit_result')!).count,4);
  repo.db.close();
});

test('Hermes fixed waits for the file and only then closes the ticket', async () => {
  const { ctx, repo, user, sent } = setup();
  const ticket = repo.createTicket({ user_id:user.id, title:'Film', description:'Fehler', severity:'high', category:'playback' });
  repo.addWatch({ user_id:user.id, ticket_id:ticket.id, kind:'radarr_movie', ref:{movieId:5}, label:'Film' });
  repo.createHandoff({ticket_id:ticket.id,kind:'ticket',token_hash:createHash('sha256').update('test').digest('hex'),summary:'Film'});
  const result = await hermesCallback(ctx, 'Bearer test', {status:'fixed',message:'Fertig'});
  assert.equal(result.recheck,true);
  assert.notEqual(repo.getTicket(ticket.id)?.status,'resolved');
  assert.equal(sent.length,0);
  let hasFile = false;
  ctx.services.radarr = {get:async () => ({hasFile})} as never;
  const poller = new Poller(ctx);
  await poller.runOnce('watches');
  assert.equal(repo.openWatches().length,1);
  hasFile = true;
  await poller.runOnce('watches');
  await ctx.notify.flush();
  assert.equal(repo.getTicket(ticket.id)?.status,'resolved');
  assert.equal(sent.length,1);
  assert.equal(poller.status().find(j => j.name === 'watches')?.history.length,2);
  repo.db.close();
});

test('history filter requires user opt-in and ranks preferences', async () => {
  const {ctx,repo,user} = setup();
  user.jellyfin_user_id = 'jf';
  ctx.services.jellyfin = { suggestions:async () => [{title:'A',genres:['Drama']},{title:'B',genres:['Comedy']}] } as never;
  const run = () => recommendations.run({history:true,preferences:['Comedy']},ctx);
  await assert.rejects(run(), /verlauf an/);
  repo.setKv('recommend_history:' + user.id,'1');
  const results = await run() as {title:string}[];
  assert.equal(results[0].title,'B');
  repo.db.close();
});

test('concurrent scheduler ticks never start the same job twice and retain failed runs', async () => {
  const {ctx,repo} = setup();
  const poller = new Poller(ctx);
  let calls = 0;
  ctx.services.radarr = { diskSpace:async () => { calls++; throw Error('offline'); }, allMovies:async () => [] } as never;
  await Promise.all([poller.runOnce('audit'),poller.runOnce('audit')]);
  assert.equal(calls,1);
  assert.equal(poller.status().find(j => j.name === 'audit')?.history[0].ok,false);
  repo.db.close();
});
