import { Poller } from '../src/notifier/poller.js';
import { parseInfra, requestRestart, reviewInfra, infraReport } from '../src/notifier/infra.js';
import { recommendations } from '../src/agent/discovery.js';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { dailyBackup, lastGoodBackup, restore, snapshots } from '../src/db/backups.js';
import { openDatabase } from '../src/db/database.js';
import { Repo } from '../src/db/repo.js';
import { NotificationCenter } from '../src/notifier/notifications.js';
import { withFallback } from '../src/llm/fallback.js';
import { LLMError } from '../src/llm/types.js';
import { checkFollows, discovery } from '../src/agent/discovery.js';
import { auditLibrary } from '../src/notifier/audit.js';
import type { ToolContext } from '../src/agent/tool.js';
import { SelfService, quietUntil } from '../src/messaging/selfService.js';
import { ticketReview, solutions, playbackReview, reports } from '../src/notifier/support.js';
import { viewing, subtitles, setup as setupDevice, suggestions, languages } from '../src/agent/companion.js';
import { JellyfinClient } from '../src/integrations/jellyfin.js';
import { SiloClient } from '../src/integrations/silo.js';
import { ApiClient } from '../src/integrations/http.js';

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

const monitorData = () => ({
  at:Date.now(),cpu:30,ram:55,gpu:[{name:'Intel',busy:null}],storage:[{mount:'/mnt/cache',totalKiB:100,freeKiB:50}],
  disks:[{name:'cache',status:'DISK_OK',numErrors:'0',temp:'37'}],threshold:3,cooldown:60,max:2,
  containers:[{name:'Jellyfin',state:'running',health:'healthy',mode:'observe',http:200,failures:0,result:'',
    cpu:'0%',memory:'10MiB',logs:{memory:0,disk:0,permissions:0,network:0,other:0}}],
});

test('host policy rejects unapproved, stale and malformed restart targets', async () => {
  const {ctx,repo} = setup();
  const input = monitorData();
  assert.equal(requestRestart('Jellyfin',parseInfra(input)),false);
  input.containers[0].mode='manual';
  assert.equal(requestRestart('unlisted',parseInfra(input)),false);
  assert.equal(requestRestart('Jellyfin',parseInfra(input,input.at+181000)),false);
  input.containers[0].name='../../other';
  assert.throws(()=>parseInfra(input));
  await assert.rejects(infraReport.run({},ctx));
  repo.db.close();
});

test('Unraid issues stay visible without automatic alerts, stale notices or recovery messages',async () => {
  const {ctx,repo,sent} = setup();
  repo.createUser('987654321',{status:'active',role:'admin'});
  const input = monitorData();
  input.cpu=99;
  input.storage[0].freeKiB=5;
  input.containers[0].logs.permissions=1;
  input.containers[0].failures=input.threshold;
  const issues = parseInfra(input).issues.join('\n');
  assert.match(issues,/CPU.*95/);
  assert.match(issues,/cache/);
  assert.match(issues,/Jellyfin/);
  repo.setKv('infra:last',JSON.stringify({at:input.at-1,issues:[],announced:['CPU ab 95 %']}));
  reviewInfra(ctx,parseInfra(input));
  reviewInfra(ctx,parseInfra(input));
  await ctx.notify.flush();
  assert.equal(sent.length,0);
  input.at++;
  reviewInfra(ctx,parseInfra(input));
  reviewInfra(ctx,parseInfra(input,input.at+181000));
  reviewInfra(ctx,parseInfra({...monitorData(),at:input.at+1000}));
  await ctx.notify.flush();
  assert.deepEqual(sent,[]);
  assert.equal(repo.db.prepare('SELECT COUNT(*) AS n FROM outbox').get()?.n,0);
  repo.db.close();
});

test('verified restart logged once without a notification, no arbitrary log text survives parsing',async () => {
  const {ctx,repo,sent} = setup();
  repo.createUser('987654321',{status:'active',role:'admin'});
  const input = monitorData();
  input.containers[0].result='verified';
  const data = parseInfra({...input,raw:'sensitive'});
  assert.ok(!JSON.stringify(data).includes('sensitive'));
  reviewInfra(ctx,data);
  reviewInfra(ctx,data);
  await ctx.notify.flush();
  assert.deepEqual(sent,[]);
  assert.equal(repo.listActions().filter(row=>row.action==='infra_verified').length,1);
  repo.db.close();
});

