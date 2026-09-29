import fs from 'node:fs';
import path from 'node:path';
import { Index } from './index.js';
import { merge3, splitLines } from './diff.js';
import { IgnoreStack } from './ignore.js';
import {
  MODE_TREE, ObjectStore, encodeCommit, encodeTree, hashObject, parseCommit, parseTree,
} from './objects.js';
import { TwigError, atomicWrite, comparePaths, die, fromBin, isBinary, toBin } from './util.js';

export const MODE_FILE = '100644', MODE_EXEC = '100755', MODE_LINK = '120000';
export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const NS = 1000000000n;
const u32 = (v) => Number(BigInt(v) & 0xffffffffn);
const eqEntry = (a, b) => (!a && !b) || (!!a && !!b && a.sha === b.sha && a.mode === b.mode);

const modeOfStat = (st) => (st.isSymbolicLink() ? 0o120000 : Number(st.mode) & 0o100 ? 0o100755 : 0o100644);
const statFields = (st) => ({
  ctimeSec: u32(st.ctimeNs / NS), ctimeNsec: Number(st.ctimeNs % NS),
  mtimeSec: u32(st.mtimeNs / NS), mtimeNsec: Number(st.mtimeNs % NS),
  dev: u32(st.dev), ino: u32(st.ino), uid: u32(st.uid), gid: u32(st.gid), size: u32(st.size),
});

export class Repo {
  constructor(root) {
    this.root = root;
    this.gitDir = path.join(root, '.git');
    this.store = new ObjectStore(this.gitDir);
    this.commitCache = new Map();
  }

  // ───────────────────────── setup & discovery ─────────────────────────
  static init(dir, branch = 'main') {
    const g = path.join(dir, '.git');
    for (const d of ['objects/info', 'objects/pack', 'refs/heads', 'refs/tags', 'info']) fs.mkdirSync(path.join(g, d), { recursive: true });
    const existed = fs.existsSync(path.join(g, 'HEAD'));
    if (!existed) {
      fs.writeFileSync(path.join(g, 'HEAD'), `ref: refs/heads/${branch}\n`);
      fs.writeFileSync(path.join(g, 'config'), '[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n');
    }
    return { repo: new Repo(dir), existed };
  }

