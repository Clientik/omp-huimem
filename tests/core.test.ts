import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync, renameSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MemoryStore, architectureCheck } from '../src/memory/core';

// ЗАМЕРЕНО дважды, 2026-10-19: правка канонических документов помечала STALE и записи, чей
// источник — сообщение пользователя, а оно неизменяемо; ответом было пересохранение с тем же
// текстом (10 записей в HUICAD, 4 на тестовом проекте). Теперь такую запись документ не трогает,
// а подмену самого сообщения ловит doctor и op=evidence.
test('a canonical file change leaves a record quoting a message alone', () => withStore((s,dir) => {
  writeFileSync(join(dir,'.memory/MEMORY.md'),'Provider: Stripe');
  s.commit('a',[fact(s)],'saved');
  expect(s.current('payments')?.freshness).not.toBe('STALE');
  writeFileSync(join(dir,'.memory/MEMORY.md'),'Provider: YooKassa');
  expect(s.current('payments')?.freshness).not.toBe('STALE');
  // Слово STALE есть в шапке блока как часть правила, поэтому проверяется сама строка записи.
  expect(s.recall('Платежи').split('\n').find(l => l.startsWith('{'))).toContain('source unchanged');
  // Сообщение, на которое запись ссылается, по-прежнему проверяется само по себе.
  expect((s.verifyRecord('payments') as any).match).toBe(true);
}));

