import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { TwigError, comparePaths } from './util.js';

export const sha1hex = (buf) => createHash('sha1').update(buf).digest('hex');
const header = (type, len) => Buffer.from(`${type} ${len}\0`);
export const hashObject = (type, data) => sha1hex(Buffer.concat([header(type, data.length), data]));

/** Loose-object database (.git/objects/xx/yyyy...): zlib("<type> <size>\0<data>"), addressed by SHA-1. */
export class ObjectStore {
  constructor(gitDir) { this.dir = path.join(gitDir, 'objects'); }

  pathFor(sha) { return path.join(this.dir, sha.slice(0, 2), sha.slice(2)); }
  has(sha) { return fs.existsSync(this.pathFor(sha)); }

  write(type, data) {
    const full = Buffer.concat([header(type, data.length), data]);
    const sha = sha1hex(full);
    const file = this.pathFor(sha);
    if (fs.existsSync(file)) return sha;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, zlib.deflateSync(full), { mode: 0o444 });
    fs.renameSync(tmp, file);
    return sha;
  }

  read(sha) {
    let raw;
    try {
      raw = fs.readFileSync(this.pathFor(sha));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      const packs = path.join(this.dir, 'pack');
      const hint = fs.existsSync(packs) && fs.readdirSync(packs).some((f) => f.endsWith('.pack'))
        ? ' (this repository has packfiles, which twig cannot read yet: run `git unpack-objects` or avoid `git gc`)' : '';
      throw new TwigError(`object ${sha} not found${hint}`);
    }
    let full;
    try { full = zlib.inflateSync(raw); } catch { throw new TwigError(`object ${sha} is corrupt (bad zlib data)`); }
    if (sha1hex(full) !== sha) throw new TwigError(`object ${sha} is corrupt (hash mismatch)`);
    const nul = full.indexOf(0);
    const [type, len] = full.subarray(0, nul).toString().split(' ');
    const data = full.subarray(nul + 1);
    if (data.length !== Number(len)) throw new TwigError(`object ${sha} is corrupt (bad length)`);
    return { type, data };
  }

  readAs(sha, expected) {
    const o = this.read(sha);
    if (o.type !== expected) throw new TwigError(`object ${sha} is a ${o.type}, not a ${expected}`);
    return o.data;
  }

  /** Expand an abbreviated SHA (>= 4 hex digits) to the full 40 characters. */
  expand(prefix) {
    if (/^[0-9a-f]{40}$/.test(prefix)) return prefix;
    if (!/^[0-9a-f]{4,39}$/.test(prefix)) return null;
    const dir = path.join(this.dir, prefix.slice(0, 2));
    if (!fs.existsSync(dir)) return null;
    const hits = fs.readdirSync(dir).filter((f) => !f.includes('.') && f.startsWith(prefix.slice(2)));
    if (hits.length > 1) throw new TwigError(`short SHA ${prefix} is ambiguous`);
    return hits.length ? prefix.slice(0, 2) + hits[0] : null;
  }
}

// ── trees ──
export const MODE_TREE = '40000';

/** Git sorts tree entries as if directory names ended in '/'. */
export function encodeTree(entries) {
  const key = (e) => (e.mode === MODE_TREE ? `${e.name}/` : e.name);
  const sorted = [...entries].sort((a, b) => comparePaths(key(a), key(b)));
  return Buffer.concat(sorted.map((e) =>
    Buffer.concat([Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.sha, 'hex')])));
}

export function parseTree(buf) {
  const out = [];
  for (let p = 0; p < buf.length;) {
    const sp = buf.indexOf(0x20, p);
    const nul = buf.indexOf(0, sp);
    out.push({ mode: buf.subarray(p, sp).toString(), name: buf.subarray(sp + 1, nul).toString(),
      sha: buf.subarray(nul + 1, nul + 21).toString('hex') });
    p = nul + 21;
  }
  return out;
}

// ── commits ──
const PERSON = /^(.*) <(.*)> (\d+) ([+-]\d{4})$/;

export function parsePerson(line) {
  const m = PERSON.exec(line);
  if (!m) throw new TwigError(`malformed identity line: ${line}`);
  return { name: m[1], email: m[2], time: Number(m[3]), tz: m[4] };
}
export const formatPerson = (p) => `${p.name} <${p.email}> ${p.time} ${p.tz}`;

export function parseCommit(buf) {
  const text = buf.toString('utf8');
  const split = text.indexOf('\n\n');
  const head = split === -1 ? text : text.slice(0, split);
  const c = { tree: null, parents: [], author: null, committer: null, message: split === -1 ? '' : text.slice(split + 2) };
  for (const line of head.split('\n')) {
    const sp = line.indexOf(' ');
    const key = line.slice(0, sp), val = line.slice(sp + 1);
    if (key === 'tree') c.tree = val;
    else if (key === 'parent') c.parents.push(val);
    else if (key === 'author') c.author = parsePerson(val);
    else if (key === 'committer') c.committer = parsePerson(val);
  }
  return c;
}

export function encodeCommit({ tree, parents, author, committer, message }) {
  const lines = [`tree ${tree}`, ...parents.map((p) => `parent ${p}`),
    `author ${formatPerson(author)}`, `committer ${formatPerson(committer)}`, '', message];
  return Buffer.from(lines.join('\n'));
}
