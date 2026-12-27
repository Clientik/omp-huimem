import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { exchange } from './exchange';
import { enroll, pairIds, readPair, report, verifyPermission, writePrivate, type Pair } from './profile';
import { Wire, codeOf } from './wire';

// A scheduler starts one finite process on the initiator. No network listener,
// hook in the model loop, or executable resolved from the checkout.
const agentDir=resolve(process.env.PI_CODING_AGENT_DIR || join(homedir(),'.omp','agent'));
const [action,id,...args]=process.argv.slice(2);
const serving=action==='serve';
const result=(data:unknown)=>{if(!serving) console.log(JSON.stringify(data));};

async function run(pair:Pair){
  if(!pair.host) throw new Error('SYNC_HOST');
  verifyPermission(pair);
  const ssh=Bun.which('ssh',{cwd:pair.dir});
  if(!ssh || !isAbsolute(ssh)) throw new Error('SYNC_SSH');
  const child=spawn(ssh,['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','ClearAllForwardings=yes',
    '-o','ForwardAgent=no','-o','ConnectTimeout=12','-o','ServerAliveInterval=20','-o','ServerAliveCountMax=3','--',pair.host,
    'cd "$HOME" && export PATH="$HOME/.local/bin:$HOME/bin:$PATH" && exec "$HOME/.omp/agent/huimem/bin/huimem-sync" serve '+pair.id],
    {cwd:pair.dir,windowsHide:true,stdio:['pipe','pipe','ignore']});
  const exit=new Promise<number|null>(resolve=>{child.once('error',()=>resolve(null));child.once('close',resolve);});
  child.stdin.on('error',()=>child.stdout.destroy());
  try {
    const synced=await exchange(pair,new Wire(child.stdout,child.stdin));
    child.stdin.end();
    if(await exit!==0) throw new Error('SYNC_SSH');
    return synced;
  } finally {if(child.exitCode===null) child.kill();}
}

async function attempt(pair:Pair){
  let code='OK';
  try {
    const summary=serving ? await exchange(pair,new Wire(process.stdin,process.stdout)) : await run(pair);
    result({id:pair.id,code,...summary});
  } catch(error){
    code=codeOf(error);throw error;
  } finally {
    const at=new Date().toISOString();
    if(code!=='SYNC_BUSY') writePrivate(join(pair.dir,'status.json'),{code,at,lastSuccess:code==='OK'?at:report(pair)?.lastSuccess});
  }
}

async function main(){
  if(serving){
    const pair=readPair(agentDir,id);
    if(pair.host) throw new Error('SYNC_HOST');
    process.stdout.on('error',()=>process.stdin.destroy());
    try {await attempt(pair);} finally {process.stdin.destroy();}
  } else if(action==='run'){
    for(const key of id?[id]:pairIds(agentDir)){
      try {
        const pair=readPair(agentDir,key);
        if(!id && (!pair.host || pair.paused)) continue;
        await attempt(pair);
      } catch(error){
        const code=codeOf(error);
        result({id:key,code});
        if(!['SYNC_BUSY','SESSION_BUSY','SYNC_PAUSED'].includes(code)) process.exitCode=1;
      }
    }
  } else if(action==='pair' && (args.length===2 || args.length===4) && args[1]==='--include-closed-sessions'){
    const project={root:resolve(id),sessionDir:resolve(args[0]),agentDir};
    const pair=enroll(project,args.length===4?{host:args[2],id:args[3]}:undefined);
    result({id:pair.id,host:pair.host});
  } else throw new Error('SYNC_USAGE');
}
try { await main(); }
catch(error){result({code:codeOf(error)});process.exitCode=1;}
