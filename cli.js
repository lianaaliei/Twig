import fs from 'node:fs';
import path from 'node:path';
import { countChanges, splitLines } from './diff.js';
import { diffMaps, formatCommit, logEntry, short, subject, blobSha } from './format.js';
import { MODE_TREE, hashObject, parseTree } from './objects.js';
import { EMPTY_TREE, Repo } from './repo.js';
import { TwigError, die, fromBin, isBinary, toBin } from './util.js';

const out = (s) => process.stdout.write(s);
const outBin = (s) => process.stdout.write(Buffer.from(s, 'latin1'));
const err = (s) => process.stderr.write(`${s}\n`);

/** Tiny option parser: bundled short flags (-am "x"), --long=value, numeric -N, and a `--` separator. */
function parse(args, { bool = [], value = [], alias = {} }) {
  const flags = {}, rest = [], after = [];
  const norm = (k) => alias[k] ?? k;
  let seenDash = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (seenDash) { after.push(a); continue; }
    if (a === '--') { seenDash = true; continue; }
    if (a.startsWith('--')) {
      const [k, v] = a.slice(2).split(/=(.*)/s);
      const key = norm(k);
      if (value.includes(key)) flags[key] = v ?? args[++i] ?? die(`option --${k} needs a value`);
      else if (bool.includes(key)) flags[key] = true;
      else die(`unknown option: --${k}`);
    } else if (/^-\d+$/.test(a)) flags.n = Number(a.slice(1));
    else if (a.startsWith('-') && a.length > 1) {
      const letters = [...a.slice(1)];
      letters.forEach((l, n) => {
        const key = norm(l);
        if (value.includes(key)) flags[key] = n === letters.length - 1 ? (args[++i] ?? die(`option -${l} needs a value`)) : a.slice(2 + n);
        else if (bool.includes(key)) flags[key] = true;
        else die(`unknown option: -${l}`);
      });
    } else rest.push(a);
  }
  return { flags, rest, after };
}

const cwdSpecs = (paths) => paths.map((p) => ({ path: p, cwd: process.cwd() }));
const repo = () => Repo.discover(process.cwd());

function decorations(r) {
  const map = new Map();
  const add = (sha, label) => map.set(sha, [...(map.get(sha) ?? []), label]);
  const head = r.head();
  for (const [ref, sha] of r.listRefs('refs/heads/')) add(sha, ref === head.ref ? `HEAD -> ${ref.slice(11)}` : ref.slice(11));
  for (const [ref, sha] of r.listRefs('refs/tags/')) add(sha, `tag: ${ref.slice(10)}`);
  if (!head.ref && head.sha) add(head.sha, 'HEAD');
  for (const [sha, labels] of map) map.set(sha, labels.sort((a, b) => (b.startsWith('HEAD') - a.startsWith('HEAD'))));
  return map;
}

function loaderFor(r) {
  return (side) => side.data ?? r.store.readAs(side.sha, 'blob');
}

const COMMANDS = {
  init(args) {
    const { flags, rest } = parse(args, { value: ['b', 'initial-branch'], alias: { b: 'initial-branch' } });
    const dir = path.resolve(rest[0] ?? '.');
    fs.mkdirSync(dir, { recursive: true });
    const { existed } = Repo.init(dir, flags['initial-branch'] ?? 'main');
    out(`${existed ? 'Reinitialized existing' : 'Initialized empty'} Git repository in ${path.join(dir, '.git')}/\n`);
  },

  add(args) {
    const { flags, rest, after } = parse(args, { bool: ['A', 'all', 'u'], alias: { A: 'all' } });
    const specs = [...rest, ...after];
    if (flags.all && !specs.length) specs.push('.');
    if (!specs.length) die('nothing specified, nothing added.\nMaybe you wanted to say \'twig add .\'?');
    repo().add(cwdSpecs(specs));
  },

  rm(args) {
    const { flags, rest, after } = parse(args, { bool: ['cached', 'f', 'force'], alias: { f: 'force' } });
    const r = repo();
    r.rm(cwdSpecs([...rest, ...after]), { cached: flags.cached, force: flags.force });
    for (const p of [...rest, ...after]) out(`rm '${p}'\n`);
  },
