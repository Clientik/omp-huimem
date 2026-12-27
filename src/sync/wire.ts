import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, linkSync, lstatSync, unlinkSync } from 'node:fs';
import { open } from 'node:fs/promises';
import type { Readable, Writable } from 'node:stream';

// One SSH channel. No filenames or command arguments come from the peer.
const MAX_CONTROL=4*1024*1024, MAX_FILE=8*1024**3;
export const codeOf=(error:unknown)=>error instanceof Error && error.message.match(/^[A-Z][A-Z_0-9]{1,63}\b/)?.[0] || 'SYNC_ERROR';
export class Wire {
  private readonly reader:AsyncIterator<Buffer>;
  private tail:Buffer=Buffer.alloc(0);
  constructor(input:Readable,private output:Writable){this.reader=input[Symbol.asyncIterator]();}
  private async take(limit:number){
    while(!this.tail.length){
      const next=await this.reader.next();
      if(next.done) throw new Error('SYNC_TRUNCATED');
      this.tail=next.value;
    }
    const chunk=this.tail.subarray(0,limit);
    this.tail=this.tail.subarray(chunk.length);
    return chunk;
  }
  private async bytes(count:number){
    const result=Buffer.allocUnsafe(count);
    for(let offset=0;offset<count;) offset+=(await this.take(count-offset)).copy(result,offset);
    return result;
  }
  private write(chunk:Buffer){
    return new Promise<void>((resolve,reject)=>this.output.write(chunk,error=>error?reject(error):resolve()));
  }
  async send(value:unknown){
    const body=Buffer.from(JSON.stringify(value));
    if(body.length>MAX_CONTROL) throw new Error('SYNC_LIMIT');
    const header=Buffer.allocUnsafe(4);header.writeUInt32BE(body.length);
    await this.write(header);await this.write(body);
  }
  async read(){
    const n=(await this.bytes(4)).readUInt32BE();
    if(n===0 || n>MAX_CONTROL) throw new Error('SYNC_PROTOCOL');
    const data=JSON.parse((await this.bytes(n)).toString());
    if(typeof data?.error==='string' && /^[A-Z][A-Z_0-9]{1,63}$/.test(data.error)) throw new Error(data.error);
    return data;
  }
  async sendFile(path:string){
    const size=lstatSync(path).size;
    if(!size || size>MAX_FILE) throw new Error('SYNC_LIMIT');
    const hash=createHash('sha256');
    await this.send({bytes:size});
    let sent=0;
    for await(const chunk of createReadStream(path,{highWaterMark:256*1024})){
      sent+=chunk.length;
      if(sent>size) throw new Error('SYNC_CHANGED');
      hash.update(chunk);await this.write(chunk);
    }
    if(sent!==size) throw new Error('SYNC_CHANGED');
    await this.send({sha256:hash.digest('hex')});
  }
  async receiveFile(path:string){
    const n=(await this.read())?.bytes;
    if(!Number.isSafeInteger(n) || n<1 || n>MAX_FILE) throw new Error('SYNC_LIMIT');
    const tmp=path+'.'+randomUUID(),hash=createHash('sha256');
    const f=await open(tmp,'wx',0o600);
    try {
      try {
        for(let left=n;left>0;){
          const chunk=await this.take(left);
          hash.update(chunk);left-=chunk.length;await f.writeFile(chunk);
        }
        if((await this.read())?.sha256!==hash.digest('hex') || (await f.stat()).size!==n) throw new Error('SYNC_CHECKSUM');
        await f.sync();
      } finally {await f.close();}
      linkSync(tmp,path);
    } finally {unlinkSync(tmp);}
  }
}