const withStore = (fn: (s: MemoryStore, dir: string) => void) => {
  const dir = mkdtempSync(join(import.meta.dir, 'memory-test-'));
  const s = new MemoryStore(dir);
  try { fn(s, dir); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};
const fact = (s: MemoryStore, text = 'Платежи: Stripe', version = 0) => {
  const episode = s.capture('s', 'user', text);
  return { id: 'payments', kind: 'fact', text, status: 'active', expectedVersion: version,
    source: { episode, quote: text } };
};

test('form-specific capture can preserve identical answers while ordinary retries remain deduplicated',()=>withStore(s=>{
  const first=s.capture('a','user','{"choice":"yes"}');
  expect(s.capture('a','user','{"choice":"yes"}')).toBe(first);
  const next=s.capture('a','user','{"choice":"yes"}',{deduplicate:false});
  expect(next).not.toBe(first);
  expect(s.episode(next).text).toBe('{"choice":"yes"}');
  expect(s.episode(first).text).toBe('{"choice":"yes"}');
}));

test('file facts ignore unrelated ADR and task edits but track source and global policy',()=>withStore((s,dir)=>{
  writeFileSync(join(dir,'app.ts'),'const db="sqlite";');
  const c={id:'db',kind:'fact',status:'active',text:'Uses sqlite',expectedVersion:0,source:s.fileSource('app.ts','sqlite')};
  s.commit('a',[c],'saved');
  mkdirSync(join(dir,'.memory/adr'));
  writeFileSync(join(dir,'.memory/adr/other.md'),'Unrelated choice');
  writeFileSync(join(dir,'.memory/todo.json'),'[]');
  expect(s.current('db')?.freshness).not.toBe('STALE');
  expect(s.recall('db')).not.toContain('STALE: recheck');
  writeFileSync(join(dir,'.memory/architecture.json'),'{"configured":false}');
  expect(s.current('db')?.freshness).toBe('STALE');
  s.commit('b',[{...c,expectedVersion:1}],'rechecked');
  writeFileSync(join(dir,'app.ts'),'const db="postgres";');
  expect(s.current('db')?.freshness).toBe('STALE');
}));

test('legacy file facts keep conservative invalidation until explicitly revised',()=>withStore((s,dir)=>{
  writeFileSync(join(dir,'app.ts'),'sqlite');
  s.commit('a',[{id:'db',kind:'fact',status:'active',text:'sqlite',expectedVersion:0,source:s.fileSource('app.ts','sqlite')}],'saved');
  const row=s.db.query('SELECT data FROM versions WHERE id=?').get('db') as any;
  const old=JSON.parse(row.data); delete old.sourcePolicyHash;
  s.db.query('UPDATE versions SET data=? WHERE id=?').run(JSON.stringify(old),'db');
  writeFileSync(join(dir,'.memory/todo.json'),'[]');
  expect(s.current('db')?.freshness).toBe('STALE');
  expect(s.recall('db')).toContain('STALE: recheck');
}));

test('file freshness survives reopening and detects a deleted source',()=>withStore((s,dir)=>{
  writeFileSync(join(dir,'app.ts'),'sqlite');
  s.commit('a',[{id:'db',kind:'fact',status:'active',text:'sqlite',expectedVersion:0,source:s.fileSource('app.ts','sqlite'),sourcePolicyHash:'forged'}],'saved');
  expect(s.current('db')?.sourcePolicyHash).not.toBe('forged');
  s.close();
  const reopened=new MemoryStore(dir);
  try {
    writeFileSync(join(dir,'.memory/todo.json'),'[]');
    expect(reopened.current('db')?.freshness).not.toBe('STALE');
    rmSync(join(dir,'app.ts'));
    expect(reopened.current('db')?.freshness).toBe('STALE');
    expect(reopened.recall('db')).toContain('STALE: recheck');
  } finally { reopened.close(); }
}));

test('context receipts track complete registry rows after final truncation, not canonical lookalikes',()=>withStore(s=>{
  const fake='{"id":"fake","version":99,"kind":"decision"}\n';
  const row='{"id":"payments","version":2,"kind":"decision"}\n';
  const content=fake+row+'{"id":"cut';
  s.recordContext('run:1',content,fake.length,true);
  const receipt=s.lastContext();
  expect(receipt.records).toEqual([{id:'payments',version:2}]);
  expect(receipt.characters).toBe(content.length);
  expect(receipt.truncated).toBe(true);
  expect(receipt.hash).toHaveLength(64);
  expect(JSON.stringify(receipt)).not.toContain('fake');
}));

// ЗАМЕРЕНО 2026-10-17 на живом HUICAD: четыре подагента за 385 секунд сделали 100 вставок
// блока и вытеснили из журнала всю историю главного агента. Место делится по агентам.
test('context receipts deduplicate identical blocks and leave room for every agent',()=>withStore(s=>{
  for(let i=0;i<105;i++) s.recordContext('main:'+i,'block '+i,0,false);
  s.recordContext('main:104','block 104',0,false);
  expect((s.db.query('SELECT COUNT(*) n FROM context_receipts').get() as any).n).toBe(25);
  expect(s.lastContext().run).toBe('main:104');
  // Веер подагентов не стирает след главного: у каждого своя доля.
  for(const agent of ['sub-a','sub-b','sub-c','sub-d'])
    for(let i=0;i<60;i++) s.recordContext(agent+':'+i,'block '+agent+i,0,false);
  const left=(run:string)=>(s.db.query("SELECT COUNT(*) n FROM context_receipts WHERE run LIKE ?").get(run+':%') as any).n;
  expect(left('main')).toBe(25);
  for(const agent of ['sub-a','sub-b','sub-c','sub-d']) expect(left(agent)).toBe(25);
  expect((s.db.query('SELECT COUNT(*) n FROM context_receipts').get() as any).n).toBeLessThanOrEqual(400);
}));
// Журнал событий переживает то, что стирает журнал вставок: только по нему и можно проверить,
// дошло ли однократное уведомление до модели.
test('events survive a fan-out that wipes the context log',()=>withStore(s=>{
  s.recordEvent('main:1','upgrade-delivered','0.6.6 -> 0.6.7');
  for(const agent of ['sub-a','sub-b','sub-c','sub-d'])
    for(let i=0;i<60;i++) s.recordContext(agent+':'+i,'block '+agent+i,0,false);
  const events=s.events(50);
  expect(events[0]).toMatchObject({kind:'upgrade-delivered',detail:'0.6.6 -> 0.6.7'});
  for(let i=0;i<520;i++) s.recordEvent('main:'+i,'checkpoint-missing');
  expect((s.db.query('SELECT COUNT(*) n FROM events').get() as any).n).toBe(500);
}));
test('recall distinguishes accepted evidence from an unsupported decision interpretation', () => withStore(s => {
  const quote = 'Use 7 retries. Gateway window is 19 minutes.';
  const episode = s.capture('s', 'user', quote);
  s.commit('r', [{ id: 'retries', kind: 'decision', status: 'accepted', expectedVersion: 0,
    text: 'More than 7 retries would trigger deduplication.', rationale: 'Gateway window is 19 minutes.',
    source: { episode, quote } }], 'saved');
  const record = s.recall('retries').split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l))[0];
  expect(record.source.quote).toBe(quote);
  expect(record.text).toBeUndefined();
  expect(record.interpretation).toBeUndefined();
  expect(record.sourceRole).toBe('user');
  expect(s.current('retries')?.text).toBe('More than 7 retries would trigger deduplication.');
  expect(s.recall('retries')).not.toContain('would trigger');
}));
test('ADR prose stays inspectable but never reaches the block by itself',()=>withStore((s,dir)=>{
  mkdirSync(join(dir,'.memory/adr'));
  const path=join(dir,'.memory/adr/0001-retries.md');
  writeFileSync(path,'Accepted: unsupported explanation');
  const before=s.authority();
  expect(before.listing).toContain('.memory/adr/0001-retries.md');
  expect(before.listing).not.toContain('unsupported explanation');
  writeFileSync(path,'Accepted: different explanation');
  expect(s.authority().hash).not.toBe(before.hash);
  expect(readFileSync(path,'utf8')).toContain('different explanation');
}));
test('restart retains records and checkpoints', () => withStore((s, dir) => {
  s.commit('run', [fact(s)], 'next: test'); s.close();
  const reopened = new MemoryStore(dir);
  expect(reopened.current('payments')?.version).toBe(1);
  expect(reopened.checkpoint('run')?.summary).toBe('next: test'); reopened.close();
}));
test('correction supersedes old value but preserves history', () => withStore(s => {
  s.commit('a', [fact(s)], 'saved'); s.commit('b', [fact(s, 'Платежи: YooKassa', 1)], 'changed');
  expect(s.recall('Платежи')).toContain('YooKassa');
  expect(s.recall('Платежи')).not.toContain('Stripe'); expect(s.history('payments').length).toBe(2);
}));
// pi-hermes-memory bb58c12e (25.10.2026) запрещает замену, дающую дубль соседней записи. Здесь
// записи несут разные основания, поэтому дубль не отклоняется, а называется: тот же kind и
// нормализованный текст у другой не retired записи.
test('records repeating another current record text are named, retired and other kinds are not', () => withStore(s => {
  s.commit('a', [fact(s)], 'saved');
  const copy = { ...fact(s, 'Платежи:   STRIPE '), id: 'billing' };
  const other = { ...fact(s), id: 'payments-question', kind: 'question', status: 'open' };
  s.commit('b', [copy, other], 'copies');
  expect(s.sameTextRecords(['billing', 'payments-question', 'missing'])).toEqual([
    { id: 'billing', version: 1, matches: [{ id: 'payments', version: 1, status: 'active' }] }]);
  s.commit('c', [{ ...fact(s, 'Платежи: Stripe', 1), status: 'retired' }], 'retired');
  expect(s.sameTextRecords(['billing'])).toEqual([]);
}));
// @vshulcz/pi-deja (pi.dev, октябрь 2026) напоминает о прошлой работе в момент чтения или правки
// файла. Здесь — только навигация: какие записи ссылаются на файл как источник или зависимость.
test('records citing a file are found by its source or dependency path, retired ones are not', () => withStore((s, dir) => {
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src/retry.ts'), 'export const RETRIES = 7;');
  writeFileSync(join(dir, 'src/other.ts'), 'export const OTHER = 1;');
  const episode = s.capture('s', 'user', 'Keep seven retries.');
  s.commit('a', [
    { id: 'retries', kind: 'fact', status: 'active', text: 'Seven retries', expectedVersion: 0, source: s.fileSource('./src/retry.ts', 'RETRIES = 7') },
    { id: 'policy', kind: 'fact', status: 'active', text: 'Keep seven retries', expectedVersion: 0, source: { episode, quote: 'Keep seven retries.' }, dependsOn: [{ path: 'src/retry.ts' }] },
    { id: 'old', kind: 'fact', status: 'retired', text: 'Old', expectedVersion: 0, source: s.fileSource('src/retry.ts', 'RETRIES') },
  ], 'saved');
  expect(s.recordsForPath('src\\retry.ts')).toEqual([
    { id: 'policy', version: 1, kind: 'fact', status: 'active', via: 'dependsOn', stale: false },
    { id: 'retries', version: 1, kind: 'fact', status: 'active', via: 'source', stale: false }]);
  writeFileSync(join(dir, 'src/retry.ts'), 'export const RETRIES = 3;');
  expect(s.recordsForPath(join(dir, 'src/retry.ts')).map(r => [r.id, r.stale])).toEqual([['policy', true], ['retries', true]]);
  expect(s.recordsForPath('src/other.ts')).toEqual([]);
  expect(s.recordsForPath('../outside.ts')).toEqual([]);
}));
test('stale concurrent update rolls back complete batch', () => withStore((s, dir) => {
  const other = new MemoryStore(dir); const a = fact(s); s.commit('a', [a], 'first');
  expect(() => other.commit('b', [{ ...a, id: 'new' }, { ...a, text: a.text + ' (иначе)' }], 'conflict')).toThrow('VERSION_CONFLICT');
  expect(other.current('new')).toBeNull(); expect(other.checkpoint('b')).toBeNull(); other.close();
}));
test('invented evidence and assistant acceptance rejected', () => withStore(s => {
  const a = fact(s); expect(() => s.commit('x', [{ ...a, source: { ...a.source, quote: 'Kafka' } }], 'bad')).toThrow('SOURCE');
  const episode = s.capture('s', 'assistant', 'Use Kafka');
  expect(() => s.commit('x', [{ ...a, kind: 'decision', status: 'accepted', rationale: 'fast', source: { episode, quote: 'Use Kafka' } }], 'bad')).toThrow('USER_SOURCE');
}));
test('file evidence becomes stale on change and blocks unsupported hash', () => withStore((s, dir) => {
  writeFileSync(join(dir, 'app.ts'), 'export const db = "sqlite";');
  const source = s.fileSource('app.ts', 'sqlite');
  s.commit('a', [{ id: 'db', kind: 'fact', status: 'active', text: 'Uses sqlite', expectedVersion: 0, source }], 'saved');
  writeFileSync(join(dir, 'app.ts'), 'export const db = "postgres";');
  expect(s.recall('db')).toContain('STALE');
  expect(() => s.commit('b', [{ id: 'db2', kind: 'fact', status: 'active', text: 'Uses sqlite', expectedVersion: 0, source }], 'bad')).toThrow('SOURCE');
}));
test('read-only failure has no successful checkpoint', () => withStore(s => {
  const a = fact(s); s.db.exec('PRAGMA query_only = ON');
  expect(() => s.commit('bad', [a], 'saved')).toThrow(); expect(s.checkpoint('bad')).toBeNull();
}));
test('closed database can move with project', () => withStore((s, dir) => {
  s.commit('a', [fact(s)], 'saved'); s.close();
  const moved = dir + '-moved'; renameSync(dir, moved);
  try { const next = new MemoryStore(moved); expect(next.current('payments')?.version).toBe(1); next.close(); }
  finally { renameSync(moved, dir); }
}));
test('architecture violations are checked against actual files', () => withStore((_s, dir) => {
  mkdirSync(join(dir, 'src')); writeFileSync(join(dir, 'src/ui.ts'), 'import db from "server/db";');
  const policy = { configured: true, rules: [{ id: 'ui-no-db', files: ['src/ui.ts'], forbidden: 'server/db', reason: 'UI uses API' }] };
  expect(architectureCheck(dir, policy).ok).toBe(false);
  writeFileSync(join(dir, 'src/ui.ts'), 'import api from "client/api";');
  expect(architectureCheck(dir, policy).ok).toBe(true);
  expect(architectureCheck(dir, { configured: false, rules: [] }).configured).toBe(false);
}));
test('bounded recall, literal Russian retrieval, path traversal rejection', () => withStore(s => {
  s.commit('a', [fact(s, 'Причина отказа: задержка очереди')], 'done');
  expect(s.recall('причина')).toContain('задержка'); expect(s.recall('причина', 100).length).toBeLessThanOrEqual(100);
  expect(() => s.fileSource('../outside.txt', 'secret')).toThrow('PATH');
}));
test('accepted decision rationale must actually occur in its evidence', () => withStore(s => {
  const episode = s.capture('s', 'user', 'Use Postgres. Reason: transactions.');
  const d = { id:'db-decision',kind:'decision',status:'accepted',text:'Use Postgres',expectedVersion:0,
    rationale:'transactions',source:{episode,quote:'Use Postgres. Reason: transactions.'} };
  s.commit('a',[d],'saved');
  expect(() => s.commit('b',[{...d,id:'invented',rationale:'because MongoDB is slow'}],'bad')).toThrow('RATIONALE_SOURCE');
}));
test('direct ID recall also signals changed file', () => withStore((s,dir) => {
  writeFileSync(join(dir,'src.txt'),'old'); const source = s.fileSource('src.txt','old');
  s.commit('a',[{id:'source',kind:'fact',status:'active',text:'old',expectedVersion:0,source}],'saved');
  writeFileSync(join(dir,'src.txt'),'new'); expect(s.current('source')?.freshness).toBe('STALE');
}));

