import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { merge3 } from '../src/diff.js';
import { rng, tmp } from './helpers.js';

/** Random three-way merges: our diff3 must produce exactly what `git merge-file` produces, markers included. */
describe('merge3 vs `git merge-file`', () => {
  for (const seed of [11, 2024, 777]) {
    test(`600 random merges (seed ${seed}): byte-identical output and conflict count`, () => {
      const dir = tmp('mf');
      const r = rng(seed);
      const edit = (lines) => {
        const out = [...lines];
        for (let k = r.int(4); k > 0; k--) {
          const at = r.int(out.length + 1), kind = r.int(3);
          if (kind === 0) out.splice(at, 0, `new ${r.int(6)}\n`);
          else if (kind === 1 && out.length) out.splice(Math.min(at, out.length - 1), 1 + r.int(2));
          else if (out.length) out[Math.min(at, out.length - 1)] = `changed ${r.int(6)}\n`;
        }
        return out;
      };
      const stats = { clean: 0, conflict: 0 };
      for (let n = 0; n < 600; n++) {
        const base = Array.from({ length: 3 + r.int(14) }, (_, i) => `l${i}\n`);
        const ours = edit(base), theirs = edit(base);
        for (const [f, v] of [['o', ours], ['b', base], ['t', theirs]]) fs.writeFileSync(path.join(dir, f), v.join(''));
        const g = spawnSync('git', ['merge-file', '-p', '-L', 'ours', '-L', 'base', '-L', 'theirs', 'o', 'b', 't'], { cwd: dir, encoding: 'utf8' });
        const mine = merge3(base, ours, theirs, { ours: 'ours', theirs: 'theirs' });
        assert.equal(mine.lines.join(''), g.stdout, `base=${JSON.stringify(base)}\nours=${JSON.stringify(ours)}\ntheirs=${JSON.stringify(theirs)}`);
        assert.equal(mine.conflicts, g.status);
        mine.conflicts ? stats.conflict++ : stats.clean++;
      }
      assert.ok(stats.clean > 200 && stats.conflict > 100, JSON.stringify(stats));
    });
  }

  test('conflicts three lines apart are fused into one, four lines apart stay separate (as in git)', () => {
    const base = ['a\n', 'x1\n', 'k1\n', 'k2\n', 'k3\n', 'x2\n', 'z\n'];
    const ours = ['a\n', 'O1\n', 'k1\n', 'k2\n', 'k3\n', 'O2\n', 'z\n'];
    const theirs = ['a\n', 'T1\n', 'k1\n', 'k2\n', 'k3\n', 'T2\n', 'z\n'];
    assert.equal(merge3(base, ours, theirs).conflicts, 1);
    const base4 = ['a\n', 'x1\n', 'k1\n', 'k2\n', 'k3\n', 'k4\n', 'x2\n', 'z\n'];
    const o4 = ['a\n', 'O1\n', 'k1\n', 'k2\n', 'k3\n', 'k4\n', 'O2\n', 'z\n'];
    const t4 = ['a\n', 'T1\n', 'k1\n', 'k2\n', 'k3\n', 'k4\n', 'T2\n', 'z\n'];
    assert.equal(merge3(base4, o4, t4).conflicts, 2);
    for (const [b, o, t] of [[base, ours, theirs], [base4, o4, t4]]) {
      const dir = tmp('mf2');
      for (const [f, v] of [['o', o], ['b', b], ['t', t]]) fs.writeFileSync(path.join(dir, f), v.join(''));
      const g = spawnSync('git', ['merge-file', '-p', '-L', 'ours', '-L', 'base', '-L', 'theirs', 'o', 'b', 't'], { cwd: dir, encoding: 'utf8' });
      assert.equal(merge3(b, o, t, { ours: 'ours', theirs: 'theirs' }).lines.join(''), g.stdout);
    }
  });
});
