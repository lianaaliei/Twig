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
