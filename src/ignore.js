import fs from 'node:fs';
import path from 'node:path';

/** .gitignore support: globs (* ? [..] **), leading / anchoring, trailing / for directories, ! negation. */
function globToRegex(pat, anchored) {
  let re = '';
  for (let i = 0; i < pat.length; i++) {
    const c = pat[i];
    if (c === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; }
      } else re += '[^/]*';
    } else if (c === '?') re += '[^/]';
    else if (c === '[') {
      const close = pat.indexOf(']', i + 2);
      if (close === -1) re += '\\[';
      else { re += `[${pat.slice(i + 1, close).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`; i = close; }
    } else if (c === '\\' && i + 1 < pat.length) re += pat[++i].replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
    else re += c.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  }
  return new RegExp(anchored ? `^${re}$` : `(?:^|/)${re}$`);
}

function parseRules(text, base) {
  const rules = [];
  for (let line of text.split('\n')) {
    line = line.replace(/\r$/, '').replace(/(?<!\\)\s+$/, '');
    if (!line || line.startsWith('#')) continue;
    const negate = line.startsWith('!');
    if (negate) line = line.slice(1);
    const dirOnly = line.endsWith('/');
    if (dirOnly) line = line.slice(0, -1);
    const anchored = line.includes('/');
    if (line.startsWith('/')) line = line.slice(1);
    if (line) rules.push({ re: globToRegex(line, anchored), negate, dirOnly, base });
  }
  return rules;
}

export class IgnoreStack {
  constructor(rules = []) { this.rules = rules; }

  static load(root) {
    const rules = [];
    for (const f of [path.join(root, '.git', 'info', 'exclude'), path.join(root, '.gitignore')]) {
      if (fs.existsSync(f)) rules.push(...parseRules(fs.readFileSync(f, 'utf8'), ''));
    }
    return new IgnoreStack(rules);
  }

  /** The stack to use inside `relDir`: adds that directory's own .gitignore. */
  enter(root, relDir) {
    const f = path.join(root, relDir, '.gitignore');
    if (!relDir || !fs.existsSync(f)) return this;
    return new IgnoreStack([...this.rules, ...parseRules(fs.readFileSync(f, 'utf8'), `${relDir}/`)]);
  }

  ignored(rel, isDir) {
    let result = false;
    for (const r of this.rules) {
      if (!rel.startsWith(r.base) || (r.dirOnly && !isDir)) continue;
      if (r.re.test(rel.slice(r.base.length))) result = !r.negate;
    }
    return result;
  }
}
