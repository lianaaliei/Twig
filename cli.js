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
