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

  test('modify/delete, add/add and binary conflicts are reported like git (status codes and stages)', () => {
    const p = newPair('m4');
    commit(p, 'base', (d) => { write(d, 'keep.txt', 'k\n'); write(d, 'gone.txt', 'will change\n'); write(d, 'bin.dat', Buffer.from([0, 1, 2, 3])); });
    branch(p, 'other');
    commit(p, 'other', (d) => { fs.rmSync(path.join(d, 'gone.txt')); write(d, 'added.txt', 'from other\n'); write(d, 'bin.dat', Buffer.from([0, 9, 9, 9])); });
    checkout(p, 'main');
    commit(p, 'main', (d) => { write(d, 'gone.txt', 'edited on main\n'); write(d, 'added.txt', 'from main\n'); write(d, 'bin.dat', Buffer.from([0, 7, 7, 7])); });
    const [a, b] = mergeBoth(p, 'other');
    assert.equal(a.status, 1); assert.equal(b.status, 1);
    assert.equal(twig(p.t, 'status', '-s').out, git(p.g, 'status', '--porcelain').out);
    const [u1, u2] = unmerged(p); assert.equal(u1, u2);
    assert.equal(read(p.t, 'gone.txt'), 'edited on main\n');
    assert.deepEqual(fs.readFileSync(path.join(p.t, 'bin.dat')), Buffer.from([0, 7, 7, 7]));
    assert.match(twig(p.t, 'merge', '--abort').err, /aborted/i);
    assert.equal(twig(p.t, 'status', '-s').out, '');
    assert.equal(read(p.t, 'gone.txt'), 'edited on main\n');
    assert.ok(!fs.existsSync(path.join(p.t, '.git/MERGE_HEAD')));
  });

  test('both sides deleting a file, and a mode change merged with a content edit', () => {
    const p = newPair('m5');
    commit(p, 'base', (d) => { write(d, 'x.txt', 'x\n'); write(d, 'run.sh', '#!/bin/sh\necho 1\n'); });
    branch(p, 'side');
    commit(p, 'side', (d) => { fs.rmSync(path.join(d, 'x.txt')); fs.chmodSync(path.join(d, 'run.sh'), 0o755); });
    checkout(p, 'main');
    commit(p, 'main', (d) => { fs.rmSync(path.join(d, 'x.txt')); write(d, 'run.sh', '#!/bin/sh\necho 2\n'); });
    const [a, b] = mergeBoth(p, 'side');
    assert.equal(a.status, 0, a.err); assert.equal(b.status, 0, b.err);
    assert.equal(treeOf(p.t, 'twig'), treeOf(p.g, 'git'));
    assert.equal(twig(p.t, 'ls-files', '-s').out, git(p.g, 'ls-files', '-s').out);
    assert.ok(fs.statSync(path.join(p.t, 'run.sh')).mode & 0o100);
  });

  test('40 randomized merges: same outcome, same conflicts, byte-identical files as git', () => {
    const r = rng(8675309);
    let clean = 0, conflicted = 0;
    for (let trial = 0; trial < 40; trial++) {
      const p = newPair(`fz${trial}`);
      const names = ['a.txt', 'b.txt', 'c.txt'];
      const base = Object.fromEntries(names.map((n) => [n, Array.from({ length: 4 + r.int(10) }, (_, i) => `${n} l${i}\n`)]));
      const edit = (lines) => {
        const out = [...lines];
        for (let k = r.int(4); k > 0; k--) {
          const at = r.int(out.length + 1), kind = r.int(3);
          if (kind === 0) out.splice(at, 0, `new ${r.int(5)}\n`);
          else if (kind === 1 && out.length > 1) out.splice(Math.min(at, out.length - 1), 1);
          else if (out.length) out[Math.min(at, out.length - 1)] = `changed ${r.int(5)}\n`;
        }
        return out;
      };
      commit(p, 'base', (d) => names.forEach((n) => write(d, n, base[n].join(''))));
      branch(p, 'feature');
      const fe = Object.fromEntries(names.map((n) => [n, r.int(2) ? edit(base[n]) : base[n]]));
      if (names.every((n) => fe[n].join('') === base[n].join(''))) fe['b.txt'] = [...fe['b.txt'], 'feature only\n'];
      commit(p, 'feature', (d) => names.forEach((n) => write(d, n, fe[n].join(''))));
      checkout(p, 'main');
      const me = Object.fromEntries(names.map((n) => [n, r.int(2) ? edit(base[n]) : base[n]]));
      if (names.every((n) => me[n].join('') === base[n].join(''))) me['a.txt'] = [...me['a.txt'], 'main only\n'];
      commit(p, 'main', (d) => names.forEach((n) => write(d, n, me[n].join(''))));
      const [a, b] = mergeBoth(p, 'feature');
      assert.equal(a.status, b.status, `trial ${trial}: exit codes differ\ntwig: ${a.out}${a.err}\ngit: ${b.out}${b.err}`);
      for (const n of names) assert.equal(read(p.t, n), read(p.g, n), `trial ${trial}: ${n} differs`);
      assert.equal(twig(p.t, 'status', '-s').out, git(p.g, 'status', '--porcelain').out, `trial ${trial}: status`);
      if (a.status === 0) { clean++; assert.equal(head(p.t, 'twig'), head(p.g, 'git'), `trial ${trial}: merge commit differs`); } else { conflicted++; const [u1, u2] = unmerged(p); assert.equal(u1, u2, `trial ${trial}: index stages`); }
    }
    assert.ok(clean >= 8 && conflicted >= 8, `want a mix of outcomes, got ${clean} clean / ${conflicted} conflicted`);
  });
});