test.each([
  ['GitHub classic','ghp_'+'A'.repeat(36)],
  ['GitHub fine-grained','github_pat_'+'A'.repeat(60)],
  ['Slack','xoxb-'+'1'.repeat(12)+'-'+'2'.repeat(12)+'-'+'a'.repeat(24)],
  ['AWS access credential','AKIA'+'A'.repeat(16)],
  ['Telegram bot','123456789:'+'A'.repeat(34)+'-'],
  ['Telegram API URL','https://api.telegram.org/bot123456789:'+'A'.repeat(34)+'_/getMe'],
  ['private key','-----BEGIN PRIVATE KEY-----\n'+'A'.repeat(64)+'\n-----END PRIVATE KEY-----'],
])('capture redacts a %s value before it can become original evidence',(_name,credential)=>withStore(s=>{
  const id=s.capture('source','user',`Before ${credential} After`);
  const expected=_name==='Telegram API URL'
    ? 'Before https://api.telegram.org/[REDACTED]/getMe After' : 'Before [REDACTED] After';
  expect(s.episode(id).text).toBe(expected);
  expect(s.capture('retried','user',`Before ${credential} After`)).toBe(id);
  expect(s.episodes('',{id}).text).toBe(expected);
}));

test('credential filtering preserves ordinary environment names, security advice and Unicode',()=>withStore(s=>{
  const original='Configure DATABASE_URL locally. Do not run cat .env in shared logs. Family: 👨‍👩‍👧‍👦. Режим офлайн. Telegram bot ID 123456789; local port 127001:8080.';
  const id=s.capture('source','user',original);
  expect(s.episode(id).text).toBe(original);
}));

