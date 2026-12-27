import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { tracksDatabase } from './push-guard';

// A live session keeps .memory/runtime/state.sqlite open, so any Git command
// allowed to rewrite tracked files can swap that database under the open
// handle. gitOperation reads the literal shell text of a single tool call and
// labels only commands that plainly replace the checkout ('replace') or hand
// history out ('push'). It is a warning aid, not a shell parser: unknown
// programs, quoted echoes and unrelated paths return undefined.

const WRAPPERS = new Set(['then', 'else', 'do', 'if', 'while', 'until', 'for', 'time', 'sudo', 'exec', 'command', 'nohup', 'env', 'fi', 'done', 'esac', '!']);
const BRANCH_FLAGS = new Set(['-b', '-B', '-d', '-D', '--detach', '--orphan']);
const BROAD_PATHS = new Set(['.', './', '..', '../', '*', '**', './*', './**']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'pwsh', 'powershell', 'cmd']);

function segments(command: string) {
  const out: string[][] = []; let current: string[] = [], token = '', has = false;
  const endToken = () => { if (has) { current.push(token); token = ''; has = false; } };
  const endSegment = () => { endToken(); out.push(current); current = []; };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (c === "'" || c === '"') { const q = c; has = true; i++;
      while (i < command.length && command[i] !== q) {
        if (q === '"' && command[i] === '\\' && '`$"\\'.includes(command[i + 1] ?? '')) token += command[++i]; // POSIX: backslash escapes only these in double quotes, so C:\path\git.exe survives
        else token += command[i];
        i++;
      }
      continue; }
    if (c === '`' || c === '\\') { if (i + 1 < command.length) { i++;
      if (command[i] === '\r') { if (command[i + 1] === '\n') i++; }
      else if (command[i] !== '\n') token += command[i];
      else has = true; }
      continue; }
    if (c === '\n' || c === '\r') { endSegment(); if (c === '\r' && command[i + 1] === '\n') i++; continue; }
    if (c === ';' || c === '|' || c === '&' || c === '(' || c === ')' || c === '{' || c === '}') {
      endSegment(); if ((c === '&' || c === '|') && command[i + 1] === c) i++; continue; }
    if (c === ' ' || c === '\t' || c === '\f' || c === '\v') { endToken(); continue; }
    token += c; has = true;
  }
  endSegment();
  return out;
}

const baseName = (t: string) => t.toLowerCase().replace(/\.(exe|cmd|bat|com)$/, '').split(/[\\/]/).pop()!;

// True when a path argument names the memory runtime or stands for the whole
// checkout, so restoring it can replace the tracked database.
function touches(path:string) {
  const t=path.toLowerCase().replaceAll('\\','/');
  return BROAD_PATHS.has(t) || /(^|\/)(?:\.memory(?:\/(?:runtime(?:\/.*)?|\*{0,2}))?|state\.sqlite(?:-wal|-journal|-shm)?)$/.test(t);
}

function checkoutRisk(args: string[], checkout: boolean): 'replace' | undefined {
  if (!checkout && args.some(t => t==='--staged' || /^-[SW]*S[SW]*$/.test(t))
    && !args.some(t => t==='--worktree' || /^-[SW]*W[SW]*$/.test(t))) return;
  const dash = args.indexOf('--');
  const paths: string[] = []; let branch = false;
  args.forEach((t, k) => {
    if (dash >= 0 && k > dash) { paths.push(t); return; }
    if (t === '--') return;
    if (t.startsWith('-')) { if (BRANCH_FLAGS.has(t)) branch = true; return; }
    if (dash >= 0) return; // a rev before -- keeps the checkout on its branch
    if (!checkout) { paths.push(t); return; } // restore takes paths only, never a branch
    // checkout: a file ends in a lettered extension or a directory slash;
    // anything else (main, feature/branch, release-1.0) names a branch.
    if (t === '.' || t === '..' || t.endsWith('/') || /\.[A-Za-z][A-Za-z0-9]*$/.test(t)) paths.push(t); else branch = true;
  });
  if (branch || !paths.length) return 'replace';
  return paths.some(touches) ? 'replace' : undefined;
}

function classify(tokens: string[], depth = 0): 'replace' | 'push' | undefined {
  let i = 0;
  while (i < tokens.length && (WRAPPERS.has(tokens[i].toLowerCase()) || tokens[i].includes('='))) i++;
  const head = baseName(tokens[i] ?? '');
  if (SHELLS.has(head) && depth < 2) { // only -c scripts are parsed: bash -c "cd repo && git pull", pwsh -Command "git pull"
    for (let k = i + 1; k < tokens.length; k++) {
      const flag = tokens[k].toLowerCase();
      if (!/^[-/]/.test(flag) || !(/^[a-z]*c$/.test(flag.slice(1)) || flag === '-command')) continue;
      const script = tokens[k + 1]; if (!script) break;
      let inner: 'replace' | 'push' | undefined;
      for (const part of segments(script)) {
        const r = classify(part, depth + 1);
        if (r === 'replace') return 'replace';
        if (r === 'push') inner = 'push';
      }
      return inner;
    }
    return undefined;
  }
  if (head !== 'git') return undefined; i++;
  while (i < tokens.length) { const t = tokens[i];
    if (t === '-C' || t === '-c') { i += 2; continue; }
    if (t.startsWith('-')) { i++; continue; }
    break; }
  const sub = (tokens[i] ?? '').toLowerCase(); i++;
  switch (sub) {
    case 'pull': case 'rebase': case 'merge': case 'switch': case 'cherry-pick': case 'revert': return 'replace';
    case 'push': return 'push';
    case 'reset': return tokens.slice(i).some(t => { const l = t.toLowerCase(); return l === '--hard' || l === '--merge' || l === '--keep'; }) ? 'replace' : undefined;
    case 'stash': { const s = (tokens[i] ?? '').toLowerCase();
      return !s || s === 'pop' || s === 'apply' || s === 'push' || s === 'save' ? 'replace' : undefined; }
    case 'lfs': { const s = (tokens.slice(i).find(t => !t.startsWith('-')) ?? '').toLowerCase();
      return s === 'pull' || s === 'checkout' ? 'replace' : s === 'push' ? 'push' : undefined; }
    case 'rm': return tokens.includes('--cached') ? undefined : checkoutRisk(tokens.slice(i),false);
    case 'checkout': case 'restore': return checkoutRisk(tokens.slice(i), sub === 'checkout');
    default: return undefined;
  }
}

export function gitOperation(command: string): 'replace' | 'push' | undefined {
  if (!/\bgit\b/i.test(command)) return;
  let push: 'replace' | 'push' | undefined;
  for (const segment of segments(command)) {
    const r = classify(segment);
    if (r === 'replace') return 'replace';
    if (r === 'push') push = 'push';
  }
  return push;
}

// Only a tracked database is at risk; an open journal beside it means SQLite
// still holds state that a checkout would strand. Checks only, never writes.
export function trackedMemoryRisk(root: string): 'database' | 'journal' | undefined {
  if (tracksDatabase(root) !== true) return undefined;
  const runtime = resolve(root, '.memory', 'runtime');
  return ['-wal','-shm','-journal'].some(s=>existsSync(resolve(runtime,'state.sqlite'+s))) ? 'journal':'database';
}