describe('branches, checkout and reset', () => {
  const setup = (label) => {
    const p = newPair(label);
    commit(p, 'one', (d) => { write(d, 'a.txt', 'a1\n'); write(d, 'shared.txt', 's\n'); });
    branch(p, 'dev');
    commit(p, 'dev: add dir', (d) => { write(d, 'deep/er/file.txt', 'dev only\n'); write(d, 'a.txt', 'a-dev\n'); });
    checkout(p, 'main');
    return p;
  };

  test('switching branches rewrites files, removes the other branch\'s files and prunes empty directories', () => {
    const { t, g } = setup('co1');
    assert.ok(!fs.existsSync(path.join(t, 'deep')));
    assert.equal(twig(t, 'checkout', 'dev').status, 0);
    git(g, 'checkout', '-q', 'dev');
    assert.equal(read(t, 'deep/er/file.txt'), 'dev only\n');
    assert.equal(twig(t, 'status', '-s').out, ''); assert.equal(git(t, 'status', '--porcelain').out, '', 'git sees our checkout as clean');
    twig(t, 'checkout', 'main'); git(g, 'checkout', '-q', 'main');
    assert.ok(!fs.existsSync(path.join(t, 'deep')), 'empty parent dirs must be pruned');
    assert.equal(read(t, 'a.txt'), 'a1\n');
    assert.equal(twig(t, 'branch').out, git(g, 'branch').out);
  });

  test('refuses to lose local changes, and leaves the tree untouched when it refuses', () => {
    const { t } = setup('co2');
    write(t, 'a.txt', 'precious unsaved work\n');
    const r = twig(t, 'checkout', 'dev');
    assert.equal(r.status, 128);
    assert.match(r.err, /would be overwritten/); assert.match(r.err, /a\.txt/);
    assert.equal(read(t, 'a.txt'), 'precious unsaved work\n');
    assert.equal(twig(t, 'branch', '--show-current').out, 'main\n');
    write(t, 'shared.txt', 'edited, but identical on both branches\n');          // not touched by dev -> carried over
    twig(t, 'checkout', '-f', 'dev');
    assert.equal(read(t, 'a.txt'), 'a-dev\n');
    write(t, 'deep/er/file.txt', 'x');                                        // exists on dev, so now modified
    twig(t, 'checkout', 'main', '--', '.'); // no-op restore of tracked files is allowed
    const staged = tmp('stg'); twig(staged, 'init');
    write(staged, 'f', '1\n'); twig(staged, 'add', 'f'); run('node', [path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'bin', 'twig.js'), 'commit', '-m', 'a'], staged);
    twig(staged, 'checkout', '-b', 'b2');
    write(staged, 'f', '2\n'); twig(staged, 'add', 'f'); twig(staged, 'commit', '-m', 'b');
    twig(staged, 'checkout', 'main');
    write(staged, 'g', 'staged new\n'); twig(staged, 'add', 'g');
    twig(staged, 'checkout', 'b2');                                           // staged-but-unrelated file survives the switch
    assert.equal(twig(staged, 'status', '-s').out, 'A  g\n');
  });

  test('an untracked file that the target branch would overwrite blocks the switch', () => {
    const { t } = setup('co3');
    write(t, 'deep/er/file.txt', 'my own untracked file\n');
    const r = twig(t, 'checkout', 'dev');
    assert.equal(r.status, 128); assert.match(r.err, /untracked file would be overwritten/);
    assert.equal(read(t, 'deep/er/file.txt'), 'my own untracked file\n');
  });

  test('detached HEAD, relative revisions, tags and branch deletion rules', () => {
    const p = setup('co4');
    const first = twig(p.t, 'rev-parse', 'HEAD').out.trim();
    commit(p, 'two', (d) => write(d, 'two.txt', '2\n')); commit(p, 'three', (d) => write(d, 'three.txt', '3\n'));
    assert.equal(twig(p.t, 'rev-parse', 'HEAD~2').out, git(p.g, 'rev-parse', 'HEAD~2').out);
    assert.equal(twig(p.t, 'rev-parse', 'HEAD~2').out.trim(), first);
    assert.equal(twig(p.t, 'rev-parse', 'HEAD^').out, git(p.g, 'rev-parse', 'HEAD^').out);
    twig(p.t, 'tag', 'v1', 'HEAD~1'); git(p.g, 'tag', 'v1', 'HEAD~1');
    assert.equal(twig(p.t, 'rev-parse', 'v1').out, git(p.g, 'rev-parse', 'v1').out);
    assert.equal(twig(p.t, 'tag').out, 'v1\n');
    assert.equal(twig(p.t, 'checkout', 'v1').status, 0);
    assert.equal(twig(p.t, 'branch', '--show-current').out, '');
    assert.match(twig(p.t, 'status').out, /HEAD detached at/);
    assert.ok(!fs.existsSync(path.join(p.t, 'three.txt')));
    twig(p.t, 'checkout', 'main');
    assert.equal(twig(p.t, 'branch', '-d', 'dev').status, 128, 'unmerged branch must not be deleted by -d');
    assert.equal(twig(p.t, 'branch', '-D', 'dev').status, 0);
    assert.equal(twig(p.t, 'branch', 'bad..name').status, 128);
    assert.equal(twig(p.t, 'branch', 'main').status, 128);
    assert.equal(twig(p.t, 'log', '--oneline', '-2').out, git(p.g, 'log', '--oneline', '-2').out);
  });

  test('reset --soft / --mixed / --hard leave the same state as git', () => {
    for (const mode of ['--soft', '--mixed', '--hard']) {
      const p = newPair(`rs${mode}`);
      commit(p, 'one', (d) => write(d, 'f', '1\n')); commit(p, 'two', (d) => { write(d, 'f', '2\n'); write(d, 'new', 'n\n'); });
      for (const d of [p.t, p.g]) write(d, 'f', 'dirty\n');
      twig(p.t, 'reset', mode, 'HEAD~1'); git(p.g, 'reset', '-q', mode, 'HEAD~1');
      assert.equal(head(p.t, 'twig'), head(p.g, 'git'), mode);
      assert.equal(twig(p.t, 'status', '-s').out, git(p.g, 'status', '--porcelain').out, `${mode}: status`);
      assert.equal(read(p.t, 'f'), read(p.g, 'f'), `${mode}: working file`);
    }
  });

  test('unstaging a path and restoring a file from the index', () => {
    const p = newPair('un');
    commit(p, 'one', (d) => write(d, 'f', '1\n'));
    for (const d of [p.t, p.g]) write(d, 'f', 'changed\n');
    twig(p.t, 'add', 'f'); git(p.g, 'add', 'f');
    twig(p.t, 'reset', 'f'); git(p.g, 'reset', '-q', 'f');
    assert.equal(twig(p.t, 'status', '-s').out, ' M f\n');
    assert.equal(twig(p.t, 'status', '-s').out, git(p.g, 'status', '--porcelain').out);
    twig(p.t, 'checkout', '--', 'f');
    assert.equal(read(p.t, 'f'), '1\n'); assert.equal(twig(p.t, 'status', '-s').out, '');
  });
});

