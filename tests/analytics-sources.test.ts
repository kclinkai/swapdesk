import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { analyticsSources } from '../electron/analytics-sources';
import { directoryIdentity } from '../electron/file-publication';
import { collectUsage } from '../electron/usage-collector';
import { UsageLedger } from '../electron/usage-ledger';
import { AnalyticsService } from '../electron/analytics-service';
import { account, temporary } from './helpers';

test('default CLI history and every registered profile contribute without changing provider storage or inventing account attribution', t => {
  const home = temporary(t), a = account(home), b = account(home), directory = join(home, '.swapdesk');
  mkdirSync(directory);
  const defaultClaude = join(home, '.claude'), defaultCodex = join(home, '.codex');
  const paths = [join(defaultClaude, 'projects', 'p'), join(a.directory, 'projects', 'p'), join(b.directory, 'projects', 'p'), join(defaultCodex, 'sessions')];
  paths.forEach(path => mkdirSync(path, { recursive: true }));
  const row = (native: string, id = 'request') => ({ type: 'assistant', sessionId: native, cwd: '/owned/project', timestamp: new Date(1500).toISOString(), message: { id, usage: { input_tokens: 100, output_tokens: 10 }, content: [{ type: 'text', text: 'private transcript' }] } });
  const native = randomUUID(), history = JSON.stringify(row(native)) + '\n';
  writeFileSync(join(paths[0], 'past.jsonl'), history);
  writeFileSync(join(paths[1], 'copied.jsonl'), history);
  writeFileSync(join(paths[2], 'other.jsonl'), JSON.stringify(row(randomUUID(), 'other-request')) + '\n');
  writeFileSync(join(defaultClaude, '.credentials.json'), 'fixture credentials owned by the provider');
  writeFileSync(join(defaultCodex, 'auth.json'), 'fixture credentials owned by the provider');
  const totals = { input_tokens: 60, output_tokens: 6, cached_input_tokens: 20 };
  writeFileSync(join(paths[3], 'past.jsonl'), [
    { type: 'session_meta', payload: { id: randomUUID(), cwd: '/owned/project' } },
    { type: 'event_msg', timestamp: new Date(1600).toISOString(), payload: { type: 'token_count', info: { total_token_usage: totals, last_token_usage: totals } } },
  ].map(row => JSON.stringify(row)).join('\n') + '\n');
  const problems: string[] = [], sources = analyticsSources(home, [a, b], value => directoryIdentity(value.directory), problems);
  assert.equal(sources.length, 4); assert.deepEqual(problems, []);
  collectUsage(directory, sources);
  collectUsage(directory, sources);
  const ledger = new UsageLedger(directory), query = { from: 0, to: 2000 };
  try {
    const events = ledger.events(query);
    assert.equal(events.length, 3);
    assert.equal(events.filter(event => event.provider === 'claude').length, 2);
    assert.equal(events.reduce((sum, event) => sum + event.output, 0), 26);
    assert.ok(events.every(event => event.accountId === null && event.attribution === 'unknown'));
    assert.equal(ledger.events({ ...query, accountId: a.id }).length, 0);
    assert.equal(ledger.page(0, 2000, null).length, 3);
    assert.equal(readFileSync(ledger.file).includes(Buffer.from('private transcript')), false);
    assert.equal(readFileSync(ledger.file).includes(Buffer.from('fixture credentials')), false);
  } finally { ledger.close(); }
  assert.equal(readFileSync(join(paths[0], 'past.jsonl'), 'utf8'), history);
  assert.equal(readFileSync(join(defaultClaude, '.credentials.json'), 'utf8'), 'fixture credentials owned by the provider');
  assert.equal(readFileSync(join(defaultCodex, 'auth.json'), 'utf8'), 'fixture credentials owned by the provider');
});

test('first app startup collects recent default Claude history automatically while an older backlog continues', async t => {
  const home=temporary(t),directory=join(home,'.swapdesk'),folder=join(home,'.claude','projects','p');
  mkdirSync(directory);mkdirSync(folder,{recursive:true});
  const old=JSON.stringify({type:'user',message:'private old body '.repeat(35000)})+'\n';
  for(let index=0;index<20;index++){const path=join(folder,`old-${index}.jsonl`);writeFileSync(path,old);utimesSync(path,1,1);}
  const path=join(folder,'zz-current.jsonl');writeFileSync(path,JSON.stringify({type:'assistant',sessionId:randomUUID(),cwd:'/owned/current',timestamp:new Date(1500).toISOString(),message:{id:'recent',usage:{input_tokens:100,output_tokens:10}}})+'\n');
  let done!:()=>void;const collected=new Promise<void>(resolve=>{done=resolve;});
  const service=new AnalyticsService(directory,join(process.cwd(),'dist-electron/launcher.cjs'),()=>analyticsSources(home,[],()=>{throw new Error('no registered accounts');},[]),()=>[],done);
  let timeout:ReturnType<typeof setTimeout>|undefined;
  try {
    service.start();await Promise.race([collected,new Promise((_,reject)=>{timeout=setTimeout(()=>reject(new Error('automatic initial collection did not complete')),10000);})]);
    const report=service.report({from:0,to:2000});assert.equal(report.total.output,10);assert.equal(report.unknownAttributionEvents,1);assert.ok(report.collectedAt);assert.equal(report.partial,true);
    const ledger=new UsageLedger(directory);try{assert.ok(Number(ledger.db.prepare('SELECT COUNT(*) AS count FROM sources').get()!.count)>0);}finally{ledger.close();}
  }finally{clearTimeout(timeout);await service.close();}
});

