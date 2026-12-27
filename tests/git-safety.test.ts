import { expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { gitOperation, trackedMemoryRisk } from '../src/memory/git-safety';

test('checkout-changing git commands are recognized', () => {
  for (const cmd of [
    'git pull', 'git pull --ff-only', 'git -C /repo pull --rebase', '/usr/local/bin/git pull',
    'git checkout', 'git checkout main', 'git checkout -b feature', 'git checkout .',
    'git checkout feature/branch', 'git checkout release-1.0',
    'git switch feature', 'git restore .', 'git restore .memory/runtime/state.sqlite',
    'git restore .memory', 'git restore .memory/',
    'git restore --staged --worktree -- .memory', 'git restore -SW -- .', 'git rm -rf .memory/runtime',
    'git restore ./',
    'git restore --source HEAD~1 .memory/runtime/state.sqlite',
    'git reset --hard', 'git reset --hard origin/main', 'git reset --merge', 'git reset --keep',
    'git stash', 'git stash pop', 'git lfs pull', 'git lfs checkout',
  ]) expect(gitOperation(cmd)).toBe('replace');
});

test('read-only commands, unrelated paths and soft resets are not checkout changes', () => {
  for (const cmd of [
    'git status', 'git status --short --branch', 'git diff HEAD~1', 'git fetch --all --prune',
    'git branch -a', 'git log --oneline -5', 'git show', 'git worktree list', 'git worktree add ../side',
    'git reset', 'git reset --soft HEAD~1', 'git stash list', 'git stash drop', 'git lfs status',
    'git commit -m "fix: a && b"', 'git add .', 'echo "git pull --ff-only"', "echo 'git reset --hard'",
    'git checkout README.md', 'git checkout notes.txt', 'git checkout src/app.ts',
    'git checkout HEAD -- src/app.ts', 'git restore docs/readme.md', 'git restore src/*',
    'git restore --staged -- .', 'git restore -S -- .', 'git rm --cached .memory/runtime/state.sqlite',
    'bash script.sh', 'pwsh -File deploy.ps1',
  ]) expect(gitOperation(cmd)).toBeUndefined();
});

test('push is reported as push, and any replace in a chain wins', () => {
  expect(gitOperation('git push')).toBe('push');
  expect(gitOperation('git push --force-with-lease origin HEAD')).toBe('push');
  expect(gitOperation('git lfs push --all origin')).toBe('push');
  expect(gitOperation('git add . && git commit -m msg && git push')).toBe('push');
  expect(gitOperation('git pull --ff-only; git push')).toBe('replace');
  expect(gitOperation('git push; git pull')).toBe('replace');
});

test('chained pipelines, shell wrappers and PowerShell forms are seen through', () => {
  expect(gitOperation('git fetch && git pull --ff-only && git status')).toBe('replace');
  expect(gitOperation('git stash && git rebase origin/main; git push')).toBe('replace');
  expect(gitOperation('sudo git pull')).toBe('replace');
  expect(gitOperation('GIT_DIR=/tmp/x git pull')).toBe('replace');
  expect(gitOperation('command git switch main')).toBe('replace');
  expect(gitOperation('"C:\\Program Files\\Git\\bin\\git.exe" pull --ff-only')).toBe('replace');
  expect(gitOperation('git -C "D:\\Part\\project" checkout .')).toBe('replace');
  expect(gitOperation('pwsh -Command "git pull --ff-only"')).toBe('replace');
  expect(gitOperation('bash -c "cd repo && git pull"')).toBe('replace');
  expect(gitOperation('bash -lc "git status; git push"')).toBe('push');
  expect(gitOperation('bash script.sh')).toBeUndefined(); // only -c scripts are parsed, not script files
  expect(gitOperation('ls -la; cat notes.txt')).toBeUndefined();
});

test('the original fault shape is caught: status, fetch, then a conditional pull', () => {
  const fault = 'git status --short --branch && git fetch && if [ -z "$(git status --porcelain)" ]; then git pull --ff-only; fi';
  expect(gitOperation(fault)).toBe('replace');
});

test('a PowerShell chained command ends in replace only when a checkout command runs', () => {
  expect(gitOperation('git pull --ff-only; if ($LASTEXITCODE -eq 0) { git push }')).toBe('replace');
  expect(gitOperation('git status; git add .; git commit -m "msg"; git push')).toBe('push');
});

function repo(fn: (root: string) => void) {
  const root = mkdtempSync(join(tmpdir(), 'huimem-git-safety-'));
  try {
    execFileSync('git', ['init', '-q', root]);
    fn(root);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('trackedMemoryRisk reports nothing without a tracked database', () => repo(root => {
  expect(trackedMemoryRisk(root)).toBeUndefined();
  mkdirSync(join(root, '.memory', 'runtime'), { recursive: true });
  writeFileSync(join(root, '.memory', 'runtime', 'state.sqlite'), 'db');
  expect(trackedMemoryRisk(root)).toBeUndefined(); // present but untracked
  execFileSync('git', ['-C', root, 'update-index', '--add', '.memory/runtime/state.sqlite']);
  expect(trackedMemoryRisk(root)).toBe('database');
}));

test('sidecars beside the tracked database raise the risk to journal', () => repo(root => {
  mkdirSync(join(root, '.memory', 'runtime'), { recursive: true });
  for (const f of ['state.sqlite', 'state.sqlite-wal']) writeFileSync(join(root, '.memory', 'runtime', f), 'x');
  execFileSync('git', ['-C', root, 'update-index', '--add', '.memory/runtime/state.sqlite']);
  expect(trackedMemoryRisk(root)).toBe('journal');
  rmSync(join(root, '.memory', 'runtime', 'state.sqlite-wal'));
  writeFileSync(join(root, '.memory', 'runtime', 'state.sqlite-shm'), 'x');
  expect(trackedMemoryRisk(root)).toBe('journal');
}));

test('risk checks leave the repository untouched', () => repo(root => {
  mkdirSync(join(root, '.memory', 'runtime'), { recursive: true });
  writeFileSync(join(root, '.memory', 'runtime', 'state.sqlite'), 'db');
  execFileSync('git', ['-C', root, 'update-index', '--add', '.memory/runtime/state.sqlite']);
  const before = execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' });
  trackedMemoryRisk(root);
  expect(execFileSync('git', ['-C', root, 'status', '--porcelain'], { encoding: 'utf8' })).toBe(before);
}));

test('a plain directory outside any repository reports no risk', () => {
  const root = mkdtempSync(join(tmpdir(), 'huimem-git-safety-plain-'));
  try { expect(trackedMemoryRisk(root)).toBeUndefined(); }
  finally { rmSync(root, { recursive: true, force: true }); }
});
