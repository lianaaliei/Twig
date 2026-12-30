import fs from 'node:fs';
import { sha1hex } from './objects.js';
import { TwigError, comparePaths } from './util.js';

/**
 * The staging area, in Git's on-disk "DIRC" format (version 2): a sorted list of entries
 * (stat data + SHA-1 + flags + path) followed by a SHA-1 checksum of everything before it.
 * Real git can read what we write, and we skip any extensions git adds (TREE, UNTR, ...).
 */
export class Index {
  constructor() { this.map = new Map(); }

  static key(path, stage) { return `${path}\0${stage}`; }
  get(path, stage = 0) { return this.map.get(Index.key(path, stage)); }
  set(entry) { this.map.set(Index.key(entry.path, entry.stage ?? 0), { stage: 0, ...entry }); }
  removePath(path) { for (let s = 0; s <= 3; s++) this.map.delete(Index.key(path, s)); }
  entries() {
    return [...this.map.values()].sort((a, b) => comparePaths(a.path, b.path) || a.stage - b.stage);
  }
  stage0() { return this.entries().filter((e) => e.stage === 0); }
  hasPath(path) { for (let s = 0; s <= 3; s++) if (this.map.has(Index.key(path, s))) return true; return false; }
  hasConflicts() { return this.entries().some((e) => e.stage > 0); }
  conflictedPaths() { return [...new Set(this.entries().filter((e) => e.stage > 0).map((e) => e.path))]; }

  static read(file) {
    const idx = new Index();
    let buf;
    try { buf = fs.readFileSync(file); } catch (e) { if (e.code === 'ENOENT') return idx; throw e; }
    if (buf.length < 32 || buf.toString('latin1', 0, 4) !== 'DIRC') throw new TwigError('index file is corrupt (bad signature)');
    if (sha1hex(buf.subarray(0, buf.length - 20)) !== buf.subarray(buf.length - 20).toString('hex')) {
      throw new TwigError('index file is corrupt (checksum mismatch)');
    }
    const version = buf.readUInt32BE(4);
    if (version !== 2 && version !== 3) throw new TwigError(`unsupported index version ${version}`);
    const count = buf.readUInt32BE(8);
    let p = 12;
    for (let i = 0; i < count; i++) {
      const flags = buf.readUInt16BE(p + 60);
      const extended = (flags & 0x4000) !== 0;
      const fixed = extended ? 64 : 62;
      const nameLen = flags & 0xfff;
      const start = p + fixed;
      const end = nameLen < 0xfff ? start + nameLen : buf.indexOf(0, start);
      idx.set({
        ctimeSec: buf.readUInt32BE(p), ctimeNsec: buf.readUInt32BE(p + 4),
        mtimeSec: buf.readUInt32BE(p + 8), mtimeNsec: buf.readUInt32BE(p + 12),
        dev: buf.readUInt32BE(p + 16), ino: buf.readUInt32BE(p + 20), mode: buf.readUInt32BE(p + 24),
        uid: buf.readUInt32BE(p + 28), gid: buf.readUInt32BE(p + 32), size: buf.readUInt32BE(p + 36),
        sha: buf.subarray(p + 40, p + 60).toString('hex'), stage: (flags >> 12) & 3,
        path: buf.toString('utf8', start, end),
      });
      p += (fixed + (end - start) + 8) & ~7;
    }
    return idx; // anything between here and the trailing checksum is extensions, safe to ignore
  }

  write(file) {
    const entries = this.entries();
    const parts = [Buffer.alloc(12)];
    parts[0].write('DIRC', 0, 'latin1');
    parts[0].writeUInt32BE(2, 4);
    parts[0].writeUInt32BE(entries.length, 8);
    for (const e of entries) {
      const name = Buffer.from(e.path);
      const size = (62 + name.length + 8) & ~7;
      const b = Buffer.alloc(size);
      [e.ctimeSec, e.ctimeNsec, e.mtimeSec, e.mtimeNsec, e.dev, e.ino, e.mode, e.uid, e.gid, e.size]
        .forEach((v, i) => b.writeUInt32BE((v ?? 0) >>> 0, i * 4));
      b.write(e.sha, 40, 'hex');
      b.writeUInt16BE((e.stage << 12) | Math.min(name.length, 0xfff), 60);
      name.copy(b, 62);
      parts.push(b);
    }
    const body = Buffer.concat(parts);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, Buffer.concat([body, Buffer.from(sha1hex(body), 'hex')]));
    fs.renameSync(tmp, file);
  }
}
