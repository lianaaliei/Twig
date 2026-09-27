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
