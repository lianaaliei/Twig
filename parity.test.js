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
