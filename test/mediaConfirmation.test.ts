import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/database.js';
import { Repo } from '../src/db/repo.js';
import type { AppContext } from '../src/agent/context.js';
import { test, type TestContext } from 'node:test';
import { Agent } from '../src/agent/agent.js';
import { pickChoice } from '../src/agent/mediaConfirmation.js';

const film = { mediaType: 'movie', tmdbId: 7, title: 'Fernweh' } as const;
const series = { mediaType: 'tv', tmdbId: 7, title: 'Fernweh', seasons: [2] } as const;

async function setup(t: TestContext) {
  const { buildConfig } = await import('../src/config.js');
  const settings = buildConfig({LLM_PROVIDER:'custom',LLM_BASE_URL:'http://unused',REQUEST_CONFIRM:'true'});
  assert.ok(settings.ok);
  const covers: string[] = [];
  const orders: unknown[] = [];
  const repo = new Repo(openDatabase(':memory:'));
  const ctx = {repo,config:settings.config,services:{},logger:{info(){},debug(){},warn(){}},
    messenger:{async sendText(_:unknown, text:string){covers.push(text);}}} as unknown as AppContext;
  t.after(() => repo.db.close());
  const user = repo.createUser('4915100000901',{status:'active',seerr_user_id:12});
  const other = repo.createUser('4915100000902',{status:'active',seerr_user_id:13});
  const agent = new Agent(ctx);
  ctx.services.seerr = {
    card: async (type:string) => ({title:'Fernweh',date:type==='tv'?'2020-04-04':'2024-01-02'}),
    request: async (args: unknown) => { orders.push(args); return {id:123,status:2}; },
  } as never;
  const show = async (...choices: unknown[]) => {
    ctx.llm = {name:'fake',async complete() {
      return {content:null, toolCalls:choices.map((choice,i)=>({name:'confirm_media',id:String(i),arguments:JSON.stringify(choice)}))};
    }};
    const reply = await agent.handleMessage(user,'Bitte anfragen');
    ctx.llm = {name:'unexpected',async complete() {throw Error('Unexpected LLM call');}};
    return reply;
  };
  return { ctx, repo, agent, user, other, covers, orders, show };
}

test('a simple yes accepts the exact season once, without another search, question or AI call', async t => {
  const { ctx, user, show, covers, orders } = await setup(t);
  assert.match(await show(series,series),/Staffel 2/);
  assert.equal(covers.length,1);
  const next = new Agent(ctx); // continuation is persisted across restarts
  assert.match(await next.handleMessage(user,'Ja, genau die! 👍'),/ist angefragt/);
  assert.deepEqual(orders,[{mediaType:'tv',tmdbId:7,seasons:[2],asUserId:12}]);
  assert.equal(covers.length,1);
  ctx.llm = {name:'fallback',async complete(){return {content:'OK',toolCalls:[]};}};
  await next.handleMessage(user,'Ja');
  assert.equal(orders.length,1);
});

test('matching movie and series IDs remain separate and ambiguities only ask for a number', async t => {
  const { agent, user, show, covers, orders } = await setup(t);
  assert.match(await show(film,series),/1\. .*Film.*\n2\. .*Staffel 2/);
  assert.match(await agent.handleMessage(user,'Ja'),/Nummer/);
  assert.equal(orders.length,0);
  assert.match(await agent.handleMessage(user,'Nummer 1 bitte'),/angefragt/);
  assert.equal(covers.length,2);
  assert.deepEqual(orders,[{mediaType:'movie',tmdbId:7,seasons:'all',asUserId:12}]);
});

test('no, account changes, unrelated messages, reset and timeout never authorize a later yes', async t => {
  const { agent, user, other, show, ctx, orders, repo } = await setup(t);
  const fallback = () => { ctx.llm = {name:'fallback',async complete(){return {content:'OK',toolCalls:[]};}}; };
  await show(film);
  assert.match(await agent.handleMessage(user,'Nein danke'),/nichts an/);
  fallback();
  await agent.handleMessage(user,'Ja');
  await show(film);
  fallback();
  await agent.handleMessage(other,'Ja');
  repo.addMessage(user.id,'assistant','Ist das Problem gelöst?');
  await agent.handleMessage(user,'Ja');
  await show(film);
  fallback();
  repo.clearHistory(user.id);
  await agent.handleMessage(user,'Ja');
  await show(film);
  fallback();
  const key = 'media_confirm:' + user.id;
  repo.setKv(key, JSON.stringify({...JSON.parse(repo.getKv(key)!),expires:Date.now()-1}));
  await agent.handleMessage(user,'Ja');
  await show(film);
  fallback();
  repo.updateUser(user.id,{seerr_user_id:99});
  assert.equal(repo.getKv(key), undefined);
  await agent.handleMessage(repo.getUser(user.id)!,'Ja');
  assert.deepEqual(orders,[]);
});

test('a confirmation still respects the order limit', async t => {
  const {agent, user, show, ctx, orders} = await setup(t);
  await show(film);
  ctx.config.REQUESTS_PER_DAY = 0;
  try { assert.match(await agent.handleMessage(user,'Ja bitte'),/Tageslimit/); }
  finally { ctx.config.REQUESTS_PER_DAY = 10; }
  assert.deepEqual(orders,[]);
});

test('Ombi uses the displayed title and original user, even without a poster', async t => {
  const { ctx, agent, user, repo, covers, orders, show } = await setup(t);
  const card = ctx.services.seerr!.card;
  delete ctx.services.seerr;
  ctx.services.ombi = {
    card, request: async (args: unknown) => { orders.push(args); return {requestId:55,result:true}; },
  } as never;
  repo.updateUser(user.id,{ombi_username:'Test'});
  const current = repo.getUser(user.id)!;
  Object.assign(user,current);
  await show(film);
  assert.equal(covers.length,1);
  assert.match(await agent.handleMessage(current,'👍'),/Fernweh.*angefragt/);
  assert.deepEqual(orders,[{mediaType:'movie',tmdbId:7,asUserName:'Test'}]);
  assert.equal(repo.pendingBotRequests(user.id)[0].title,'Fernweh');
});

test('only clear whole replies count as consent', () => {
  for (const text of ['Ja','Ja genau','Ja, bitte!','👍','[Sprachnachricht] Ja, genau.','Ja\nJa','Ja, das ist er','Ja genau der richtige Film','Ja, den meine ich','Genau die mein ich']) {
    assert.equal(pickChoice(text,[film]),film,text);
  }
  for (const text of ['Ja, aber nicht diesen','Ja?','Noch nicht','nicht genau','Ja, aber nur Staffel 3','nein, den anderen','Ja die Serie']) {
    assert.equal(pickChoice(text,[film]),undefined,text);
  }
});