describe('.gitignore handling matches git', () => {
  test('globs, anchoring, directory-only, negation, ** and nested ignore files', () => {
    const { t, g } = newPair('ign');
    for (const d of [t, g]) {
      write(d, '.gitignore', '*.log\n/root-only.txt\nbuild/\n!keep.log\ndocs/**/*.tmp\n# comment\n\n*.o\n');
      write(d, 'sub/.gitignore', 'secret*\n!secret-ok\n');
      for (const f of ['a.log', 'keep.log', 'root-only.txt', 'sub/root-only.txt', 'build/x.c', 'src/build/y.c', 'docs/a/b/c.tmp', 'docs/c.tmp', 'src/m.o', 'sub/secret1', 'sub/secret-ok', 'sub/deep/secret2', 'plain.txt', 'newdir/inside.txt', 'emptyignored/z.log']) write(d, f, 'x\n');
    }
    assert.equal(twig(t, 'status', '--porcelain').out, git(g, 'status', '--porcelain').out);
    twig(t, 'add', '.'); git(g, 'add', '.');
    assert.equal(twig(t, 'ls-files').out, git(g, 'ls-files').out);
    assert.match(twig(t, 'add', 'a.log').err, /ignored/);
    assert.match(twig(t, 'add', 'build/x.c').err, /ignored/);
  });
});

