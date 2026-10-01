import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, test } from 'node:test';
import { both, git, newPair, read, rng, run, tmp, twig, write } from './helpers.js';

const sameOut = (a, b, msg) => assert.equal(a.out, b.out, msg);

describe('object formats are byte-identical to git', () => {
  test('same files + same dates => the same commit SHAs, through nested dirs, modes, symlinks and deletions', () => {
    const { t, g } = newPair('sha');
    const step = (mut, msg) => {
      for (const d of [t, g]) mut(d);
      both(t, g, ['add', '-A'], ['add', '-A']);
      both(t, g, ['commit', '-m', msg], ['commit', '-q', '-m', msg]);
      assert.equal(twig(t, 'rev-parse', 'HEAD').out, git(g, 'rev-parse', 'HEAD').out, `HEAD differs after "${msg}"`);
    };
    step((d) => { write(d, 'README.md', '# hi\n'); write(d, 'src/main.js', 'console.log(1)\n'); write(d, 'src/lib/util.js', 'export {}\n'); }, 'one');
    step((d) => { write(d, 'run.sh', '#!/bin/sh\necho hi\n', 0o755); write(d, 'a b.txt', 'space in name\n'); }, 'two: exec + spaces');
    step((d) => { fs.symlinkSync('README.md', path.join(d, 'link')); write(d, 'ünï/çödé.txt', 'unicode path ✓\n'); }, 'three: symlink + unicode');
    step((d) => { write(d, 'README.md', '# hi\nmore\n'); fs.rmSync(path.join(d, 'src/lib'), { recursive: true }); }, 'four: edit + delete dir');
    step((d) => { write(d, 'empty', ''); write(d, 'bin.dat', Buffer.from([0, 255, 1, 254, 0])); write(d, 'noeol', 'no trailing newline'); }, 'five: empty/binary/noeol');
    step((d) => { fs.chmodSync(path.join(d, 'run.sh'), 0o644); }, 'six: mode change only');
    // A directory sorts as if its name ended in '/': 'dir.txt' < 'dir/' < 'dir0'. Getting this wrong changes the tree SHA.
    step((d) => { write(d, 'dir.txt', '1\n'); write(d, 'dir/inner', '2\n'); write(d, 'dir-x', '3\n'); write(d, 'dir0', '4\n'); write(d, 'dir/sub.txt', '5\n'); write(d, 'dir/sub/z', '6\n'); }, 'seven: dir vs file sort order');
    assert.equal(git(t, 'fsck', '--strict').status, 0, 'git must accept the tree ordering');
    assert.equal(twig(t, 'ls-files', '-s').out, git(g, '-c', 'core.quotePath=false', 'ls-files', '-s').out); // git quotes non-ASCII paths by default; twig prints them as-is
    sameOut(twig(t, 'log'), git(g, 'log'), 'full `log` output differs');
    sameOut(twig(t, 'log', '--oneline'), git(g, 'log', '--oneline'));
  });

  test('git accepts everything twig wrote: fsck --strict, status, and its own object reader', () => {
    const { t } = newPair('fsck');
    write(t, 'a/b/c.txt', 'deep\n'); write(t, 'x.sh', '#!/bin/sh\n', 0o755); fs.symlinkSync('x.sh', path.join(t, 'ln'));
    twig(t, 'add', '.'); both(t, t, ['commit', '-m', 'c1']);
    write(t, 'a/b/c.txt', 'deeper\n'); twig(t, 'add', '.'); both(t, t, ['commit', '-m', 'c2']);
    const fsck = git(t, 'fsck', '--strict', '--no-dangling');
    assert.equal(fsck.status, 0, fsck.err);
    assert.equal(git(t, 'status', '--porcelain').out, '');
    assert.equal(git(t, 'cat-file', '-p', 'HEAD:a/b/c.txt').out, 'deeper\n');
    assert.equal(git(t, 'log', '--format=%an|%ae|%cn|%s').out, 'Ada Lovelace|ada@example.com|Grace Hopper|c2\nAda Lovelace|ada@example.com|Grace Hopper|c1\n');
  });

  test('hash-object, cat-file and ls-tree agree with git on arbitrary bytes', () => {
    const { t, g } = newPair('plumb');
    const r = rng(5);
    for (let i = 0; i < 25; i++) {
      const buf = Buffer.from(Array.from({ length: r.int(300) }, () => r.int(256)));
      write(t, 'f', buf); write(g, 'f', buf);
      assert.equal(twig(t, 'hash-object', 'f').out, git(g, 'hash-object', 'f').out);
    }
    write(t, 'd/x', 'x\n'); write(t, 'y', 'y\n'); write(g, 'd/x', 'x\n'); write(g, 'y', 'y\n');
    twig(t, 'add', '.'); git(g, 'add', '.');
    assert.equal(twig(t, 'write-tree').out, git(g, 'write-tree').out);
    const tree = twig(t, 'write-tree').out.trim();
    sameOut(twig(t, 'ls-tree', '-r', tree), git(g, 'ls-tree', '-r', tree));
    sameOut(twig(t, 'ls-tree', tree), git(g, 'ls-tree', tree));
    sameOut(twig(t, 'cat-file', '-p', tree), git(g, 'cat-file', '-p', tree));
    assert.equal(twig(t, 'cat-file', '-t', tree).out, 'tree\n');
    assert.equal(twig(t, 'cat-file', '-s', tree).out, git(g, 'cat-file', '-s', tree).out);
  });
});