test('one-use invitations do not reactivate blocked users or persist their bearer code', async () => {
  const {ctx,repo,sent,user} = setup();
  const admin = repo.createUser('987654321',{status:'active',role:'admin'});
  const flow = new SelfService();
  await flow.handle(ctx,user,'/einladen');
  assert.doesNotMatch(sent.pop()!,/beitreten/);
  await flow.handle(ctx,admin,'/einladen');
  const cmd = sent.pop()!.split('\n').at(-1)!;
  assert.match(cmd,/^\/beitreten [0-9a-f]{24}$/);
  assert.ok(!JSON.stringify(repo.db.prepare('SELECT * FROM kv').all()).includes(cmd.split(' ')[1]));
  repo.updateUser(user.id,{status:'blocked'});
  await flow.invite(ctx,user.wa_id,'x',cmd);
  assert.equal(repo.getUser(user.id)?.status,'blocked');
  await Promise.all(['12345','67890'].map(wa => flow.invite(ctx,wa,wa+'@s.whatsapp.net',cmd)));
  assert.equal(repo.getUserByWaId('12345')?.status,'active');
  assert.ok(!repo.getUserByWaId('67890'));
  repo.db.close();
});

test('device confirmation rechecks ownership, isolates services and cannot be replayed',async () => {
  const {ctx,repo,sent,user} = setup();
  repo.updateUser(user.id,{jellyfin_user_id:'abc',jellyfin_username:'max',silo_username:'max'});
  const u = repo.getUser(user.id)!;
  const flow = new SelfService();
  const jf = ctx.services.jellyfin = new JellyfinClient('http://unused','test');
  const si = ctx.services.silo = new SiloClient('http://unused','test');
  const calls:unknown[] = [];
  jf.api.delete = si.api.delete = async (...args) => { calls.push(args); return undefined as never; };
  jf.canResetPassword = async () => true;
  let owner = 'abc';
  jf.api.get = async () => ({ Items:[{Id:'my-device',Name:'TV',LastUserId:owner},{Id:'foreign',Name:'Office',LastUserId:'zzz'}] }) as never;
  si.passwordResetTarget = async () => 'user1';
  si.devices = async () => [{id:'session1',label:'Handy'}];
  const chat = async (text:string) => { await flow.handle(ctx,u,text); return sent.at(-1)!; };
  assert.doesNotMatch(await chat('/geräte jellyfin'),/Office/);
  const first = (await chat('/abmelden 1')).split('\n').at(-1)!;
  owner = 'zzz';
  await chat(first);
  assert.equal(calls.length,0);
  owner = 'abc';
  await chat('/geräte jellyfin');
  const confirm = (await chat('/abmelden 1')).split('\n').at(-1)!;
  await chat(confirm);
  await chat(confirm);
  await chat('/geräte silo');
  await chat((await chat('/abmelden alle')).split('\n').at(-1)!);
  assert.deepEqual(calls,[['/Devices',{id:'my-device'}],['/api/v2/admin/users/user1/login-sessions']]);
  repo.db.close();
});

test('quiet hours span midnight, outbox retains notices without failed attempts',async () => {
  const {ctx,user,repo,sent} = setup();
  assert.equal(quietUntil('22-8',new Date(2026,1,1,23)),new Date(2026,1,2,8).getTime());
  assert.equal(quietUntil('22-8',new Date(2026,1,2,8)),0);
  const h = new Date().getHours();
  const flow = new SelfService();
  await flow.handle(ctx,user,'/ruhe '+h+'-'+((h+2)%24));
  ctx.notify.notify({userId:user.id,template:'Test',event:'Test'});
  await ctx.notify.flush();
  assert.equal(repo.db.prepare('SELECT attempts FROM outbox').get()?.attempts,0);
  assert.ok(!sent.includes('Test'));
  await flow.handle(ctx,user,'/ruhe aus');
  await (ctx.notify as NotificationCenter).retryDue();
  assert.equal(sent.at(-1),'Test');
  repo.db.close();
});

