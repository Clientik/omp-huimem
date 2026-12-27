import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { SESSION_ID } from '../memory/native-links';
import { guardScopePath } from '../memory/scopes';
import { idle, journals, pack, receive, type Journal } from './journals';
import { generation, receiveSnapshot, snapshot } from '../memory/transfer';
import { readPrivate, verifyPermission, writePrivate, type Pair } from './profile';
import { Wire, codeOf } from './wire';

type Inventory={memory:string;base?:string;journals:Journal[]};
type Move={send:boolean;item?:Journal;previous?:Journal};
const SHA=/^[a-f0-9]{64}$/;
const valid=(hash:unknown)=>typeof hash==='string' && SHA.test(hash);
function inventory(x:Inventory){
  if(!valid(x?.memory) || x.base!==undefined && !valid(x.base) || !Array.isArray(x.journals)) throw new Error('SYNC_PROTOCOL');
  const map=new Map<string,Journal>();
  for(const item of x.journals){
    if(typeof item?.id!=='string' || !SESSION_ID.test(item.id) || map.has(item.id) || !valid(item.hash) || !Number.isSafeInteger(item.count) || item.count<0)
      throw new Error('SYNC_PROTOCOL');
    map.set(item.id,item);
  }
  return map;
}

// Both ends independently derive the same ordered work list. The peer cannot
// request an arbitrary file. A torn acknowledgement heals only on equal images.
export function plan(local:Inventory,peer:Inventory){
  const a=inventory(local),b=inventory(peer),moves:Move[]=[];
  if(local.memory!==peer.memory){
    if(!local.base || !peer.base) throw new Error('SYNC_INITIAL');
    if(local.base!==peer.base || local.base!==local.memory && local.base!==peer.memory) throw new Error('SYNC_CONFLICT');
  }
  for(const id of [...new Set([...a.keys(),...b.keys()])].sort()){
    const here=a.get(id),there=b.get(id);
    if(here && there){
      if(here.hash===there.hash && here.count===there.count) continue;
      if(here.count===there.count || here.hash===there.hash) throw new Error('SESSION_CONFLICT');
    }
    const send=!there || !!here && here.count>there.count;
    moves.push({send,item:send?here:there,previous:send?there:here});
  }
  // Never publish database links until the closed journals have landed.
  if(local.memory!==peer.memory) moves.push({send:local.memory!==local.base});
  return moves;
}

async function handshake(wire:Wire,value:unknown,first:boolean){
  if(first) await wire.send(value);
  const reply=await wire.read();
  if(!first) await wire.send(value);
  return reply;
}
async function synchronize(pair:Pair,wire:Wire){
  const {root,dir,id}=pair,first=!!pair.host;
  verifyPermission(pair);
  await idle(pair);
  const hello=await handshake(wire,{protocol:1,id},first);
  if(hello?.protocol!==1 || hello.id!==id) throw new Error('SYNC_PAIR');
  const baseline=join(dir,'common.json'),last=readPrivate<Inventory>(baseline,4*1024*1024);
  const here={memory:generation(root),base:last?.memory,journals:await journals(pair)};
  if(last){
    const current=inventory(here);
    for(const entry of inventory(last).values()) if(!current.has(entry.id)) throw new Error('SESSION_MISSING');
  }
  const there:Inventory=await handshake(wire,here,first);
  const moves=plan(here,there);
  const work=moves.length?mkdtempSync(join(dir,'exchange-')):'';
  try {
    for(const {item,send,previous} of moves){
      const file=join(work,item?'closed.tar':'transfer.huimem');
      verifyPermission(pair);await idle(pair);
      if(send){
        if(item) await pack(pair,item,file);else snapshot(root,file,here.memory);
        verifyPermission(pair);
        await wire.sendFile(file);
        if(await wire.read()!=='installed') throw new Error('SYNC_PROTOCOL');
      } else {
        await wire.receiveFile(file);
        await idle(pair);verifyPermission(pair);
        if(item) await receive(pair,item,file,previous);
        else receiveSnapshot(root,file,here.memory,there.memory,join(dir,'backups'));
        await wire.send('installed');
      }
      rmSync(file);
    }
    const final=moves.length?{memory:generation(root),journals:await journals(pair)}:{memory:here.memory,journals:here.journals};
    if(moves.length){
      await idle(pair);verifyPermission(pair);
      const other=await handshake(wire,final,first);
      if(plan(final,other).length) throw new Error('SYNC_CHANGED');
    }
    if(await handshake(wire,'checked',first)!=='checked') throw new Error('SYNC_PROTOCOL');
    if(!last || last.memory!==final.memory || moves.length || JSON.stringify(last.journals)!==JSON.stringify(final.journals)) writePrivate(baseline,final);
    return {memory:final.memory,sessions:final.journals.length,moved:moves.length};
  } finally {if(work) rmSync(work,{recursive:true,force:true});}
}

export async function exchange(pair:Pair,wire:Wire){
  // A process-owned exclusion lock, not a second store. Kernel releases it
  // even when a scheduled job is interrupted or both machines reboot.
  const mutex=new Database(guardScopePath(join(pair.dir,'worker.lock')),{create:true});
  try {
    try {mutex.exec('BEGIN EXCLUSIVE');}catch{throw new Error('SYNC_BUSY');}
    return await synchronize(pair,wire);
  } catch(error){
    await wire.send({error:codeOf(error)}).catch(()=>{});
    throw error;
  } finally {mutex.close();}
}
