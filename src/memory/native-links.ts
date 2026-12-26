import { createHash } from 'node:crypto';

// Use the same raster allowlist for the system viewer and model output.
export function imageType(bytes:Uint8Array) {
  const b=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  if(b.toString('hex',0,8)==='89504e470d0a1a0a') return 'image/png';
  if(b.toString('hex',0,3)==='ffd8ff') return 'image/jpeg';
  if(/^GIF8[79]a$/.test(b.toString('latin1',0,6))) return 'image/gif';
  if(b.toString('latin1',0,4)==='RIFF' && b.toString('latin1',8,12)==='WEBP') return 'image/webp';
}

// A native address is navigation, never evidence. No path, URL, payload or
// attachment name is persisted or taken from a tool argument.
export type NativeLink={session:string;entry:string;files:string[]};
export const SESSION_ID=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
export const ENTRY_ID=/^[a-zA-Z0-9._:-]{1,128}$/;
export const LINK_PREFIX='native.v1:';
export const textOf=(content:any):string=>typeof content==='string'?content:
  Array.isArray(content)?content.filter(x=>x?.type==='text').map(x=>x.text).join('\n'):'';

export function parseLink(value:string):NativeLink {
  let link;
  try {link=JSON.parse(value);} catch {throw new Error('SESSION_LINK');}
  if(typeof link?.session!=='string' || !SESSION_ID.test(link.session) || typeof link.entry!=='string' || !ENTRY_ID.test(link.entry)
    || !Array.isArray(link.files) || link.files.some((x:unknown)=>typeof x!=='string'||(x!==''&&!/^[0-9a-f]{64}$/.test(x))))
    throw new Error('SESSION_LINK');
  return link;
}

export function attachments(message:any) {
  const parts:any[]=Array.isArray(message.content)?message.content.filter((p:any)=>
    ['image','audio','file','document','video','image_url','audio_url'].includes(p?.type)):[];
  if(Array.isArray(message.images)) parts.push(...message.images);
  return parts.map(part=>{
    const kind=String(part?.type??'image').replace(/_url$/,'');
    const data=part?.data??part?.image_url?.url??part?.image_url??part?.audio_url?.url??part?.audio_url;
    const ref=typeof data==='string'?/^blob:sha256:([a-f0-9]{64})$/.exec(data)?.[1]:undefined;
    const url=typeof data==='string'?/^data:([\w.+-]+\/[\w.+-]+);base64,/.exec(data):null;
    const type=part?.mimeType??url?.[1];
    const mime=typeof type==='string' && /^[\w.+-]+\/[\w.+-]+$/.test(type)?type.toLowerCase():'application/octet-stream';
    // Never follow a path or fetch a URL carried by a transcript.
    const body=typeof data==='string'&&!ref?data.slice(url?.[0].length??0):'';
    const inline=body && body.length%4!==1 && /^[A-Za-z0-9+/]+={0,2}$/.test(body)?body:undefined;
    const hash=ref??(inline?createHash('sha256').update(inline,'base64').digest('hex'):'');
    return {kind,mime,hash,inline};
  });
}

export function sourceMessage(entry:any) {
  const m=entry?.message;
  if(entry?.type==='message' && typeof entry.id==='string' && ENTRY_ID.test(entry.id) &&
    (m?.role==='user' || m?.role==='assistant') && !m.synthetic && m.attribution!=='agent') return m;
}

export function nativeLink(session:string,entry:any):NativeLink|undefined {
  const message=sourceMessage(entry);
  if(!message || !SESSION_ID.test(session)) return;
  return {session,entry:entry.id,files:attachments(message).map(f=>f.hash)};
}

// OMP can deliver context/message_end before appending that message. Keep
// fingerprints only until the host publishes its address, never the payload.
export type PendingLink={session:string;after?:string;role:string;timestamp:number;textHash:string;files:string[]};
const textHash=(text:string)=>createHash('sha256').update(text).digest('hex');
function match(entry:any,pin:PendingLink):NativeLink|undefined {
  const m=sourceMessage(entry);
  if(!m || m.role!==pin.role || m.timestamp!==pin.timestamp || textHash(textOf(m.content))!==pin.textHash) return;
  const link=nativeLink(pin.session,entry)!;
  if(link.files.length===pin.files.length && link.files.every((hash,i)=>hash===pin.files[i])) return link;
}

export function observedLink(manager:any,observed:any,role:string,text:string):NativeLink|PendingLink|undefined {
  if(!observed || observed.role!==role || observed.synthetic || observed.attribution==='agent' ||
     !manager?.getSessionFile?.() || !manager.getLeafEntry) return;
  const session=manager.getSessionId?.();
  if(!SESSION_ID.test(session)) return;
  const entry=manager.getLeafEntry();
  if(sourceMessage(entry)===observed) return nativeLink(session,entry);
  if(!Number.isFinite(observed.timestamp)) return;
  const pin={session,after:entry?.id,role,timestamp:observed.timestamp,textHash:textHash(text),files:attachments(observed).map(f=>f.hash)};
  return match(entry,pin)??pin;
}

export function appendedLink(manager:any,pin:PendingLink) {
  if(!manager?.getSessionFile?.() || manager.getSessionId?.()!==pin.session) return;
  const leaf=manager.getLeafEntry();
  // Only entries appended since the previous event, including an assistant
  // message already followed by a tool result. Never look up by caption.
  for(let entry=leaf;entry && entry.id!==pin.after;entry=entry.parentId && manager.getEntry?.(entry.parentId)) {
    const link=match(entry,pin);
    if(link) return link;
  }
  pin.after=leaf?.id;
}