test('film night needs consent and intersects available titles without sharing preferences',async () => {
  const {ctx,repo,user,sent} = setup();
  const other = repo.createUser('56789',{status:'active'});
  repo.updateUser(user.id,{jellyfin_user_id:'a'});
  repo.updateUser(other.id,{jellyfin_user_id:'b'});
  const flow = new SelfService();
  ctx.services.jellyfin = {suggestions:async (id:string) => [{tmdb:'1',title:'Together',genres:['Drama']},{tmdb:id,title:'Private'}]} as never;
  await flow.handle(ctx,repo.getUser(user.id)!,'/filmabend neu Drama');
  const cmd = sent.at(-1)!.match(/\/filmabend [a-f0-9]{12}/)![0];
  await flow.handle(ctx,repo.getUser(other.id)!,cmd);
  assert.doesNotMatch(sent.at(-1)!,/Together/);
  await flow.handle(ctx,repo.getUser(other.id)!,cmd+' Comedy');
  assert.match(sent.at(-1)!,/Together/);
  assert.doesNotMatch(sent.at(-1)!,/Private|Drama/);
  await flow.handle(ctx,repo.getUser(other.id)!,'/filmabend aus');
  await flow.handle(ctx,repo.getUser(user.id)!,cmd);
  assert.doesNotMatch(sent.at(-1)!,/Together/);
  repo.db.close();
});

test('feedback follows solved tickets once, confirms own solution and anonymizes cross-user hints',async () => {
  const {ctx,repo,user,sent} = setup();
  const other = repo.createUser('56789',{status:'active'});
  const t = repo.createTicket({user_id:user.id,title:'Tonproblem',description:'Rauschen',category:'audio',severity:'low'});
  repo.appendTicketAction(t.id,'rescan: Titel','ok');
  repo.updateTicket(t.id,{status:'resolved',resolution:'Private Lösung'});
  repo.db.exec("UPDATE tickets SET resolved_at=datetime('now','-7 hours')");
  await ticketReview(ctx);
  await ticketReview(ctx);
  await ctx.notify.flush();
  assert.equal(sent.length,1);
  const flow = new SelfService();
  await flow.handle(ctx,other,'/gelöst '+t.id);
  assert.equal(repo.getTicket(t.id)?.status,'resolved');
  await flow.handle(ctx,user,'/gelöst '+t.id);
  assert.equal(repo.getTicket(t.id)?.status,'closed');
  const hints = JSON.stringify(await solutions.run({query:'Tonproblem'},{...ctx,user:other}));
  assert.match(hints,/Bibliothek/);
  assert.doesNotMatch(hints,/Private Lösung/);
  repo.db.close();
});

test('episode subscription ignores initial catalog, reports new file once, includes future calendar',async () => {
  const {ctx,repo,sent} = setup();
  const eps = [{seasonNumber:1,episodeNumber:1,hasFile:true},{seasonNumber:1,episodeNumber:2,hasFile:false,airDateUtc:'2099-01-01'}];
  ctx.services.seerr = {details:async () => ({name:'Serie',mediaInfo:{status:4}})} as never;
  ctx.services.sonarr = {find:async () => [{sonarrId:1}],episodes:async () => eps} as never;
  await discovery.run({action:'follow',type:'tv',tmdb:4},ctx);
  await checkFollows(ctx);
  assert.match(JSON.stringify(await viewing.run({action:'calendar'},ctx)),/2099/);
  eps[1].hasFile = true;
  await checkFollows(ctx);
  await checkFollows(ctx);
  await ctx.notify.flush();
  assert.equal(sent.length,1);
  assert.match(sent[0],/S1E2/);
  assert.doesNotMatch(sent[0],/S1E1/);
  repo.db.close();
});

test('monthly summary, resume and device help use linked account and public URL',async () => {
  const {ctx,repo} = setup();
  ctx.user.jellyfin_user_id = 'abc';
  ctx.user.jellyfin_username = 'max';
  ctx.config.JELLYFIN_PUBLIC_URL = 'https://public.example';
  const jf = ctx.services.jellyfin = new JellyfinClient('http://unused','secret',ctx.config.JELLYFIN_PUBLIC_URL);
  jf.api.get = async (_,q) => {
    assert.equal(q?.userId,'abc');
    return {Items:[{Id:'1',Type:'Movie',Name:'Film',Genres:['Action'],RunTimeTicks:6000000000,UserData:{LastPlayedDate:'2026-02-01',PlaybackPositionTicks:1200000000}}]} as never;
  };
  assert.match(JSON.stringify(await viewing.run({action:'month',month:'2026-02'},ctx)),/"runtimeMinutes":10/);
  assert.match(JSON.stringify(await viewing.run({action:'resume'},ctx)),/"position":2/);
  assert.match(JSON.stringify(await setupDevice.run({device:'LG'},ctx)),/public.example/);
  repo.db.close();
});