describe('twig reads repositories created by real git', () => {
  test('log, status, ls-files, checkout and diff on a git-made history (index has git extensions)', () => {
    const g = tmp('gitmade');
    git(g, 'init', '-q', '-b', 'main');
    const date = (n) => ({ GIT_AUTHOR_DATE: `${1700000000 + n * 100} +0000`, GIT_COMMITTER_DATE: `${1700000000 + n * 100} +0000` });
    const commit = (n, msg) => { git(g, 'add', '-A'); run('git', ['commit', '-q', '-m', msg], g, date(n)); };
    write(g, 'a.txt', 'one\n'); write(g, 'dir/b.txt', 'bee\n'); commit(1, 'first');
    git(g, 'checkout', '-q', '-b', 'feature');
    write(g, 'dir/c.txt', 'sea\n'); write(g, 'a.txt', 'one\ntwo\n'); commit(2, 'feature work');
    git(g, 'checkout', '-q', 'main'); write(g, 'z.txt', 'zed\n'); commit(3, 'main work');
    assert.equal(twig(g, 'status', '-s').out, '');
    sameOut(twig(g, 'ls-files', '-s'), git(g, 'ls-files', '-s'));
    sameOut(twig(g, 'log'), git(g, 'log'));
    sameOut(twig(g, 'log', 'feature', '--oneline'), git(g, 'log', 'feature', '--oneline'));
    assert.equal(twig(g, 'checkout', 'feature').status, 0);
    assert.equal(read(g, 'a.txt'), 'one\ntwo\n');
    assert.equal(git(g, 'status', '--porcelain').out, '', 'git must see the tree twig checked out as clean');
    assert.ok(!fs.existsSync(path.join(g, 'z.txt')));
    sameOut(twig(g, 'diff', 'main', 'feature'), git(g, 'diff', 'main', 'feature'));
    assert.equal(git(g, 'symbolic-ref', 'HEAD').out, 'refs/heads/feature\n');
  });

  test('a repository that only has packed objects fails with a clear message, not a crash', () => {
    const g = tmp('packed');
    git(g, 'init', '-q', '-b', 'main'); write(g, 'f', 'x\n'); git(g, 'add', '.');
    run('git', ['commit', '-q', '-m', 'm'], g); git(g, 'gc', '-q');
    const r = twig(g, 'log');
    assert.notEqual(r.status, 0);
    assert.match(r.err, /packfiles/);
  });
});

describe('status matches `git status --porcelain` under random edits', () => {
  test('300 random file operations, compared after every step', () => {
    const { t, g } = newPair('status');
    const r = rng(2024);
    const names = ['a.txt', 'b.txt', 'src/x.js', 'src/y.js', 'src/deep/z.js', 'docs/readme.md', 'new/one.txt', 'new/two.txt', 'build/out.o', 'solo'];
    write(t, '.gitignore', 'build/\n*.log\n'); write(g, '.gitignore', 'build/\n*.log\n');
    let compared = 0;
    for (let i = 0; i < 300; i++) {
      const name = r.pick(names), op = r.int(7);
      for (const d of [t, g]) {
        const f = path.join(d, name);
        if (op === 0 || op === 1) write(d, name, `content ${i}\n`);
        else if (op === 2) fs.rmSync(f, { force: true });
        else if (op === 3) write(d, 'debug.log', 'ignored\n');
        else if (op === 4 && fs.existsSync(f)) fs.chmodSync(f, fs.statSync(f).mode & 0o100 ? 0o644 : 0o755);
      }
      if (op === 4) { /* mode toggles hit both identically */ }
      if (op === 5) {
        const a = r.pick(['add -A', `add ${name}`, 'add .']);
        both(t, g, a.split(' '));
      }
      if (op === 6) {
        both(t, g, ['add', '-A']); const date = both(t, g, ['commit', '-q', '-m', `c${i}`], ['commit', '-q', '-m', `c${i}`]);
        void date;
      }
      const a = twig(t, 'status', '--porcelain').out;
      const b = git(g, '-c', 'status.renames=false', 'status', '--porcelain').out;
      assert.equal(a, b, `status diverged at step ${i} (op ${op} on ${name})`);
      compared++;
    }
    assert.equal(compared, 300);
  });
});