test('missing default history is never created and a redirected default directory is excluded', t => {
  const home = temporary(t), problems: string[] = [];
  assert.deepEqual(analyticsSources(home, [], () => { throw new Error('unexpected account'); }, problems), []);
  assert.deepEqual(problems, []); assert.equal(existsSync(join(home, '.claude')), false); assert.equal(existsSync(join(home, '.codex')), false);
  const foreign = join(home, 'foreign'); mkdirSync(foreign); writeFileSync(join(foreign, 'preserved'), 'unchanged');
  symlinkSync(foreign, join(home, '.claude'));
  assert.deepEqual(analyticsSources(home, [], () => { throw new Error('unexpected account'); }, problems), []);
  assert.equal(problems.length, 1); assert.match(problems[0], /원래 Claude Code/);
  assert.equal(readFileSync(join(foreign, 'preserved'), 'utf8'), 'unchanged');
});

test('running app work is collected before a large historical backlog within the same byte and file budget', t => {
  const home=temporary(t),a=account(home),directory=join(home,'.swapdesk'),past=join(home,'.claude','projects','past'),current=join(a.directory,'projects','current');
  mkdirSync(directory);mkdirSync(past,{recursive:true});mkdirSync(current,{recursive:true});
  const native=randomUUID(),ledger=new UsageLedger(directory);
  ledger.start({id:randomUUID(),provider:'claude',nativeId:native,cwd:'/owned/current',startedAt:1000},a,0);ledger.close();
  const body=JSON.stringify({type:'user',message:'private past content '.repeat(25000)})+'\n';
  for(let i=0;i<20;i++)writeFileSync(join(past,`${i}.jsonl`),body);
  writeFileSync(join(current,`${native}.jsonl`),JSON.stringify({type:'assistant',sessionId:native,cwd:'/owned/current',timestamp:new Date(1500).toISOString(),message:{id:'current-request',usage:{input_tokens:100,output_tokens:10}}})+'\n');
  const sources=analyticsSources(home,[a],value=>directoryIdentity(value.directory),[]).reverse();
  const result=collectUsage(directory,sources,1024*1024);assert.ok(result.bytes<=1024*1024);assert.ok(result.processed<=128);
  const fresh=new UsageLedger(directory);
  try {assert.equal(fresh.events({from:0,to:2000})[0].accountId,a.id);assert.equal(fresh.events({from:0,to:2000})[0].output,10);assert.ok(Number(fresh.db.prepare('SELECT COUNT(*) AS count FROM sources').get()!.count)>0);assert.equal(fresh.metadata('partial'),'true');}
  finally{fresh.close();}
});

test('verified shared default and profiles retain a single read cursor across representative removal', t=>{
  const home=temporary(t),directory=join(home,'ledger'),shared=join(home,'workspace'),folder=join(shared,'projects','p');
  const a=account(home),b=account(home);a.directory=join(home,'.claude');mkdirSync(a.directory);mkdirSync(directory);mkdirSync(folder,{recursive:true});
  symlinkSync(join(shared,'projects'),join(a.directory,'projects'));
  const path=join(folder,'one.jsonl');
  writeFileSync(path,JSON.stringify({type:'assistant',sessionId:randomUUID(),cwd:'/project',timestamp:new Date(1000).toISOString(),message:{id:'req',usage:{input_tokens:3,output_tokens:1}}})+'\n');
  const problems:string[]=[],verify=()=>directoryIdentity(shared),sources=analyticsSources(home,[a,b],verify,problems);
  assert.equal(sources.length,1);assert.deepEqual(problems,[]);
  const legacy={...sources[0],id:b.id};assert.ok(collectUsage(directory,[legacy]).bytes>0);
  const first=collectUsage(directory,sources);assert.equal(first.bytes,0);assert.equal(first.loss,false);
  const remaining=analyticsSources(home,[a],verify,problems);assert.equal(remaining[0].id,sources[0].id);
  assert.equal(collectUsage(directory,remaining).bytes,0);
  const ledger=new UsageLedger(directory);try{assert.equal(ledger.events({from:0,to:2000}).length,1);}finally{ledger.close();}
});