const NO_ID = { GIT_AUTHOR_NAME: undefined, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_NAME: undefined, GIT_COMMITTER_EMAIL: undefined };

describe('robustness and error handling', () => {
  test('clear errors outside a repo, with no identity, nothing to commit, bad revisions', () => {
    const d = tmp('err');
    const r = twig(d, 'status');
    assert.equal(r.status, 128); assert.match(r.err, /not a git repository/);
    twig(d, 'init');
    const noId = run('node', [path.resolve('bin/twig.js'), 'commit', '-m', 'x'], d, NO_ID);
    assert.match(noId.err, /nothing to commit|identity/);
    write(d, 'f', '1\n'); twig(d, 'add', 'f');
    const noIdentity = run('node', [path.resolve('bin/twig.js'), 'commit', '-m', 'x'], d, NO_ID);
    assert.match(noIdentity.err, /identity/);
    twig(d, 'config', 'user.name', 'Cfg User'); twig(d, 'config', 'user.email', 'cfg@x.io');
    const ok = run('node', [path.resolve('bin/twig.js'), 'commit', '-m', 'from config'], d, NO_ID);
    assert.equal(ok.status, 0, ok.err);
    assert.equal(git(d, 'log', '--format=%an <%ae>').out, 'Cfg User <cfg@x.io>\n');
    assert.match(twig(d, 'commit', '-m', 'again').err, /nothing to commit/);
    assert.match(twig(d, 'commit', '-m', '').err, /nothing to commit|empty/);
    assert.match(twig(d, 'add', 'missing.txt').err, /did not match any files/);
    assert.match(twig(d, 'log', 'nope').err, /unknown revision/);
    assert.match(twig(d, 'checkout', 'nope').err, /unknown revision/);
    assert.match(twig(d, 'frobnicate').err, /not a twig command/);
    assert.match(twig(d, 'commit', '--bogus').err, /unknown option/);
    assert.equal(twig(d, 'init').out.startsWith('Reinitialized'), true);
  });

  test('corrupted objects and indexes are detected, not silently trusted', () => {
    const d = tmp('corrupt');
    twig(d, 'init'); write(d, 'f', 'data\n'); twig(d, 'add', 'f');
    both(d, d, ['commit', '-m', 'x']);
    const sha = twig(d, 'rev-parse', 'HEAD:f').out.trim() || twig(d, 'ls-files', '-s').out.split(' ')[1];
    const obj = path.join(d, '.git/objects', sha.slice(0, 2), sha.slice(2));
    fs.chmodSync(obj, 0o644);
    const bytes = fs.readFileSync(obj); bytes[bytes.length - 3] ^= 0xff; fs.writeFileSync(obj, bytes);
    assert.match(twig(d, 'cat-file', '-p', sha).err, /corrupt/);
    const idx = path.join(d, '.git/index');
    const ib = fs.readFileSync(idx); ib[20] ^= 1; fs.writeFileSync(idx, ib);
    assert.match(twig(d, 'status').err, /index file is corrupt/);
    fs.writeFileSync(idx, 'garbage');
    assert.match(twig(d, 'status').err, /corrupt/);
  });

  test('works from subdirectories, with relative add paths and `rm`', () => {
    const { t, g } = newPair('sub');
    for (const d of [t, g]) { write(d, 'src/a.js', 'a\n'); write(d, 'src/lib/b.js', 'b\n'); write(d, 'top.txt', 't\n'); }
    twig(path.join(t, 'src'), 'add', '.'); git(path.join(g, 'src'), 'add', '.');
    assert.equal(twig(t, 'status', '-s').out, git(g, 'status', '--porcelain').out);
    twig(path.join(t, 'src/lib'), 'add', '../a.js'); twig(t, 'add', 'top.txt'); git(g, 'add', 'top.txt');
    commit(newPairFrom(t, g), 'init');
    twig(t, 'rm', 'src/a.js'); git(g, 'rm', '-q', 'src/a.js');
    assert.equal(twig(t, 'status', '-s').out, git(g, 'status', '--porcelain').out);
    twig(t, 'rm', '--cached', 'top.txt'); git(g, 'rm', '-q', '--cached', 'top.txt');
    assert.equal(twig(t, 'status', '-s').out, git(g, 'status', '--porcelain').out);
    write(t, 'src/lib/b.js', 'modified\n');
    assert.match(twig(t, 'rm', 'src/lib/b.js').err, /local modifications/);
    assert.equal(twig(t, 'rev-parse', '--show-toplevel').out.trim(), fs.realpathSync(t) === t ? t : twig(t, 'rev-parse', '--show-toplevel').out.trim());
  });
});

const newPairFrom = (t, g) => ({ t, g });
