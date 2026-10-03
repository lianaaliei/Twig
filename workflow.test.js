import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { both, git, newPair, read, rng, run, tmp, twig, write } from './helpers.js';

/** Apply the same mutation to both repos, stage everything and commit with identical dates. */
function commit(p, msg, mut) {
  for (const d of [p.t, p.g]) mut?.(d);
  both(p.t, p.g, ['add', '-A']);
  const [a, b] = both(p.t, p.g, ['commit', '-m', msg], ['commit', '-q', '-m', msg]);
  assert.equal(a.status, 0, `twig commit failed: ${a.err}`);
  assert.equal(b.status, 0, `git commit failed: ${b.err}`);
}
const branch = (p, name) => { twig(p.t, 'checkout', '-b', name); git(p.g, 'checkout', '-q', '-b', name); };
const checkout = (p, name) => { assert.equal(twig(p.t, 'checkout', name).status, 0); git(p.g, 'checkout', '-q', name); };
const head = (d, tool) => (tool === 'twig' ? twig : git)(d, 'rev-parse', 'HEAD').out.trim();
const treeOf = (d, tool) => (tool === 'twig' ? twig(d, 'cat-file', '-p', 'HEAD').out : git(d, 'cat-file', '-p', 'HEAD').out).split('\n')[0];
const parents = (d, tool) => (tool === 'twig' ? twig : git)(d, 'cat-file', '-p', 'HEAD').out.split('\n').filter((l) => l.startsWith('parent'));
const unmerged = (p) => [twig(p.t, 'ls-files', '-s').out.split('\n').filter((l) => l && !/ 0\t/.test(l)).join('\n'), git(p.g, 'ls-files', '-u').out.trim()];
const mergeBoth = (p, name) => both(p.t, p.g, ['merge', name], ['merge', '--no-edit', name]);

const doc = (n, tag = 'line') => Array.from({ length: n }, (_, i) => `${tag} ${i + 1}\n`).join('');

describe('merge against real `git merge`', () => {
  test('clean merge of disjoint and non-overlapping edits gives the identical merge commit', () => {
    const p = newPair('m1');
    commit(p, 'base', (d) => { write(d, 'a.txt', doc(20)); write(d, 'b.txt', 'b\n'); write(d, 'dir/c.txt', 'c\n'); });
    branch(p, 'feature');
    commit(p, 'feature edits', (d) => { write(d, 'a.txt', doc(20).replace('line 3\n', 'FEATURE 3\n')); write(d, 'new-feature.txt', 'f\n'); write(d, 'dir/c.txt', 'c from feature\n'); });
    checkout(p, 'main');
    commit(p, 'main edits', (d) => { write(d, 'a.txt', doc(20).replace('line 18\n', 'MAIN 18\n')); write(d, 'b.txt', 'b from main\n'); fs.rmSync(path.join(d, 'dir/c.txt')); write(d, 'dir/c.txt', 'c\n'); });
    const [a, b] = mergeBoth(p, 'feature');
    assert.equal(a.status, 0, a.err); assert.equal(b.status, 0, b.err);
    assert.equal(treeOf(p.t, 'twig'), treeOf(p.g, 'git'));
    assert.equal(head(p.t, 'twig'), head(p.g, 'git'), 'merge commit SHA must be identical (same message, parents, tree, dates)');
    assert.deepEqual(parents(p.t, 'twig'), parents(p.g, 'git'));
    for (const f of ['a.txt', 'b.txt', 'dir/c.txt', 'new-feature.txt']) assert.equal(read(p.t, f), read(p.g, f), f);
    assert.equal(git(p.t, 'fsck', '--strict').status, 0);
    assert.equal(twig(p.t, 'status', '-s').out, '');
  });

  test('fast-forward, already-up-to-date, and merging a branch into itself', () => {
    const p = newPair('m2');
    commit(p, 'base', (d) => write(d, 'f', '1\n'));
    branch(p, 'ahead');
    commit(p, 'ahead 1', (d) => write(d, 'f', '2\n')); commit(p, 'ahead 2', (d) => write(d, 'g', 'new\n'));
    checkout(p, 'main');
    const [ff] = mergeBoth(p, 'ahead');
    assert.match(ff.out, /Fast-forward/);
    assert.equal(head(p.t, 'twig'), head(p.g, 'git'));
    assert.equal(read(p.t, 'f'), '2\n');
    assert.match(twig(p.t, 'merge', 'ahead').out, /Already up to date/);
    assert.match(twig(p.t, 'merge', 'main').out, /Already up to date/);
  });

  test('content conflict: same markers, same index stages, same status; resolving yields a two-parent commit', () => {
    const p = newPair('m3');
    commit(p, 'base', (d) => write(d, 'f.txt', 'top\nshared line\nbottom\n'));
    branch(p, 'topic');
    commit(p, 'topic', (d) => write(d, 'f.txt', 'top\nTOPIC version\nbottom\n'));
    checkout(p, 'main');
    commit(p, 'main', (d) => write(d, 'f.txt', 'top\nMAIN version\nbottom\n'));
    const [a, b] = mergeBoth(p, 'topic');
    assert.equal(a.status, 1); assert.equal(b.status, 1);
    assert.match(a.out, /CONFLICT \(content\): Merge conflict in f\.txt/);
    assert.equal(read(p.t, 'f.txt'), read(p.g, 'f.txt'));
    assert.match(read(p.t, 'f.txt'), /<<<<<<< HEAD\nMAIN version\n=======\nTOPIC version\n>>>>>>> topic\n/);
    const [u1, u2] = unmerged(p); assert.equal(u1, u2);
    assert.equal(twig(p.t, 'status', '-s').out, git(p.g, 'status', '--porcelain').out);
    assert.equal(twig(p.t, 'status', '-s').out, 'UU f.txt\n');
    assert.match(twig(p.t, 'commit', '-m', 'x').err, /unresolved conflicts/);   // refuses to commit
    assert.match(twig(p.t, 'merge', 'topic').err, /not concluded/);
    for (const d of [p.t, p.g]) write(d, 'f.txt', 'top\nresolved\nbottom\n');
    twig(p.t, 'add', 'f.txt'); git(p.g, 'add', 'f.txt');
    assert.equal(twig(p.t, 'status', '-s').out, 'M  f.txt\n');
    both(p.t, p.g, ['commit'], ['commit', '-q', '--no-edit']);
    assert.equal(treeOf(p.t, 'twig'), treeOf(p.g, 'git'));
    assert.deepEqual(parents(p.t, 'twig'), parents(p.g, 'git'));
    assert.equal(parents(p.t, 'twig').length, 2);
    assert.equal(git(p.t, 'fsck', '--strict').status, 0);
  });
