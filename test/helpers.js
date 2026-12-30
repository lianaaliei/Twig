import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const TWIG = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'twig.js');
let clock = 1700000000;

export const baseEnv = () => ({
  ...process.env, GIT_CONFIG_NOSYSTEM: '1', HOME: os.tmpdir(), GIT_TERMINAL_PROMPT: '0',
  GIT_AUTHOR_NAME: 'Ada Lovelace', GIT_AUTHOR_EMAIL: 'ada@example.com',
  GIT_COMMITTER_NAME: 'Grace Hopper', GIT_COMMITTER_EMAIL: 'grace@example.com',
});

/** Every commit gets a fresh, increasing timestamp so ordering and hashes are deterministic. */
export const tick = () => { clock += 60; return `${clock} +0200`; };

export function run(cmd, args, cwd, extraEnv = {}) {
  const r = spawnSync(cmd, args, { cwd, env: { ...baseEnv(), ...extraEnv }, encoding: 'utf8', maxBuffer: 1 << 26 });
  return { out: r.stdout, err: r.stderr, status: r.status };
}
export const git = (cwd, ...args) => run('git', args, cwd);
export const twig = (cwd, ...args) => run('node', [TWIG, ...args], cwd);
/** Run the same operation in both tools with the same pinned dates. */
export function both(cwdT, cwdG, targs, gargs = targs) {
  const date = tick();
  const env = { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date };
  return [run('node', [TWIG, ...targs], cwdT, env), run('git', gargs, cwdG, env)];
}

export function tmp(label = 't') { return fs.mkdtempSync(path.join(os.tmpdir(), `twig-${label}-`)); }
export function write(dir, rel, content, mode) {
  const f = path.join(dir, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, content);
  if (mode) fs.chmodSync(f, mode);
}
export const read = (dir, rel) => fs.readFileSync(path.join(dir, rel), 'utf8');

/** Deterministic PRNG (mulberry32). */
export function rng(seed) {
  let a = seed >>> 0;
  const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const int = (n) => Math.floor(next() * n);
  return { next, int, pick: (arr) => arr[int(arr.length)] };
}

export function newPair(label) {
  const t = tmp(`${label}-twig`), g = tmp(`${label}-git`);
  twig(t, 'init');
  git(g, 'init', '-q', '-b', 'main');
  return { t, g };
}