  static discover(start) {
    for (let dir = path.resolve(start); ; dir = path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, '.git', 'HEAD'))) return new Repo(dir);
      if (path.dirname(dir) === dir) die('not a git repository (or any of the parent directories): .git');
    }
  }

  abs(rel) { return path.join(this.root, rel); }

  // ───────────────────────────── config ─────────────────────────────
  config() {
    const map = new Map();
    const file = path.join(this.gitDir, 'config');
    if (!fs.existsSync(file)) return map;
    let section = '';
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const h = /^\s*\[\s*([^\s\]"]+)(?:\s+"([^"]*)")?\s*\]/.exec(line);
      if (h) { section = h[1].toLowerCase() + (h[2] !== undefined ? `.${h[2]}` : ''); continue; }
      const kv = /^\s*([A-Za-z][\w-]*)\s*=\s*(.*?)\s*$/.exec(line);
      if (kv && section) map.set(`${section}.${kv[1].toLowerCase()}`, kv[2].replace(/^"(.*)"$/, '$1'));
    }
    return map;
  }

  setConfig(key, value) {
    const m = /^([^.]+)(?:\.(.+))?\.([^.]+)$/.exec(key);
    if (!m) die(`invalid key: ${key}`);
    const [, sec, sub, name] = m;
    const header = sub ? `[${sec} "${sub}"]` : `[${sec}]`;
    const file = path.join(this.gitDir, 'config');
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n') : [];
    if (lines[lines.length - 1] === '') lines.pop();
    const norm = (l) => l.trim().toLowerCase();
    let start = lines.findIndex((l) => norm(l) === header.toLowerCase());
    if (start === -1) { lines.push(header, `\t${name} = ${value}`); } else {
      let end = start + 1;
      while (end < lines.length && !lines[end].trim().startsWith('[')) end++;
      const at = lines.slice(start + 1, end).findIndex((l) => new RegExp(`^\\s*${name}\\s*=`, 'i').test(l));
      if (at >= 0) lines[start + 1 + at] = `\t${name} = ${value}`; else lines.splice(end, 0, `\t${name} = ${value}`);
    }
    fs.writeFileSync(file, `${lines.join('\n')}\n`);
  }

  identity(kind) {
    const env = process.env, up = kind.toUpperCase(), cfg = this.config();
    const name = env[`GIT_${up}_NAME`] ?? cfg.get('user.name');
    const email = env[`GIT_${up}_EMAIL`] ?? cfg.get('user.email');
    if (!name || !email) die('unable to determine your identity: run\n  twig config user.name "Your Name"\n  twig config user.email you@example.com');
    let time = Math.floor(Date.now() / 1000);
    const off = -new Date().getTimezoneOffset();
    let tz = `${off < 0 ? '-' : '+'}${String(Math.floor(Math.abs(off) / 60)).padStart(2, '0')}${String(Math.abs(off) % 60).padStart(2, '0')}`;
    const raw = env[`GIT_${up}_DATE`];
    if (raw) {
      const d = /^@?(\d+)(?: ([+-]\d{4}))?$/.exec(raw);
      if (!d) die(`unsupported ${`GIT_${up}_DATE`} (use "<unix-seconds> <+hhmm>")`);
      time = Number(d[1]);
      if (d[2]) tz = d[2];
    }
    return { name, email, time, tz };
  }

  // ───────────────────────────── refs ─────────────────────────────
  packedRefs() {
    const f = path.join(this.gitDir, 'packed-refs');
    const map = new Map();
    if (!fs.existsSync(f)) return map;
    for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
      const m = /^([0-9a-f]{40}) (\S+)$/.exec(line);
      if (m) map.set(m[2], m[1]);
    }
    return map;
  }

  readRef(name, depth = 0) {
    if (depth > 8) die(`symbolic ref loop at ${name}`);
    const f = path.join(this.gitDir, name);
    if (fs.existsSync(f) && fs.statSync(f).isFile()) {
      const raw = fs.readFileSync(f, 'utf8').trim();
      return raw.startsWith('ref: ') ? this.readRef(raw.slice(5), depth + 1) : raw;
    }
    return this.packedRefs().get(name) ?? null;
  }

  head() {
    const raw = fs.readFileSync(path.join(this.gitDir, 'HEAD'), 'utf8').trim();
    if (raw.startsWith('ref: ')) {
      const ref = raw.slice(5);
      return { ref, branch: ref.startsWith('refs/heads/') ? ref.slice(11) : null, sha: this.readRef(ref) };
    }
    return { ref: null, branch: null, sha: raw };
  }

  updateRef(name, sha) {
    const f = path.join(this.gitDir, name);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    atomicWrite(f, `${sha}\n`);
  }

  deleteRef(name) {
    fs.rmSync(path.join(this.gitDir, name), { force: true });
    const packed = path.join(this.gitDir, 'packed-refs');
    if (fs.existsSync(packed)) {
      const kept = fs.readFileSync(packed, 'utf8').split('\n').filter((l) => !l.endsWith(` ${name}`));
      fs.writeFileSync(packed, kept.join('\n'));
    }
  }

  moveHead(sha) {
    const h = this.head();
    if (h.ref) this.updateRef(h.ref, sha); else atomicWrite(path.join(this.gitDir, 'HEAD'), `${sha}\n`);
  }

  setHeadBranch(branch) { atomicWrite(path.join(this.gitDir, 'HEAD'), `ref: refs/heads/${branch}\n`); }

  listRefs(prefix) {
    const out = new Map();
    const walk = (rel) => {
      const dir = path.join(this.gitDir, rel);
      if (!fs.existsSync(dir)) return;
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const r = `${rel}/${e.name}`;
        if (e.isDirectory()) walk(r);
        else if (!e.name.endsWith('.tmp') && !e.name.endsWith('.lock')) out.set(r, fs.readFileSync(path.join(this.gitDir, r), 'utf8').trim());
      }
    };
    walk(prefix.replace(/\/$/, ''));
    for (const [k, v] of this.packedRefs()) if (k.startsWith(prefix) && !out.has(k)) out.set(k, v);
    return new Map([...out].sort((a, b) => comparePaths(a[0], b[0])));
  }

  // ───────────────────────── revisions & commits ─────────────────────────
  readCommit(sha) {
    let c = this.commitCache.get(sha);
    if (!c) { c = { sha, ...parseCommit(this.store.readAs(sha, 'commit')) }; this.commitCache.set(sha, c); }
    return c;
  }

  /** Follow annotated tags down to the commit. */
  peel(sha) {
    for (let i = 0; i < 8; i++) {
      const o = this.store.read(sha);
      if (o.type === 'commit') return sha;
      if (o.type !== 'tag') die(`${sha} is a ${o.type}, not a commit`);
      sha = /^object ([0-9a-f]{40})/m.exec(o.data.toString()).at(1);
    }
    return die('tag chain too deep');
  }

  /** Resolve names like HEAD, main, v1, a1b2c3d, HEAD~2, main^2 to an object id (or null). */
  resolve(spec) {
    const m = /^(.*?)((?:[~^]\d*)*)$/.exec(spec);
    let base = m[1] || 'HEAD';
    let sha = null;
    if (base === 'HEAD') sha = this.head().sha;
    else {
      for (const cand of [base, `refs/${base}`, `refs/tags/${base}`, `refs/heads/${base}`, `refs/remotes/${base}`]) {
        sha = this.readRef(cand);
        if (sha) break;
      }
      if (!sha) sha = this.store.expand(base.toLowerCase());
    }
    if (!sha) return null;
    for (const [, op, n] of m[2].matchAll(/([~^])(\d*)/g)) {
      const commit = this.readCommit(this.peel(sha));
      const k = n === '' ? 1 : Number(n);
      if (op === '~') {
        for (let i = 0; i < k; i++) {
          const c = this.readCommit(this.peel(sha));
          if (!c.parents.length) return null;
          sha = c.parents[0];
        }
      } else if (k === 0) sha = commit.sha;
      else if (!commit.parents[k - 1]) return null;
      else sha = commit.parents[k - 1];
    }
    return sha;
  }

  resolveCommit(spec) {
    const sha = this.resolve(spec);
    if (!sha) die(`ambiguous argument '${spec}': unknown revision`);
    return this.peel(sha);
  }

  ancestors(sha, memo = new Map()) {
    if (memo.has(sha)) return memo.get(sha);
    const seen = new Set();
    const stack = [sha];
    while (stack.length) {
      const c = stack.pop();
      if (seen.has(c)) continue;
      seen.add(c);
      stack.push(...this.readCommit(c).parents);
    }
    memo.set(sha, seen);
    return seen;
  }

  mergeBase(a, b) {
    const memo = new Map();
    const ofA = this.ancestors(a, memo);
    const common = [];
    const seen = new Set();
    const queue = [b];
    while (queue.length) {
      const c = queue.shift();
      if (seen.has(c)) continue;
      seen.add(c);
      if (ofA.has(c)) { common.push(c); continue; }
      queue.push(...this.readCommit(c).parents);
    }
    return common.find((c) => !common.some((o) => o !== c && this.ancestors(o, memo).has(c))) ?? null;
  }

  /** Commits reachable from `starts`, newest first (git's default date order). */
  walkCommits(starts) {
    const out = [], seen = new Set(), queue = [];
    let seq = 0;
    const push = (sha) => { if (!seen.has(sha)) { seen.add(sha); queue.push({ sha, n: seq++ }); } };
    starts.forEach(push);
    while (queue.length) {
      let best = 0;
      for (let i = 1; i < queue.length; i++) {
        const a = this.readCommit(queue[i].sha).committer.time, b = this.readCommit(queue[best].sha).committer.time;
        if (a > b || (a === b && queue[i].n < queue[best].n)) best = i;
      }
      const { sha } = queue.splice(best, 1)[0];
      const c = this.readCommit(sha);
      out.push(c);
      c.parents.forEach(push);
    }
    return out;
  }

  // ───────────────────────────── trees ─────────────────────────────
  /** Flatten a tree into Map(path -> {mode, sha}) (files and symlinks only). */
  treeMap(treeSha, prefix = '', out = new Map()) {
    if (!treeSha) return out;
    for (const e of parseTree(this.store.readAs(treeSha, 'tree'))) {
      const p = prefix ? `${prefix}/${e.name}` : e.name;
      if (e.mode === MODE_TREE) this.treeMap(e.sha, p, out); else out.set(p, { mode: e.mode, sha: e.sha });
    }
    return out;
  }

  commitMap(commitSha) { return commitSha ? this.treeMap(this.readCommit(commitSha).tree) : new Map(); }
  headMap() { return this.commitMap(this.head().sha); }

  indexMap(idx = this.readIndex()) {
    return new Map(idx.stage0().map((e) => [e.path, { mode: e.mode.toString(8), sha: e.sha }]));
  }

  writeTreeFromMap(map) {
    const root = { files: [], dirs: new Map() };
    for (const [p, v] of map) {
      const parts = p.split('/');
      let node = root;
      for (const d of parts.slice(0, -1)) {
        if (!node.dirs.has(d)) node.dirs.set(d, { files: [], dirs: new Map() });
        node = node.dirs.get(d);
      }
      node.files.push({ mode: v.mode, name: parts.at(-1), sha: v.sha });
    }
    const write = (node) => this.store.write('tree', encodeTree([
      ...node.files,
      ...[...node.dirs].map(([name, child]) => ({ mode: MODE_TREE, name, sha: write(child) })),
    ]));
    return write(root);
  }

  // ───────────────────────────── index & worktree ─────────────────────────────
  indexPath() { return path.join(this.gitDir, 'index'); }

  readIndex() {
    const f = this.indexPath();
    this.indexMtimeSec = fs.existsSync(f) ? Math.floor(fs.statSync(f).mtimeMs / 1000) : 0;
    return Index.read(f);
  }

  writeIndex(idx) { idx.write(this.indexPath()); }

  readWorkFile(rel, st = fs.lstatSync(this.abs(rel))) {
    return st.isSymbolicLink() ? Buffer.from(fs.readlinkSync(this.abs(rel))) : fs.readFileSync(this.abs(rel));
  }

  entryFor(rel, sha, st) { return { path: rel, sha, stage: 0, mode: modeOfStat(st), ...statFields(st) }; }

  /** Fresh stat info for a path whose content we just wrote or hashed. */
  statEntry(rel, sha) { return this.entryFor(rel, sha, fs.lstatSync(this.abs(rel), { bigint: true })); }

  /** null if the file matches its index entry, else 'modified' | 'deleted'. */
  workState(e) {
    let st;
    try { st = fs.lstatSync(this.abs(e.path), { bigint: true }); } catch { return 'deleted'; }
    if (!st.isFile() && !st.isSymbolicLink()) return 'deleted';
    if (modeOfStat(st) !== e.mode) return 'modified';
    const f = statFields(st);
    const racy = e.mtimeSec >= (this.indexMtimeSec ?? 0);
    if (!racy && f.size === e.size && f.mtimeSec === e.mtimeSec && f.mtimeNsec === e.mtimeNsec) return null;
    return sha1OfBlob(this.readWorkFile(e.path)) === e.sha ? null : 'modified';
  }

  /** Stage a working-tree file. */
  stageFile(idx, rel) {
    const st = fs.lstatSync(this.abs(rel), { bigint: true });
    const sha = this.store.write('blob', this.readWorkFile(rel));
    const parts = rel.split('/');
    for (let i = 1; i < parts.length; i++) idx.removePath(parts.slice(0, i).join('/')); // a file replaces a dir/file clash
    for (const e of idx.entries()) if (e.path.startsWith(`${rel}/`)) idx.removePath(e.path);
    idx.removePath(rel);
    idx.set(this.entryFor(rel, sha, st));
  }

  loadIgnore() { return IgnoreStack.load(this.root); }

  /** True if `rel`, or any directory above it, is ignored (git ignores everything inside an ignored directory). */
  isIgnoredPath(rel, isDir = false) {
    const parts = rel.split('/');
    let ign = this.loadIgnore();
    for (let i = 1; i <= parts.length; i++) {
      ign = ign.enter(this.root, parts.slice(0, i - 1).join('/'));
      if (ign.ignored(parts.slice(0, i).join('/'), i < parts.length || isDir)) return true;
    }
    return false;
  }

  /** Ignore rules in force when starting a walk at `rel` (rules of every ancestor directory). */
  ignoreAbove(rel) {
    const parts = rel ? rel.split('/') : [];
    let ign = this.loadIgnore();
    for (let i = 1; i < parts.length; i++) ign = ign.enter(this.root, parts.slice(0, i).join('/'));
    return ign;
  }

  /** All non-ignored working-tree files below `rel` (a file or directory). */
  workFiles(rel = '') {
    const out = [];
    const walk = (dirRel, ign) => {
      const here = ign.enter(this.root, dirRel);
      for (const e of fs.readdirSync(this.abs(dirRel), { withFileTypes: true })) {
        if (e.name === '.git') continue;
        const r = dirRel ? `${dirRel}/${e.name}` : e.name;
        const isDir = e.isDirectory();
        if (here.ignored(r, isDir)) continue;
        if (isDir) walk(r, here); else out.push(r);
      }
    };
    const st = rel ? fs.lstatSync(this.abs(rel)) : null;
    if (st && !st.isDirectory()) return [rel];
    walk(rel, this.ignoreAbove(rel));
    return out.sort(comparePaths);
  }

  untracked(idx) {
    const tracked = new Set(idx.entries().map((e) => e.path));
    const trackedDirs = new Set();
    for (const p of tracked) for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) trackedDirs.add(p.slice(0, i));
    const out = [];
    const hasFile = (dirRel, ign) => {
      const here = ign.enter(this.root, dirRel);
      return fs.readdirSync(this.abs(dirRel), { withFileTypes: true }).some((e) => {
        if (e.name === '.git') return false;
        const r = `${dirRel}/${e.name}`;
        if (here.ignored(r, e.isDirectory())) return false;
        return e.isDirectory() ? hasFile(r, here) : true;
      });
    };
    const visit = (dirRel, ign) => {
      const here = ign.enter(this.root, dirRel);
      for (const e of fs.readdirSync(this.abs(dirRel), { withFileTypes: true })) {
        if (e.name === '.git') continue;
        const r = dirRel ? `${dirRel}/${e.name}` : e.name;
        const isDir = e.isDirectory();
        if (here.ignored(r, isDir)) continue;
        if (isDir) {
          if (trackedDirs.has(r)) visit(r, here); else if (hasFile(r, here)) out.push(`${r}/`);
        } else if (!tracked.has(r)) out.push(r);
      }
    };
    visit('', this.loadIgnore());
    return out.sort(comparePaths);
  }

  /** Staged, unstaged, unmerged and untracked changes (what `status` reports). */
  status() {
    const idx = this.readIndex();
    const head = this.headMap();
    const staged = new Map(), unstaged = new Map(), unmerged = new Map();
    const stage0 = new Map(idx.stage0().map((e) => [e.path, e]));
    const conflicted = new Set(idx.conflictedPaths());
    for (const p of new Set([...head.keys(), ...stage0.keys()])) {
      if (conflicted.has(p)) continue;
      const h = head.get(p), i = stage0.get(p);
      if (!h && i) staged.set(p, 'A');
      else if (h && !i) staged.set(p, 'D');
      else if (h.sha !== i.sha || h.mode !== i.mode.toString(8)) staged.set(p, 'M');
    }
    for (const e of stage0.values()) {
      const s = this.workState(e);
      if (s) unstaged.set(e.path, s === 'deleted' ? 'D' : 'M');
    }
    for (const p of conflicted) {
      const st = new Set([1, 2, 3].filter((s) => idx.get(p, s)));
      unmerged.set(p, st.has(1) ? (st.has(2) && st.has(3) ? 'UU' : st.has(2) ? 'UD' : 'DU') : 'AA');
    }
    return { staged, unstaged, unmerged, untracked: this.untracked(idx) };
  }

  isClean() {
    const s = this.status();
    return !s.staged.size && !s.unstaged.size && !s.unmerged.size;
  }

  // ───────────────────────────── add / rm ─────────────────────────────
  add(specs) {
    const idx = this.readIndex();
    const ign = this.loadIgnore();
    const tracked = () => idx.entries().map((e) => e.path);
    for (const spec of specs) {
      const rel = path.relative(this.root, path.resolve(spec.cwd, spec.path)).split(path.sep).join('/');
      if (rel.startsWith('..')) die(`'${spec.path}' is outside the repository`);
      const exists = fs.existsSync(this.abs(rel)) || (rel && isLink(this.abs(rel)));
      const prefix = rel ? `${rel}/` : '';
      if (exists) {
        const isDir = fs.lstatSync(this.abs(rel || '.')).isDirectory();
        const underTracked = tracked().some((p) => p === rel || p.startsWith(prefix));
        if (rel && !underTracked && this.isIgnoredPath(rel, isDir)) die(`The following paths are ignored by one of your .gitignore files:\n${rel}`);
        const files = this.workFiles(rel).filter((f) => idx.hasPath(f) || !this.isIgnoredPath(f));
        if (!files.length && !underTracked) die(`pathspec '${spec.path}' did not match any files`);
        const present = new Set(files);
        for (const p of tracked()) {
          if ((!rel || p === rel || p.startsWith(prefix)) && !present.has(p) && !fs.existsSync(this.abs(p)) && !isLink(this.abs(p))) idx.removePath(p);
        }
        for (const f of files) this.stageFile(idx, f);
      } else {
        const hits = tracked().filter((p) => p === rel || p.startsWith(prefix));
        if (!hits.length) die(`pathspec '${spec.path}' did not match any files`);
        hits.forEach((p) => idx.removePath(p));
      }
    }
    this.writeIndex(idx);
  }

  rm(paths, { cached = false, force = false } = {}) {
    const idx = this.readIndex();
    for (const spec of paths) {
      const rel = path.relative(this.root, path.resolve(spec.cwd, spec.path)).split(path.sep).join('/');
      const hits = idx.stage0().filter((e) => e.path === rel || e.path.startsWith(`${rel}/`));
      if (!hits.length) die(`pathspec '${spec.path}' did not match any files`);
      for (const e of hits) {
        if (!cached && !force && this.workState(e) === 'modified') die(`'${e.path}' has local modifications\n(use --cached to keep the file, or -f to force removal)`);
      }
      for (const e of hits) {
        idx.removePath(e.path);
        if (!cached) { fs.rmSync(this.abs(e.path), { force: true }); this.pruneDirs(path.dirname(e.path)); }
      }
    }
    this.writeIndex(idx);
  }

  pruneDirs(rel) {
    for (let d = rel; d && d !== '.'; d = path.dirname(d)) {
      try { fs.rmdirSync(this.abs(d)); } catch { return; }
    }
  }

  // ───────────────────────────── commit ─────────────────────────────
  commit(message, { allowEmpty = false, all = false } = {}) {
    let idx = this.readIndex();
    if (idx.hasConflicts()) die(`cannot commit: unresolved conflicts in\n\t${idx.conflictedPaths().join('\n\t')}\n(fix them, then \`twig add\` each file)`);
    if (all) {
      for (const e of idx.stage0()) {
        const s = this.workState(e);
        if (s === 'deleted') idx.removePath(e.path); else if (s) this.stageFile(idx, e.path);
      }
      this.writeIndex(idx);
    }
    const head = this.head();
    const mergeHeadFile = path.join(this.gitDir, 'MERGE_HEAD');
    const merging = fs.existsSync(mergeHeadFile);
    const tree = this.writeTreeFromMap(this.indexMap(idx));
    const parentTree = head.sha ? this.readCommit(head.sha).tree : EMPTY_TREE;
    if (tree === parentTree && !allowEmpty && !merging) die('nothing to commit (use "twig add" to stage changes)');
    if (!message && merging) message = fs.readFileSync(path.join(this.gitDir, 'MERGE_MSG'), 'utf8');
    if (!message) die('empty commit message');
    const parents = [...(head.sha ? [head.sha] : []), ...(merging ? [fs.readFileSync(mergeHeadFile, 'utf8').trim()] : [])];
    const sha = this.createCommit(tree, parents, message);
    this.moveHead(sha);
    fs.rmSync(mergeHeadFile, { force: true });
    fs.rmSync(path.join(this.gitDir, 'MERGE_MSG'), { force: true });
    return { sha, root: !head.sha, branch: head.branch, parents };
  }

  createCommit(tree, parents, message) {
    const text = message.endsWith('\n') ? message : `${message}\n`;
    return this.store.write('commit', encodeCommit({
      tree, parents, author: this.identity('author'), committer: this.identity('committer'), message: text,
    }));
  }

  // ───────────────────────── moving between trees ─────────────────────────
  /**
   * Make the working tree and index match `newMap`, given that they currently match `oldMap`.
   * Refuses (touching nothing) if that would destroy local changes or untracked files.
   */
  transition(oldMap, newMap, action = 'switch branches') {
    const idx = this.readIndex();
    if (idx.hasConflicts()) die(`you need to resolve your current index first:\n\t${idx.conflictedPaths().join('\n\t')}`);
    const changed = [...new Set([...oldMap.keys(), ...newMap.keys()])].filter((p) => !eqEntry(oldMap.get(p), newMap.get(p)));
    const blocked = [];
    for (const p of changed) {
      const ie = idx.get(p);
      const o = oldMap.get(p);
      if (ie) {
        if (!o || ie.sha !== o.sha || ie.mode.toString(8) !== o.mode || this.workState(ie)) blocked.push(p);
      } else if (o) blocked.push(p);
      else if (newMap.has(p) && (fs.existsSync(this.abs(p)) || isLink(this.abs(p)))) blocked.push(`${p} (untracked file would be overwritten)`);
    }
    if (blocked.length) die(`Your local changes to the following files would be overwritten by ${action}:\n\t${blocked.join('\n\t')}\nPlease commit your changes or stash them first.`);
    checkNoDirFileClash(newMap);
    this.materialize(idx, changed, oldMap, newMap);
    this.writeIndex(idx);
  }

  /** Write/delete the working files for `changed` paths and refresh their index entries. */
  materialize(idx, changed, oldMap, newMap) {
    for (const p of changed) {
      if (!newMap.has(p)) {
        fs.rmSync(this.abs(p), { force: true });
        idx.removePath(p);
        this.pruneDirs(path.dirname(p));
      }
    }
    for (const p of changed) {
      const n = newMap.get(p);
      if (!n) continue;
      this.writeBlobTo(p, n);
      idx.set(this.statEntry(p, n.sha));
    }
  }

  writeBlobTo(rel, { mode, sha }) {
    const target = this.abs(rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.rmSync(target, { force: true, recursive: true });
    const data = this.store.readAs(sha, 'blob');
    if (mode === MODE_LINK) fs.symlinkSync(data.toString(), target);
    else { fs.writeFileSync(target, data); fs.chmodSync(target, mode === MODE_EXEC ? 0o755 : 0o644); }
  }

  /** `reset --hard` semantics: discard everything and make the tree equal `newMap`. */
  forceTo(newMap) {
    const idx = this.readIndex();
    const have = new Set([...idx.entries().map((e) => e.path)]);
    const next = new Index();
    for (const p of have) if (!newMap.has(p)) { fs.rmSync(this.abs(p), { force: true }); this.pruneDirs(path.dirname(p)); }
    for (const [p, n] of newMap) {
      let same = false;
      try { same = sha1OfBlob(this.readWorkFile(p)) === n.sha && modeOfStat(fs.lstatSync(this.abs(p))).toString(8) === n.mode; } catch { /* missing */ }
      if (!same) this.writeBlobTo(p, n);
      next.set(this.statEntry(p, n.sha));
    }
    this.writeIndex(next);
  }

  // ───────────────────────────── merge ─────────────────────────────
  /** Three-way tree merge. Returns clean results and a list of conflicts. */
  mergeTrees(base, ours, theirs, labels) {
    const result = new Map(), conflicts = [];
    for (const p of [...new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])].sort(comparePaths)) {
      const b = base.get(p), o = ours.get(p), t = theirs.get(p);
      if (eqEntry(o, t)) { if (o) result.set(p, o); } else if (eqEntry(b, o)) { if (t) result.set(p, t); } else if (eqEntry(b, t)) { if (o) result.set(p, o); } else if (o && t) {
        const blobs = [b, o, t].map((x) => (x ? this.store.readAs(x.sha, 'blob') : Buffer.alloc(0)));
        const textual = blobs.every((x) => !isBinary(x)) && o.mode !== MODE_LINK && t.mode !== MODE_LINK;
        const mode = b && o.mode === b.mode ? t.mode : o.mode;
        if (textual) {
          const m = merge3(splitLines(toBin(blobs[0])), splitLines(toBin(blobs[1])), splitLines(toBin(blobs[2])), labels);
          const content = fromBin(m.lines.join(''));
          if (!m.conflicts) result.set(p, { mode, sha: this.store.write('blob', content) });
          else conflicts.push({ path: p, kind: 'content', stages: [b, o, t], content, mode });
        } else conflicts.push({ path: p, kind: 'binary', stages: [b, o, t], content: blobs[1], mode: o.mode });
      } else {
        const keep = o ?? t;
        conflicts.push({ path: p, kind: o ? 'modify/delete (deleted by them)' : 'modify/delete (deleted by us)', stages: [b, o, t],
          content: this.store.readAs(keep.sha, 'blob'), mode: keep.mode });
      }
    }
    return { result, conflicts };
  }

  merge(spec, { message } = {}) {
    const head = this.head();
    if (!head.sha) die('cannot merge: HEAD does not point to a commit yet');
    if (fs.existsSync(path.join(this.gitDir, 'MERGE_HEAD'))) die('you have not concluded your previous merge (MERGE_HEAD exists). Resolve and commit, or run `twig merge --abort`');
    const theirsSha = this.resolveCommit(spec);
    if (!this.isClean()) die('your local changes would be overwritten by merge. Commit or stash them first.');
    const ours = head.sha;
    const base = this.mergeBase(ours, theirsSha);
    if (theirsSha === ours || base === theirsSha) return { kind: 'uptodate' };
    const oursMap = this.commitMap(ours), theirsMap = this.commitMap(theirsSha);
    if (base === ours) {
      this.transition(oursMap, theirsMap, 'merge');
      this.moveHead(theirsSha);
      return { kind: 'ff', from: ours, to: theirsSha };
    }
    const label = this.resolve(`refs/heads/${spec}`) ? `branch '${spec}'` : `commit '${spec}'`;
    const msg = message ?? `Merge ${label}${head.branch && head.branch !== 'main' && head.branch !== 'master' ? ` into ${head.branch}` : ''}\n`;
    const { result, conflicts } = this.mergeTrees(this.commitMap(base), oursMap, theirsMap, { ours: 'HEAD', theirs: spec });
    const finalPaths = new Map(result);
    for (const c of conflicts) finalPaths.set(c.path, { mode: c.mode, sha: this.store.write('blob', c.content) });
    checkNoDirFileClash(finalPaths);
    for (const c of conflicts) if (!oursMap.has(c.path) && fs.existsSync(this.abs(c.path))) die(`untracked file in the way: ${c.path}`);
    // apply the clean part exactly like a checkout (also guards against clobbering untracked files)
    const target = new Map(result);
    this.transition(oursMap, target, 'merge');
    if (conflicts.length) {
      const idx = this.readIndex();
      for (const c of conflicts) {
        idx.removePath(c.path);
        c.stages.forEach((s, i) => { if (s) idx.set({ path: c.path, sha: s.sha, stage: i + 1, mode: parseInt(s.mode, 8) }); });
        fs.mkdirSync(path.dirname(this.abs(c.path)), { recursive: true });
        fs.writeFileSync(this.abs(c.path), c.content);
      }
      this.writeIndex(idx);
      atomicWrite(path.join(this.gitDir, 'MERGE_HEAD'), `${theirsSha}\n`);
      atomicWrite(path.join(this.gitDir, 'MERGE_MSG'), msg);
      return { kind: 'conflict', conflicts };
    }
    const tree = this.writeTreeFromMap(result);
    const sha = this.createCommit(tree, [ours, theirsSha], msg);
    this.moveHead(sha);
    return { kind: 'merged', sha };
  }

  abortMerge() {
    if (!fs.existsSync(path.join(this.gitDir, 'MERGE_HEAD'))) die('there is no merge to abort (MERGE_HEAD missing)');
    this.forceTo(this.headMap());
    fs.rmSync(path.join(this.gitDir, 'MERGE_HEAD'), { force: true });
    fs.rmSync(path.join(this.gitDir, 'MERGE_MSG'), { force: true });
  }
}

const isLink = (p) => { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } };

const sha1OfBlob = (buf) => hashObject('blob', buf);

function checkNoDirFileClash(map) {
  const paths = new Set(map.keys());
  for (const p of paths) {
    for (let i = p.indexOf('/'); i !== -1; i = p.indexOf('/', i + 1)) {
      if (paths.has(p.slice(0, i))) die(`directory/file conflict: '${p.slice(0, i)}' is a file on one side and a directory on the other`);
    }
  }
}
