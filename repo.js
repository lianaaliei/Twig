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
