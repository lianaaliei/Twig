/**
 * Line diff (Myers O(ND) shortest edit script), unified-diff output, and a diff3 three-way merge.
 * Text is handled as latin1 "binary strings" so every byte survives; a line keeps its trailing "\n",
 * which makes "last line without newline" a distinct token, exactly like git.
 */

export const splitLines = (text) => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];

const MAX_D = 4000; // beyond this many edits fall back to a (valid, non-minimal) full replacement

/** Returns edits [{op:'=' | '-' | '+', a: index into A | -1, b: index into B | -1}] in order. */
export function diffEdits(A, B) {
  let s = 0;
  while (s < A.length && s < B.length && A[s] === B[s]) s++;
  let ea = A.length, eb = B.length;
  while (ea > s && eb > s && A[ea - 1] === B[eb - 1]) { ea--; eb--; }
  const edits = [];
  for (let i = 0; i < s; i++) edits.push({ op: '=', a: i, b: i });
  const mid = myers(A, B, s, ea, s, eb);
  for (const e of mid) edits.push(e);
  for (let i = 0; i < A.length - ea; i++) edits.push({ op: '=', a: ea + i, b: eb + i });
  return edits;
}

function myers(A, B, a0, a1, b0, b1) {
  const n = a1 - a0, m = b1 - b0;
  const out = [];
  if (n === 0 || m === 0) {
    for (let i = a0; i < a1; i++) out.push({ op: '-', a: i, b: -1 });
    for (let j = b0; j < b1; j++) out.push({ op: '+', a: -1, b: j });
    return out;
  }
  const max = Math.min(n + m, MAX_D);
  const off = max + 1;
  let V = new Int32Array(2 * max + 3);
  const trace = [];
  let found = -1;
  search:
  for (let d = 0; d <= max; d++) {
    trace.push(V.slice(off - d - 1, off + d + 2)); // only the diagonals this round can read
    for (let k = -d; k <= d; k += 2) {
      let x = (k === -d || (k !== d && V[off + k - 1] < V[off + k + 1])) ? V[off + k + 1] : V[off + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && A[a0 + x] === B[b0 + y]) { x++; y++; }
      V[off + k] = x;
      if (x >= n && y >= m) { found = d; break search; }
    }
  }
  if (found < 0) { // too different: replace the middle wholesale
    for (let i = a0; i < a1; i++) out.push({ op: '-', a: i, b: -1 });
    for (let j = b0; j < b1; j++) out.push({ op: '+', a: -1, b: j });
    return out;
  }
  let x = n, y = m;
  const rev = [];
  for (let d = found; d >= 0; d--) {
    const at = (k) => trace[d][k + d + 1];
    const k = x - y;
    const prevK = (k === -d || (k !== d && at(k - 1) < at(k + 1))) ? k + 1 : k - 1;
    const prevX = d === 0 ? 0 : at(prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) { x--; y--; rev.push({ op: '=', a: a0 + x, b: b0 + y }); }
    if (d > 0) {
      if (x === prevX) rev.push({ op: '+', a: -1, b: b0 + (--y) });
      else rev.push({ op: '-', a: a0 + (--x), b: -1 });
    }
    x = prevX; y = prevY;
  }
  return rev.reverse();
}

/** Group edits into unified-diff hunks with `ctx` lines of context. */
export function hunks(A, B, ctx = 3) {
  const edits = diffEdits(A, B);
  const changed = [];
  edits.forEach((e, i) => { if (e.op !== '=') changed.push(i); });
  if (!changed.length) return [];
  const blocks = [];
  let first = changed[0], last = changed[0];
  for (const i of changed.slice(1)) {
    if (i - last - 1 > 2 * ctx) { blocks.push([first, last]); first = i; }
    last = i;
  }
  blocks.push([first, last]);
  return blocks.map(([f, l]) => {
    const lo = Math.max(0, f - ctx), hi = Math.min(edits.length - 1, l + ctx);
    const slice = edits.slice(lo, hi + 1);
    const aBefore = edits.slice(0, lo).filter((e) => e.op !== '+').length;
    const bBefore = edits.slice(0, lo).filter((e) => e.op !== '-').length;
    const aCount = slice.filter((e) => e.op !== '+').length;
    const bCount = slice.filter((e) => e.op !== '-').length;
    // git shows the nearest earlier "function-like" line (starts with a letter, _ or $) after the second @@
    let func = '';
    for (let i = aBefore - 1; i >= 0; i--) {
      if (/^[A-Za-z_$]/.test(A[i])) { func = A[i].replace(/\s+$/, '').slice(0, 80); break; }
    }
    return {
      func, aStart: aCount ? aBefore + 1 : aBefore, aCount, bStart: bCount ? bBefore + 1 : bBefore, bCount,
      lines: slice.map((e) => ({ op: e.op, text: e.op === '+' ? B[e.b] : A[e.a] })),
    };
  });
}

const range = (start, count) => (count === 1 ? `${start}` : `${start},${count}`);

export function formatHunks(hs) {
  let out = '';
  for (const h of hs) {
    out += `@@ -${range(h.aStart, h.aCount)} +${range(h.bStart, h.bCount)} @@${h.func ? ` ${h.func}` : ''}\n`;
    for (const { op, text } of h.lines) {
      const p = op === '=' ? ' ' : op;
      out += text.endsWith('\n') ? `${p}${text}` : `${p}${text}\n\\ No newline at end of file\n`;
    }
  }
  return out;
}