test('Bazarr uses exact local file IDs, prevents duplicate searches and filters new suggestions',async t => {
  const {ctx,repo} = setup();
  ctx.config.BAZARR_URL = 'http://unused';
  ctx.config.BAZARR_API_KEY = 'test';
  ctx.services.radarr = {allMovies:async () => [{tmdbId:1,id:456,hasFile:true}]} as never;
  ctx.services.seerr = {api:{get:async () => ({results:[{id:1,title:'old',mediaInfo:{status:5}},{id:2,title:'new'}]})}} as never;
  const request = t.mock.method(ApiClient.prototype,'request',async () => undefined);
  const args = {type:'movie' as const,tmdb:1,language:'de'};
  await subtitles.run(args,ctx);
  await assert.rejects(subtitles.run(args,ctx));
  assert.deepEqual(request.mock.calls[0].arguments,['PATCH','/movies/subtitles',{query:{language:'de',forced:'false',hi:'false',radarrid:456}}]);
  assert.doesNotMatch(JSON.stringify(await suggestions.run({type:'movie',tmdb:1},ctx)),/old/);
  repo.db.close();
});

test('parallel streams and playback failures prompt separate notices, reports restricted to admins',async () => {
  const {ctx,repo,sent,user} = setup();
  repo.createUser('987654321',{status:'active',role:'admin'});
  repo.updateUser(user.id,{jellyfin_user_id:'abc'});
  ctx.services.jellyfin = {sessions:async () => Array(3).fill({user:'max',nowPlaying:'Film',device:'TV'}),
    api:{get:async () => ({Items:Array(2).fill({UserId:'abc',Date:new Date().toISOString(),Type:'PlaybackError',Severity:'Error'})})},
    users:async () => [{name:'max',lastActivity:'2020-01-01'}]} as never;
  await playbackReview(ctx);
  await playbackReview(ctx);
  await ctx.notify.flush();
  assert.equal(sent.length,2);
  await assert.rejects(reports.run({report:'inactive',days:90},ctx));
  assert.match(JSON.stringify(await reports.run({report:'inactive',days:90},{...ctx,isAdmin:true})),/max/);
  repo.db.close();
});

test('language check leaves the file alone and only starts a search on request',async () => {
  const {ctx,repo} = setup();
  const calls:number[] = [];
  ctx.services.radarr = {find:async () => [{radarrId:88,file:{languages:['English']}}],search:async (id:number) => calls.push(id)} as never;
  assert.match(JSON.stringify(await languages.run({type:'movie',tmdb:7,upgrade:false},ctx)),/English/);
  assert.equal(calls.length,0);
  await languages.run({type:'movie',tmdb:7,upgrade:true},ctx);
  await assert.rejects(languages.run({type:'movie',tmdb:7,upgrade:true},ctx));
  assert.deepEqual(calls,[88]);
  repo.db.close();
});

test('watch time requires separate consent and removes data on opt-out',async () => {
  const {ctx,repo,user} = setup();
  repo.updateUser(user.id,{jellyfin_user_id:'abc',jellyfin_username:'max'});
  const u = repo.getUser(user.id)!;
  const flow = new SelfService();
  ctx.services.jellyfin = {sessions:async () => [{user:'max',nowPlaying:'Film'}]} as never;
  const key = 'watch_time:' + u.id;
  repo.setKv('recommend_history:' + u.id,'1');
  await playbackReview(ctx);
  assert.equal(repo.getKv(key),undefined);
  await flow.handle(ctx,u,'/sehzeit an');
  await playbackReview(ctx);
  const sample = JSON.parse(repo.getKv(key)!);
  sample.last -= 600000;
  repo.setKv(key,JSON.stringify(sample));
  await playbackReview(ctx);
  assert.ok(JSON.parse(repo.getKv(key)!).totals[sample.month] >= 600000);
  await flow.handle(ctx,u,'/sehzeit aus');
  assert.equal(repo.getKv(key),undefined);
  repo.db.close();
});

