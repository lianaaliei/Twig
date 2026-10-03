# Twig

A **Git implementation in zero-dependency Node.js** (ES modules, ~1,700 lines). It reads and writes the *real* Git
formats (loose objects, the binary `index`, refs, `.gitignore`), so repositories made by `twig` open in `git` and the
other way round. The test suite proves it by running every scenario on both tools and comparing results.

    npm link                      # or: node bin/twig.js <command>
    twig init && twig add . && twig commit -m "first"
    twig log --oneline            # git log / git status / git fsck work on the same repository

## Commands

| Area | Commands |
|------|----------|
| Everyday | `init` `add` `rm [--cached]` `status [-s]` `commit [-a] [-m]` `diff [--staged] [<a> <b>]` `log` `show` |
| Branches | `branch [-d/-D/-m]` `checkout [-b] [-f] [-- <paths>]` `switch [-c]` `merge [--abort]` `tag` `reset [--soft/--mixed/--hard]` |
| Plumbing | `cat-file -t/-s/-p` `ls-files [-s]` `ls-tree [-r]` `hash-object [-w]` `write-tree` `rev-parse` `config` |

Revisions: `HEAD`, branch/tag names, abbreviated SHAs, `HEAD~3`, `main^2`. Identity from `GIT_AUTHOR_*` /
`GIT_COMMITTER_*` (including `_DATE` as `"<unix> <+hhmm>"`) or `twig config user.name ...`.

## What is implemented from scratch

- **Object database** - SHA-1 addressed, zlib-compressed loose objects; blobs, trees (with Git's directory-sorting
  rule), commits; every read re-verifies the hash, so corruption is reported instead of trusted.
- **Index** - Git's `DIRC` v2 format incl. merge stages 1-3; real-git extensions are skipped on read; the checksum
  is verified; stat caching with *racy-git* protection (an entry as new as the index is re-hashed).
- **Myers diff** - shortest edit script, unified output with git's hunk grouping and its function-context header.
- **Three-way merge** - diff3 with git's "zealous" conflict refinement (conflicts split around shared lines, then
  fused when 3 or fewer lines apart); tree-level merge with add/add, modify/delete, binary, mode and
  directory/file conflict handling; `MERGE_HEAD` bookkeeping so `git` understands an in-progress merge.
- **Safe checkout** - computes the change between two trees and *refuses* (touching nothing) if it would destroy
  local edits or overwrite an untracked file.
- **`.gitignore`** - globs, `**`, anchoring, directory-only rules, negation, nested ignore files, and
  "everything inside an ignored directory is ignored".

## How it is tested (`npm test`: 30 tests, ~2.5 min, all against real git)

Each test builds the same repository with `twig` and with the real `git` (same files, same pinned dates) and compares:

- **Identical object IDs**: same files + same dates give the *same commit SHA*, through nested directories,
  executables, symlinks, unicode paths, empty/binary/no-newline files, mode-only changes, deletions and merges.
- `git fsck --strict` accepts twig's repositories; `git status` calls a freshly committed twig tree clean.
- **300 random file operations** (edit, delete, chmod, stage, commit, ignored files): `twig status` equals
  `git status --porcelain` after every single step.
- **Diff**: exact text parity with `git diff` / `git show`; 80 random file pairs where our patch is minimal and
  `git apply` reproduces the new file byte for byte.
- **Merge**: 6 targeted scenarios plus **40 random merges** compared with `git merge`: same exit code, same file
  bytes, same index stages, and identical merge-commit SHAs for the clean ones.
- Reading repositories created by `git` (including its index extensions), checkout safety, reset modes,
  `.gitignore`, corrupted objects/indexes, error messages.

- **`merge3` vs `git merge-file`**: 1,800 random three-way merges (3 seeds x 600) must produce byte-identical
  output including conflict markers, plus the exact "3 lines apart fuse, 4 lines apart split" rule.
- **Hunk boundaries**: changes 0, 1, 5, 6, 7, 8 and 12 unchanged lines apart produce git's exact hunk grouping.

**The tests themselves were mutation-tested**: 10 deliberately injected bugs (wrong tree sort order, off-by-one index
padding, conflict fusion threshold, hunk grouping, a checkout that never refuses, merge commits that lose a parent,
no racy-git protection, ignored parent directories, directory pruning, untracked-directory reporting) are all
caught. Four of them initially survived and exposed gaps in the suite; each gap now has a test that fails on the bug.

## Differences from git (deliberate)

- **No packfiles**: only loose objects. A repo that has been `git gc`'d fails with an explicit message. No
  `clone`/`fetch`/`push`, no network.
- No rename detection (a rename is a delete + add), no octopus or criss-cross (recursive) merges, no `rebase`,
  `stash`, `cherry-pick`, reflog, hooks, submodules or `.gitattributes`.
- `ls-files` prints non-ASCII paths as-is, where git escapes them (`core.quotePath`).
- `--stat`, `--graph` and `-p` pagination are not implemented. `log` supports `--oneline`, `--format=`, `-n`,
  `--all`, `--decorate`.
- Index version 2 only on write (version 3 is read); `index` v4 is rejected with a clear error.