test('credential URLs hide the password without losing the non-secret host',()=>withStore(s=>{
  const id=s.capture('source','user','Database: postgres://app:very-private-password@localhost:5432/project');
  expect(s.episode(id).text).toBe('Database: postgres://app:[REDACTED]@localhost:5432/project');
}));

test('an incomplete private key paste does not persist its remaining body',()=>withStore(s=>{
  const id=s.capture('source','user','Before\n-----BEGIN OPENSSH PRIVATE KEY-----\n'+'A'.repeat(80));
  expect(s.episode(id).text).toBe('Before\n[REDACTED]');
}));

test.each(['ghp_'+'A'.repeat(36),'123456789:'+'A'.repeat(35)])('new record fields and file evidence cannot bypass credential filtering (%#)',credential=>withStore((s,dir)=>{
  const episode=s.capture('source','user','Use the local credential manager.');
  const change={id:'credential',kind:'fact',status:'active',text:credential,expectedVersion:0,source:{episode,quote:'Use the local credential manager.'}};
  expect(()=>s.commit('unsafe',[change],'Do not persist the credential.')).toThrow('SECRET_PATTERN');
  expect(s.current('credential')).toBe(null);
  writeFileSync(join(dir,'config.txt'),credential);
  expect(()=>s.fileSource('config.txt',credential)).toThrow('SOURCE');
}));

test('old originals stay intact but a new record cannot copy a credential-bearing quote',()=>withStore(s=>{
  const original='Legacy context. ghp_'+'A'.repeat(36);
  s.db.query('INSERT INTO episodes VALUES (?,?,?,?,?)').run('legacy-secret','old-writer','user',original,'2020-01-01T00:00:00.000Z');
  const change={id:'legacy-context',kind:'fact',status:'active',text:'Legacy context.',expectedVersion:0,source:{episode:'legacy-secret',quote:original}};
  expect(()=>s.commit('unsafe',[change],'Keep the original, not the credential.')).toThrow('SECRET_PATTERN');
  expect(s.episode('legacy-secret').text).toBe(original);
  s.commit('safe',[{...change,source:{episode:'legacy-secret',quote:'Legacy context.'}}],'Retain a non-secret exact excerpt.');
  expect(s.current('legacy-context')?.source.quote).toBe('Legacy context.');
  expect(s.episode('legacy-secret').text).toBe(original);
}));