test('recurring reports involve distinct users, morning and storage reports never delete',async () => {
  const {ctx,repo,user,sent} = setup();
  const admin = repo.createUser('987654321',{status:'active',role:'admin'});
  const report = (user_id:number) => repo.createTicket({user_id,title:'Tonproblem',description:'Rauschen',category:'audio',severity:'low'});
  report(user.id);
  report(user.id);
  await ticketReview(ctx);
  await ctx.notify.flush();
  assert.equal(sent.length,0);
  report(repo.createUser('56789',{status:'active'}).id);
  await ticketReview(ctx);
  await ctx.notify.flush();
  assert.match(sent[0],/2 Nutzer/);
  const a = {...ctx,user:admin,isAdmin:true};
  ctx.services.radarr = {ping:async () => ({ok:true}),queue:async () => [],allMovies:async () => [
    {title:'Film',tmdbId:123,hasFile:true,movieFile:{size:1000}},
    {title:'Film',tmdbId:123,hasFile:true,movieFile:{size:2000}}]} as never;
  assert.match(String(await reports.run({report:'morning',days:90},a)),/Offene Tickets: 3/);
  assert.match(JSON.stringify(await reports.run({report:'storage',days:90},a)),/"duplicates":\["Film"\]/);
  repo.db.close();
});

test('episode audit finds missing German audio and zero-length files', async () => {
  const {ctx,repo} = setup();
  ctx.services.sonarr = {diskSpace:async () => [],queue:async () => [],health:async () => [],
    allSeries:async () => [{id:1,title:'Serie'}],episodeFiles:async () => [{size:0,languages:[{name:'English'}]}]} as never;
  await auditLibrary(ctx);
  assert.equal(JSON.parse(repo.getKv('audit_result')!).count,2);
  repo.db.close();
});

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

test('a verified backup replaces a damaged database offline and preserves its original sidecars', async () => {
  const { file, repo, user } = setup();
  repo.setKv('answer','ok');
  repo.db.exec("INSERT INTO web_sessions(token_hash,expires_at) VALUES('session','2100-01-01')");
  repo.db.prepare("INSERT INTO outbox(user_id,mode,payload,status,updated) VALUES(?,'template','[]','retry',0)").run(user.id);
  assert.equal(lastGoodBackup(file), undefined);
  await dailyBackup(repo.db, file);
  repo.db.close();
  const { names, dir } = snapshots(file);
  assert.ok(lastGoodBackup(file));
  const data = readFileSync(path.join(dir,names[0]));
  for (const suffix of ['', '-wal', '-shm', '-journal']) writeFileSync(file + suffix, 'broken' + suffix);
  await restore(file, names[0]);
  const recovery = readdirSync(dir).find(n => /^before-restore-\d+\.db$/.test(n));
  assert.ok(recovery);
  for (const suffix of ['', '-wal', '-shm', '-journal'])
    assert.equal(readFileSync(path.join(dir, recovery + suffix), 'utf8'), 'broken' + suffix);
  assert.deepEqual(readFileSync(path.join(dir,names[0])), data);
  const restored = new Repo(openDatabase(file));
  assert.equal(restored.getKv('answer'), 'ok');
  assert.equal(restored.db.prepare('SELECT * FROM web_sessions').get(), undefined);
  assert.equal(restored.db.prepare('SELECT status FROM outbox').get()?.status, 'failed');
  restored.db.close();
});

test('an invalid daily copy is never reported as good and cannot overwrite the active database', async () => {
  const { file, repo } = setup();
  repo.setKv('answer','safe');
  await dailyBackup(repo.db,file);
  const { names, dir } = snapshots(file);
  assert.ok(lastGoodBackup(file));
  repo.db.close();
  const original = readFileSync(file);
  writeFileSync(path.join(dir,names[0]), 'broken');
  assert.equal(lastGoodBackup(file), undefined);
  await assert.rejects(restore(file,names[0]));
  assert.deepEqual(readFileSync(file), original);
  const healthy = new Repo(openDatabase(file));
  await dailyBackup(healthy.db,file);
  assert.ok(lastGoodBackup(file));
  healthy.db.close();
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

test('Repair waits for the file and only then closes the ticket', async () => {
  const { ctx, repo, user, sent } = setup();
  const ticket = repo.createTicket({ user_id:user.id, title:'Film', description:'Fehler', severity:'high', category:'playback' });
  repo.addWatch({ user_id:user.id, ticket_id:ticket.id, kind:'radarr_movie', ref:{movieId:5}, label:'Film' });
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