/** Count of added and removed lines (for --stat style summaries). */
export function countChanges(A, B) {
  let add = 0, del = 0;
  for (const e of diffEdits(A, B)) { if (e.op === '+') add++; else if (e.op === '-') del++; }
  return { add, del };
}

// ───────────────────────────── three-way merge ─────────────────────────────

/** Changed regions of `base` -> `other`: {s, e} are base line bounds, `lines` the replacement. */
function changes(base, other) {
  const out = [];
  let cur = null;
  let bpos = 0;
  for (const e of diffEdits(base, other)) {
    if (e.op === '=') { cur = null; bpos = e.a + 1; continue; }
    if (!cur) { cur = { s: e.op === '-' ? e.a : bpos, e: e.op === '-' ? e.a : bpos, lines: [] }; out.push(cur); }
    if (e.op === '-') { cur.e = e.a + 1; bpos = e.a + 1; } else cur.lines.push(other[e.b]);
  }
  return out;
}

const withEol = (lines) => (lines.length && !lines[lines.length - 1].endsWith('\n')
  ? [...lines.slice(0, -1), `${lines[lines.length - 1]}\n`] : lines);

const same = (x, y) => x.length === y.length && x.every((l, n) => l === y[n]);

/** Split a conflict into finer ones around lines both sides share (git's "zealous" refinement). */
function refine(mine, theirs) {
  if (!mine.length || !theirs.length) return [{ t: 'conflict', mine, theirs }];
  const out = [];
  let m = [], t = [], common = [];
  const flush = () => {
    if (m.length || t.length) { out.push({ t: 'text', lines: common }, { t: 'conflict', mine: m, theirs: t }); common = []; m = []; t = []; }
  };
  for (const e of diffEdits(mine, theirs)) {
    if (e.op === '=') { if (m.length || t.length) flush(); common.push(mine[e.a]); }
    else if (e.op === '-') m.push(mine[e.a]);
    else t.push(theirs[e.b]);
  }
  flush();
  out.push({ t: 'text', lines: common });
  return out;
}

/**
 * diff3: apply both sides' changes to `base`. Overlapping or touching changes that differ are conflicts.
 * Like git (xdiff "zealous" level): conflicts are refined around shared lines, then conflicts separated by
 * three or fewer unchanged lines are fused into one.
 */
export function merge3(base, ours, theirs, labels = {}) {
  const lo = labels.ours ?? 'ours', lt = labels.theirs ?? 'theirs';
  const co = changes(base, ours), ct = changes(base, theirs);
  const region = (side, s, e) => {
    const lines = [];
    let p = s;
    for (const c of side) { lines.push(...base.slice(p, c.s), ...c.lines); p = c.e; }
    lines.push(...base.slice(p, e));
    return lines;
  };
  let seq = [];                       // alternating plain text and entries (clean | conflict)
  let pos = 0, i = 0, j = 0;
  while (i < co.length || j < ct.length) {
    const pickOurs = j >= ct.length || (i < co.length && co[i].s <= ct[j].s);
    let s = pickOurs ? co[i].s : ct[j].s;
    let e = pickOurs ? co[i].e : ct[j].e;
    const mo = [], mt = [];
    if (pickOurs) mo.push(co[i++]); else mt.push(ct[j++]);
    for (let grew = true; grew;) {    // absorb every change that overlaps or touches the cluster
      grew = false;
      while (i < co.length && co[i].s <= e) { e = Math.max(e, co[i].e); mo.push(co[i++]); grew = true; }
      while (j < ct.length && ct[j].s <= e) { e = Math.max(e, ct[j].e); mt.push(ct[j++]); grew = true; }
    }
    seq.push({ t: 'text', lines: base.slice(pos, s) });
    pos = e;
    const baseR = base.slice(s, e), mine = region(mo, s, e), other = region(mt, s, e);
    if (!mt.length || same(mine, other) || same(other, baseR)) seq.push({ t: 'clean', lines: mine });
    else if (!mo.length || same(mine, baseR)) seq.push({ t: 'clean', lines: other });
    else seq.push(...refine(mine, other));
  }
  seq.push({ t: 'text', lines: base.slice(pos) });

  // fuse neighbouring conflicts that only a few common lines apart (entries are never fused across a clean change)
  const fused = [];
  for (const item of seq) {
    const prev = fused[fused.length - 1], before = fused[fused.length - 2];
    if (item.t === 'text' && prev?.t === 'text') {      // coalesce adjacent plain text
      fused[fused.length - 1] = { t: 'text', lines: [...prev.lines, ...item.lines] };
    } else if (item.t === 'conflict' && prev?.t === 'text' && prev.lines.length <= 3 && before?.t === 'conflict') {
      fused.pop(); fused.pop();
      fused.push({ t: 'conflict', mine: [...before.mine, ...prev.lines, ...item.mine],
        theirs: [...before.theirs, ...prev.lines, ...item.theirs] });
    } else fused.push(item);
  }

  const out = [];
  let conflicts = 0;
  for (const item of fused) {
    if (item.t === 'conflict') {
      conflicts++;
      out.push(`<<<<<<< ${lo}\n`, ...withEol(item.mine), '=======\n', ...withEol(item.theirs), `>>>>>>> ${lt}\n`);
    } else out.push(...item.lines);
  }
  return { lines: out, conflicts };
}
