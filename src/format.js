import { formatHunks, hunks, splitLines } from './diff.js';
import { hashObject } from './objects.js';
import { isBinary, toBin, utf8ToBin } from './util.js';

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const ZERO = '0'.repeat(40);
export const short = (sha, n = 7) => sha.slice(0, n);

/** "Thu Nov 14 22:13:20 2023 +0000": git's default date format, in the commit's own timezone. */
export function formatDate({ time, tz }) {
  const off = (tz[0] === '-' ? -1 : 1) * (Number(tz.slice(1, 3)) * 3600 + Number(tz.slice(3, 5)) * 60);
  const d = new Date((time + off) * 1000);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())} ${d.getUTCFullYear()} ${tz}`;
}

export const subject = (c) => c.message.split('\n')[0];

const indent = (msg) => msg.replace(/\n+$/, '').split('\n').map((l) => (l ? `    ${l}` : '')).join('\n');

export function logEntry(c, deco = '') {
  const merge = c.parents.length > 1 ? `Merge: ${c.parents.map((p) => short(p)).join(' ')}\n` : '';
  return `commit ${c.sha}${deco}\n${merge}Author: ${c.author.name} <${c.author.email}>\nDate:   ${formatDate(c.author)}\n\n${indent(c.message)}\n`;
}

/** Support for the common %-placeholders of --format. */
export function formatCommit(fmt, c) {
  const map = {
    H: c.sha, h: short(c.sha), T: c.tree, P: c.parents.join(' '), p: c.parents.map((p) => short(p)).join(' '),
    an: c.author.name, ae: c.author.email, at: String(c.author.time), ad: formatDate(c.author),
    cn: c.committer.name, ce: c.committer.email, ct: String(c.committer.time), cd: formatDate(c.committer),
    s: subject(c), b: c.message.split('\n').slice(1).join('\n').replace(/^\n+|\n+$/g, ''), n: '\n', '%': '%',
  };
  return fmt.replace(/%(an|ae|at|ad|cn|ce|ct|cd|[HhTPpsbn%])/g, (_, k) => map[k]);
}

/** Textual diff of one path. `a`/`b` are {mode, sha, data?} or null (absent side). Returns a latin1 string. */
export function fileDiff(p, a, b, load) {
  const name = utf8ToBin(p);
  let out = `diff --git a/${name} b/${name}\n`;
  if (!a) out += `new file mode ${b.mode}\n`;
  else if (!b) out += `deleted file mode ${a.mode}\n`;
  else if (a.mode !== b.mode) out += `old mode ${a.mode}\nnew mode ${b.mode}\n`;
  if (a && b && a.sha === b.sha) return out;
  out += `index ${short(a?.sha ?? ZERO)}..${short(b?.sha ?? ZERO)}${a && b && a.mode === b.mode ? ` ${a.mode}` : ''}\n`;
  const da = a ? load(a) : Buffer.alloc(0), db = b ? load(b) : Buffer.alloc(0);
  const from = a ? `a/${name}` : '/dev/null', to = b ? `b/${name}` : '/dev/null';
  if (isBinary(da) || isBinary(db)) return `${out}Binary files ${from} and ${to} differ\n`;
  const hs = hunks(splitLines(toBin(da)), splitLines(toBin(db)));
  return hs.length ? `${out}--- ${from}\n+++ ${to}\n${formatHunks(hs)}` : out;
}

/** Diff two path->entry maps. mode: 'patch' | 'name-only' | 'name-status' | 'numstat'. */
export function diffMaps(A, B, load, mode = 'patch', countLines) {
  const paths = [...new Set([...A.keys(), ...B.keys()])].sort((x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y)));
  let out = '';
  for (const p of paths) {
    const a = A.get(p) ?? null, b = B.get(p) ?? null;
    if (a && b && a.sha === b.sha && a.mode === b.mode) continue;
    if (mode === 'name-only') out += `${utf8ToBin(p)}\n`;
    else if (mode === 'name-status') out += `${!a ? 'A' : !b ? 'D' : 'M'}\t${utf8ToBin(p)}\n`;
    else if (mode === 'numstat') out += `${countLines(a, b)}\t${utf8ToBin(p)}\n`;
    else out += fileDiff(p, a, b, load);
  }
  return out;
}

export const blobSha = (buf) => hashObject('blob', buf);
