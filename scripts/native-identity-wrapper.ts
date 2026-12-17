import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Account } from '../shared/types';

export function nativeIdentityWrapper(root: string, native: { path: string; sha256: string }, accounts: Account[]) {
  if (!accounts.length || accounts.some(account => !account.identity)) throw new Error('Owned native fixtures require registered identities');
  const file = join(root, 'owned-native-identity.cjs');
  const identities = Object.fromEntries(accounts.map(account => [account.directory, { identity: account.identity, email: account.email }]));
  writeFileSync(file, `#!${process.execPath}
const fs=require('node:fs'),crypto=require('node:crypto'),args=process.argv.slice(2),binary=${JSON.stringify(native.path)};
if(fs.realpathSync(binary)!==binary||crypto.createHash('sha256').update(fs.readFileSync(binary)).digest('hex')!==${JSON.stringify(native.sha256)})throw Error('Selected native CLI changed');
const probeArgs=[['--version'],['--help'],['-h'],['app-server','--help'],['exec','--help'],['auth','login','--help'],['auth','status','--help'],['--no-daemon','--help']];
const probe=probeArgs.some(expected=>JSON.stringify(args)===JSON.stringify(expected));
const identity=${JSON.stringify(identities)}[process.env.CODEX_HOME||process.env.CLAUDE_CONFIG_DIR];
if(!probe&&!identity)throw Error('Native metadata fixture requires an owned account profile');
if(!probe&&args[0]==='auth'&&args[1]==='status'){console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',accountUuid:identity.identity,email:identity.email,subscriptionType:'max'}));process.exit(0);}
if(!probe&&args[0]==='app-server'){
 require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const request=JSON.parse(line);if(!Object.hasOwn(request,'id'))return;
  let result;
  if(request.method==='initialize')result={userAgent:'owned-offline-metadata'};
  else if(request.method==='account/read')result={account:{type:'chatgpt',accountId:identity.identity,email:identity.email,planType:'plus'}};
  else if(request.method==='account/rateLimits/read')result={rateLimits:{primary:null,secondary:null},rateLimitsByLimitId:null};
  else if(request.method==='model/list')result={data:[]};
  else{console.log(JSON.stringify({id:request.id,error:{code:-32601,message:'Owned metadata refuses '+request.method}}));return;}
  console.log(JSON.stringify({id:request.id,result}));
 });
}else{if(!process.execve)throw Error('Native fixture requires execve');process.execve(binary,[binary,...args],process.env);}
`, { mode: 0o700 });
  return file;
}
