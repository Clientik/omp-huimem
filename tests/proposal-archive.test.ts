import { test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '../src/memory/core';
import { writeSettings } from '../src/memory/settings';

const withStore = (fn: (s: MemoryStore, dir: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), 'proposal-archive-'));
  const s = new MemoryStore(dir);
  try { fn(s, dir); } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
};
const proposal = (s: MemoryStore, id: string, text = 'Use pnpm for installs') => {
  const episode = s.capture('s', 'user', text);
  return { id, kind: 'fact', text, status: 'proposed', expectedVersion: 0, source: { episode, quote: text } };
};

test('archiving a proposal keeps history, the original quote and the checkpoint and publishes the retired version', () => withStore((s,dir) => {
  s.commit('run-a', [proposal(s, 'pnpm')], 'seeded');
  const result = s.retireProposals([{ id: 'pnpm', version: 1 }]);
  expect(result.retired).toEqual([{ id: 'pnpm', version: 2 }]);
  const record = s.current('pnpm')!;
  expect(record).toMatchObject({ version: 2, status: 'retired' });
  expect(record.source.quote).toBe('Use pnpm for installs');
  const history = s.history('pnpm') as {data:string}[];
  expect(history.map(row=>JSON.parse(row.data).status)).toEqual(['proposed','retired']);
  expect(s.db.query('SELECT run FROM checkpoints').all()).toEqual([{ run: 'run-a' }]);
  expect(readFileSync(join(dir, '.memory/RECORDS.md'), 'utf8')).toContain('Status: retired');
}));

test('one stale pin rejects the whole archive and leaves every proposal untouched', () => withStore(s => {
  s.commit('a', [proposal(s, 'pnpm'), proposal(s, 'bun', 'Bun is the runtime')], 'seeded');
  expect(() => s.retireProposals([{ id: 'pnpm', version: 1 }, { id: 'bun', version: 9 }]))
    .toThrow('VERSION_CONFLICT: bun');
  expect(s.current('pnpm')!.status).toBe('proposed');
  expect(s.history('pnpm')).toHaveLength(1);
  expect(s.history('bun')).toHaveLength(1);
}));

test('a record pinned to a proposal blocks archiving the base alone, both together succeed', () => withStore(s => {
  s.commit('a', [proposal(s, 'base')], 'seeded');
  s.commit('b', [{ ...proposal(s, 'derived', 'Install with pnpm'), dependsOn: [{ id: 'base' }] }], 'pinned');
  expect(() => s.retireProposals([{ id: 'base', version: 1 }]))
    .toThrow('PROPOSAL_DEPENDENT: derived');
  const result = s.retireProposals([{ id: 'base', version: 1 }, { id: 'derived', version: 1 }]);
  expect(result.retired).toEqual([{ id: 'base', version: 2 }, { id: 'derived', version: 2 }]);
}));

test('a retired dependent no longer blocks archiving the proposal it was pinned to', () => withStore(s => {
  s.commit('a', [proposal(s, 'base')], 'seeded');
  s.commit('b', [{ ...proposal(s, 'derived', 'Install with pnpm'), dependsOn: [{ id: 'base' }] }], 'pinned');
  s.retireProposals([{ id: 'derived', version: 1 }]);
  const result = s.retireProposals([{ id: 'base', version: 1 }]);
  expect(result.retired).toEqual([{ id: 'base', version: 2 }]);
  expect(s.current('base')!.status).toBe('retired');
}));

test('required, non-proposed, unknown and malformed pins are refused by name', () => withStore((s, dir) => {
  s.commit('a', [proposal(s, 'pnpm'), { ...proposal(s, 'kept', 'Keep pnpm'), status: 'active' }], 'seeded');
  writeSettings(dir, { required: ['pnpm'] });
  expect(() => s.retireProposals([{ id: 'pnpm', version: 1 }])).toThrow('PROPOSAL_REQUIRED: pnpm is required');
  writeSettings(dir, { required: [] });
  expect(() => s.retireProposals([{ id: 'kept', version: 1 }])).toThrow('NOT_PROPOSED: kept v1 is active');
  expect(() => s.retireProposals([{ id: 'ghost', version: 1 }])).toThrow('PROPOSAL_NOT_FOUND: ghost');
  expect(() => s.retireProposals([{ id: 'pnpm', version: 1 }, { id: 'pnpm', version: 1 }])).toThrow('DUPLICATE_ID');
  expect(() => s.retireProposals([])).toThrow('PROPOSAL_REFS');
  expect(() => s.retireProposals([{ id: 'pnpm', version: 0 }])).toThrow('PROPOSAL_REFS');
  expect(s.current('pnpm')!.status).toBe('proposed');
}));

test('an archived file-sourced proposal keeps its source and its staleness reason', () => withStore((s, dir) => {
  writeFileSync(join(dir, 'tool.txt'), 'pnpm');
  const source=s.fileSource('tool.txt','pnpm');
  s.commit('a', [{ id:'tool', kind:'fact', status:'proposed', text:'Use pnpm', expectedVersion:0, source }], 'seeded');
  writeFileSync(join(dir, 'tool.txt'), 'npm');
  s.retireProposals([{ id: 'tool', version: 1 }]);
  const record = s.current('tool')!;
  expect(record.status).toBe('retired');
  expect(record.freshness).toBe('STALE');
  expect(record.source).toEqual(source);
}));
