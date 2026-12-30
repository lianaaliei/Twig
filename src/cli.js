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

  commit(args) {
    const { flags } = parse(args, { bool: ['a', 'all', 'allow-empty', 'q', 'quiet'], value: ['m', 'message'], alias: { a: 'all', m: 'message', q: 'quiet' } });
    const r = repo();
    const res = r.commit(flags.message, { allowEmpty: flags['allow-empty'], all: flags.all });
    const c = r.readCommit(res.sha);
    if (!flags.quiet) out(`[${res.branch ?? 'detached HEAD'}${res.root ? ' (root-commit)' : ''} ${short(res.sha)}] ${subject(c)}\n`);
  },

  status(args) {
    const { flags } = parse(args, { bool: ['s', 'short', 'porcelain', 'b', 'branch'], alias: { s: 'short' } });
    const r = repo();
    const st = r.status();
    const head = r.head();
    if (flags.short || flags.porcelain) {
      const rows = new Map();
      for (const [p, c] of st.staged) rows.set(p, [c, ' ']);
      for (const [p, c] of st.unstaged) rows.set(p, [rows.get(p)?.[0] ?? ' ', c]);
      for (const [p, c] of st.unmerged) rows.set(p, [c[0], c[1]]);
      const keys = [...rows.keys()].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      if (flags.branch) out(`## ${head.branch ?? 'HEAD (no branch)'}\n`);
      for (const p of keys) out(`${rows.get(p).join('')} ${p}\n`);
      for (const p of st.untracked) out(`?? ${p}\n`);
      return;
    }
    out(head.branch ? `On branch ${head.branch}\n` : `HEAD detached at ${short(head.sha ?? '')}\n`);
    if (!head.sha) out('\nNo commits yet\n');
    const word = { A: 'new file:  ', M: 'modified:  ', D: 'deleted:   ' };
    const block = (title, lines) => { if (lines.length) out(`\n${title}\n${lines.map((l) => `\t${l}`).join('\n')}\n`); };
    if (st.unmerged.size) block('Unmerged paths:', [...st.unmerged].map(([p, c]) => `${{ UU: 'both modified:   ', AA: 'both added:      ', UD: 'deleted by them: ', DU: 'deleted by us:   ' }[c]}${p}`));
    block('Changes to be committed:', [...st.staged].map(([p, c]) => `${word[c]} ${p}`));
    block('Changes not staged for commit:', [...st.unstaged].map(([p, c]) => `${word[c]} ${p}`));
    block('Untracked files:', st.untracked);
    if (!st.staged.size && !st.unstaged.size && !st.unmerged.size) {
      out(st.untracked.length ? '\nnothing added to commit but untracked files present (use "twig add" to track)\n' : '\nnothing to commit, working tree clean\n');
    }
  },

  log(args) {
    const { flags, rest } = parse(args, { bool: ['oneline', 'decorate', 'all'], value: ['n', 'max-count', 'format', 'pretty'], alias: { 'max-count': 'n', pretty: 'format' } });
    const r = repo();
    const starts = flags.all
      ? [...new Set([...r.listRefs('refs/heads/').values(), ...r.listRefs('refs/tags/').values(), ...(r.head().sha ? [r.head().sha] : [])])].map((s) => r.peel(s))
      : [r.resolveCommit(rest[0] ?? 'HEAD')];
    if (!starts[0] && !flags.all) die('your current branch does not have any commits yet');
    let commits = r.walkCommits(starts);
    if (flags.n) commits = commits.slice(0, Number(flags.n));
    const deco = flags.decorate || process.stdout.isTTY ? decorations(r) : new Map();
    const tag = (c) => (deco.has(c.sha) ? ` (${deco.get(c.sha).join(', ')})` : '');
    let fmt = flags.format?.replace(/^(?:t?format:)/, '');
    if (flags.oneline) { fmt = null; }
    commits.forEach((c, i) => {
      if (flags.oneline) out(`${short(c.sha)}${tag(c)} ${subject(c)}\n`);
      else if (fmt !== undefined) out(`${formatCommit(fmt, c)}\n`);
      else out(`${i ? '\n' : ''}${logEntry(c, tag(c))}`);
    });
  },

  diff(args) {
    const { flags, rest } = parse(args, { bool: ['staged', 'cached', 'name-only', 'name-status', 'numstat'] });
    const r = repo();
    const mode = flags['name-only'] ? 'name-only' : flags['name-status'] ? 'name-status' : flags.numstat ? 'numstat' : 'patch';
    const load = loaderFor(r);
    const count = (a, b) => {
      const da = a ? load(a) : Buffer.alloc(0), db = b ? load(b) : Buffer.alloc(0);
      if (isBinary(da) || isBinary(db)) return '-\t-';
      const c = countChanges(splitLines(toBin(da)), splitLines(toBin(db)));
      return `${c.add}\t${c.del}`;
    };
    let A, B;
    if (rest.length >= 2) { A = r.commitMap(r.resolveCommit(rest[0])); B = r.commitMap(r.resolveCommit(rest[1])); }
    else if (flags.staged || flags.cached) { A = r.headMap(); B = r.indexMap(); }
    else {
      const idx = r.readIndex();
      A = new Map(); B = new Map();
      for (const e of idx.stage0()) {
        const state = r.workState(e);
        if (!state) continue;
        A.set(e.path, { mode: e.mode.toString(8), sha: e.sha });
        if (state === 'modified') {
          const data = r.readWorkFile(e.path);
          const m = fs.lstatSync(r.abs(e.path));
          B.set(e.path, { mode: m.isSymbolicLink() ? '120000' : m.mode & 0o100 ? '100755' : '100644', sha: blobSha(data), data });
        }
      }
      for (const p of idx.conflictedPaths()) out(`* Unmerged path ${p}\n`);
    }
    outBin(diffMaps(A, B, load, mode, count));
  },

  show(args) {
    const { rest } = parse(args, {});
    const r = repo();
    const c = r.readCommit(r.resolveCommit(rest[0] ?? 'HEAD'));
    out(logEntry(c));
    if (c.parents.length > 1) return;
    const A = c.parents.length ? r.commitMap(c.parents[0]) : new Map();
    const diff = diffMaps(A, r.commitMap(c.sha), loaderFor(r));
    if (diff) { out('\n'); outBin(diff); }
  },

  branch(args) {
    const { flags, rest } = parse(args, { bool: ['d', 'D', 'show-current', 'v'], value: ['m'], alias: {} });
    const r = repo();
    const head = r.head();
    if (flags['show-current']) { if (head.branch) out(`${head.branch}\n`); return; }
    if (flags.d || flags.D) {
      for (const name of rest) {
        const sha = r.readRef(`refs/heads/${name}`);
        if (!sha) die(`branch '${name}' not found`);
        if (head.branch === name) die(`cannot delete branch '${name}' checked out at '${r.root}'`);
        if (flags.d && !r.ancestors(head.sha).has(sha)) die(`the branch '${name}' is not fully merged.\nIf you are sure you want to delete it, run 'twig branch -D ${name}'`);
        r.deleteRef(`refs/heads/${name}`);
        out(`Deleted branch ${name} (was ${short(sha)}).\n`);
      }
      return;
    }
    if (flags.m) {
      const [from, to] = rest.length ? [flags.m, rest[0]] : [head.branch, flags.m];
      const sha = r.readRef(`refs/heads/${from}`) ?? die(`branch '${from}' not found`);
      if (r.readRef(`refs/heads/${to}`)) die(`a branch named '${to}' already exists`);
      r.updateRef(`refs/heads/${to}`, sha);
      r.deleteRef(`refs/heads/${from}`);
      if (head.branch === from) r.setHeadBranch(to);
      return;
    }
    if (rest.length) {
      const [name, start] = rest;
      if (!/^[^\s~^:?*[\\]+$/.test(name) || name.startsWith('-') || name.endsWith('/') || name.includes('..')) die(`'${name}' is not a valid branch name`);
      if (r.readRef(`refs/heads/${name}`)) die(`a branch named '${name}' already exists`);
      const sha = start ? r.resolveCommit(start) : head.sha ?? die('not a valid object name: HEAD (no commits yet)');
      r.updateRef(`refs/heads/${name}`, sha);
      return;
    }
    const refs = r.listRefs('refs/heads/');
    if (!head.branch && head.sha) out(`* (HEAD detached at ${short(head.sha)})\n`);
    for (const [ref, sha] of refs) {
      const name = ref.slice(11);
      out(`${name === head.branch ? '*' : ' '} ${name}${flags.v ? ` ${short(sha)} ${subject(r.readCommit(sha))}` : ''}\n`);
    }
    if (head.branch && !refs.has(head.ref)) out(`* ${head.branch}\n`);
  },

  checkout(args) {
    const { flags, rest, after } = parse(args, { bool: ['f', 'force'], value: ['b', 'B'], alias: { f: 'force' } });
    const r = repo();
    if (after.length || (rest.length && args.includes('--') && !flags.b)) {
      const idx = r.readIndex();
      for (const p of after) {
        const rel = path.relative(r.root, path.resolve(process.cwd(), p)).split(path.sep).join('/');
        const hits = idx.stage0().filter((e) => e.path === rel || e.path.startsWith(`${rel}/`));
        if (!hits.length) die(`pathspec '${p}' did not match any file(s) known to twig`);
        for (const e of hits) {
          r.writeBlobTo(e.path, { mode: e.mode.toString(8), sha: e.sha });
          idx.set(r.statEntry(e.path, e.sha));
        }
      }
      r.writeIndex(idx);
      return;
    }
    const head = r.head();
    const newBranch = flags.b ?? flags.B;
    if (newBranch) {
      if (r.readRef(`refs/heads/${newBranch}`) && !flags.B) die(`a branch named '${newBranch}' already exists`);
      const startSha = rest[0] ? r.resolveCommit(rest[0]) : head.sha ?? die('cannot create a branch: no commits yet');
      if (startSha !== head.sha) r.transition(r.headMap(), r.commitMap(startSha));
      r.updateRef(`refs/heads/${newBranch}`, startSha);
      r.setHeadBranch(newBranch);
      err(`Switched to a new branch '${newBranch}'`);
      return;
    }
    const target = rest[0] ?? die('you must say which branch or commit to check out');
    const branchSha = r.readRef(`refs/heads/${target}`);
    if (branchSha && head.branch === target) { err(`Already on '${target}'`); return; }
    const sha = branchSha ?? r.resolveCommit(target);
    if (flags.force) r.forceTo(r.commitMap(sha)); else r.transition(r.headMap(), r.commitMap(sha));
    if (branchSha) { r.setHeadBranch(target); err(`Switched to branch '${target}'`); } else {
      fs.writeFileSync(path.join(r.gitDir, 'HEAD'), `${sha}\n`);
      err(`Note: switching to '${target}'.\n\nYou are in 'detached HEAD' state. Create a branch to keep your work: twig checkout -b <name>\n\nHEAD is now at ${short(sha)} ${subject(r.readCommit(sha))}`);
    }
  },

  merge(args) {
    const { flags, rest } = parse(args, { bool: ['abort'], value: ['m', 'message'], alias: { m: 'message' } });
    const r = repo();
    if (flags.abort) { r.abortMerge(); err('Merge aborted.'); return; }
    if (!rest[0]) die('specify a branch or commit to merge');
    const res = r.merge(rest[0], { message: flags.message });
    if (res.kind === 'uptodate') out('Already up to date.\n');
    else if (res.kind === 'ff') out(`Updating ${short(res.from)}..${short(res.to)}\nFast-forward\n`);
    else if (res.kind === 'merged') out(`Merge made by the 'twig' strategy. ${short(res.sha)}\n`);
    else {
      for (const c of res.conflicts) out(`CONFLICT (${c.kind}): Merge conflict in ${c.path}\n`);
      out('Automatic merge failed; fix conflicts and then commit the result.\n');
      process.exitCode = 1;
    }
  },

  reset(args) {
    const { flags, rest, after } = parse(args, { bool: ['soft', 'mixed', 'hard'] });
    const r = repo();
    const first = rest[0];
    const isRev = first && !args.includes('--') && r.resolve(first);
    if (after.length || (first && !isRev)) { // unstage paths
      const paths = after.length ? after : rest;
      const head = r.headMap();
      const idx = r.readIndex();
      for (const p of paths) {
        const rel = path.relative(r.root, path.resolve(process.cwd(), p)).split(path.sep).join('/');
        for (const e of idx.entries()) if (e.path === rel || e.path.startsWith(`${rel}/`)) idx.removePath(e.path);
        for (const [hp, v] of head) {
          if (hp === rel || hp.startsWith(`${rel}/`)) idx.set({ path: hp, sha: v.sha, stage: 0, mode: parseInt(v.mode, 8) });
        }
      }
      r.writeIndex(idx);
      return;
    }
    const target = r.resolveCommit(rest[0] ?? 'HEAD');
    const map = r.commitMap(target);
    if (flags.hard) r.forceTo(map);
    else if (!flags.soft) {
      const idx = r.readIndex();
      for (const e of idx.entries()) idx.removePath(e.path);
      for (const [p, v] of map) idx.set({ path: p, sha: v.sha, stage: 0, mode: parseInt(v.mode, 8) });
      r.writeIndex(idx);
    }
    r.moveHead(target);
    if (flags.hard) out(`HEAD is now at ${short(target)} ${subject(r.readCommit(target))}\n`);
  },

  tag(args) {
    const { flags, rest } = parse(args, { bool: ['d'] });
    const r = repo();
    if (flags.d) { for (const t of rest) { r.readRef(`refs/tags/${t}`) ?? die(`tag '${t}' not found`); r.deleteRef(`refs/tags/${t}`); out(`Deleted tag '${t}'\n`); } return; }
    if (!rest.length) { for (const ref of r.listRefs('refs/tags/').keys()) out(`${ref.slice(10)}\n`); return; }
    if (r.readRef(`refs/tags/${rest[0]}`)) die(`tag '${rest[0]}' already exists`);
    r.updateRef(`refs/tags/${rest[0]}`, r.resolveCommit(rest[1] ?? 'HEAD'));
  },

  'cat-file'(args) {
    const { flags, rest } = parse(args, { bool: ['t', 's', 'p', 'e'] });
    const r = repo();
    const sha = r.resolve(rest[0] ?? die('usage: twig cat-file (-t|-s|-p|-e) <object>'));
    if (!sha || !r.store.has(sha)) { if (flags.e) { process.exitCode = 1; return; } die(`not a valid object name ${rest[0]}`); }
    const o = r.store.read(sha);
    if (flags.e) return;
    if (flags.t) out(`${o.type}\n`);
    else if (flags.s) out(`${o.data.length}\n`);
    else if (o.type === 'tree') for (const e of parseTree(o.data)) out(`${e.mode.padStart(6, '0')} ${e.mode === MODE_TREE ? 'tree' : 'blob'} ${e.sha}\t${e.name}\n`);
    else process.stdout.write(o.data);
  },

  'ls-files'(args) {
    const { flags } = parse(args, { bool: ['s', 'stage'], alias: { stage: 's' } });
    for (const e of repo().readIndex().entries()) out(flags.s ? `${e.mode.toString(8)} ${e.sha} ${e.stage}\t${e.path}\n` : `${e.path}\n`);
  },

  'ls-tree'(args) {
    const { flags, rest } = parse(args, { bool: ['r', 'name-only'] });
    const r = repo();
    let sha = r.resolve(rest[0] ?? 'HEAD') ?? die(`not a valid object name ${rest[0]}`);
    if (r.store.read(sha).type === 'commit') sha = r.readCommit(sha).tree;
    const walk = (tree, prefix) => {
      for (const e of parseTree(r.store.readAs(tree, 'tree'))) {
        const p = prefix + e.name;
        if (flags.r && e.mode === MODE_TREE) { walk(e.sha, `${p}/`); continue; }
        out(flags['name-only'] ? `${p}\n` : `${e.mode.padStart(6, '0')} ${e.mode === MODE_TREE ? 'tree' : 'blob'} ${e.sha}\t${p}\n`);
      }
    };
    walk(sha, '');
  },

  'hash-object'(args) {
    const { flags, rest } = parse(args, { bool: ['w', 'stdin'], value: ['t'] });
    const r = flags.w ? repo() : null;
    const inputs = flags.stdin ? [fs.readFileSync(0)] : rest.map((f) => fs.readFileSync(f));
    for (const data of inputs) {
      const type = flags.t ?? 'blob';
      out(`${r ? r.store.write(type, data) : hashObject(type, data)}\n`);
    }
  },

  'write-tree'() { const r = repo(); out(`${r.writeTreeFromMap(r.indexMap())}\n`); },

  'rev-parse'(args) {
    const { flags, rest } = parse(args, { bool: ['show-toplevel', 'git-dir', 'abbrev-ref', 'short'] });
    const r = repo();
    if (flags['show-toplevel']) { out(`${r.root}\n`); return; }
    if (flags['git-dir']) { out('.git\n'); return; }
    for (const spec of rest) {
      if (flags['abbrev-ref']) { const h = r.head(); out(`${spec === 'HEAD' && h.branch ? h.branch : spec}\n`); continue; }
      const sha = r.resolve(spec) ?? die(`unknown revision: ${spec}`);
      out(`${flags.short ? short(sha) : sha}\n`);
    }
  },

  config(args) {
    const { flags, rest } = parse(args, { bool: ['list', 'l'], alias: { l: 'list' } });
    const r = repo();
    if (flags.list) { for (const [k, v] of r.config()) out(`${k}=${v}\n`); return; }
    if (rest.length === 2) r.setConfig(rest[0], rest[1]);
    else if (rest.length === 1) { const v = r.config().get(rest[0].toLowerCase()); if (v === undefined) process.exitCode = 1; else out(`${v}\n`); } else die('usage: twig config [--list] <key> [<value>]');
  },
};
COMMANDS.switch = (args) => COMMANDS.checkout(args[0] === '-c' ? ['-b', ...args.slice(1)] : args);

const HELP = `twig - a Git implementation in Node.js (reads and writes real Git repositories)

start     init
work      add  rm  status  diff  commit  reset
history   log  show  tag
branches  branch  checkout  switch  merge
plumbing  cat-file  ls-files  ls-tree  hash-object  write-tree  rev-parse  config
`;

export function main(argv) {
  const [cmd, ...args] = argv;
  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') { out(HELP); return; }
  if (cmd === '--version') { out('twig version 1.0.0\n'); return; }
  const fn = COMMANDS[cmd];
  if (!fn) { err(`twig: '${cmd}' is not a twig command. Run 'twig help'.`); process.exitCode = 1; return; }
  try {
    fn(args);
  } catch (e) {
    if (!(e instanceof TwigError)) throw e;
    err(`fatal: ${e.message}`);
    process.exitCode = 128;
  }
}
