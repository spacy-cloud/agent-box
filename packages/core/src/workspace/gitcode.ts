import { lstat, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { runGit } from './git.js';

/**
 * Places inside a work tree from which git on the host runs code, found in the git configuration
 * that applies to the repository (system, global, the repository's own and the worktree's, with
 * includes):
 * - the hooks directory of `core.hooksPath` (husky and similar keep it in the work tree),
 * - programs that config keys name with a path into the work tree (`core.fsmonitor`, pagers,
 *   editors, `diff.external`, filter/diff/merge drivers, credential helpers, aliases, ...),
 *   also in the arguments of a git alias (`rebase --exec ./tools/check.sh`),
 * - config files that an `include`/`includeIf` pulls in from the work tree, whether they exist yet
 *   or not and whether the condition holds right now or not.
 * A writable mount of the work tree must not let a sandbox change these: prepare.ts mounts their
 * top-level entry read-only, or reports them (missing ones, which the sandbox could create, and
 * top-level symbolic links, which a bind mount cannot protect).
 * Only the configuration is read; nothing is run.
 */
export interface GitCodePath {
  /** Path relative to the work tree ('' = the work tree itself). */
  rel: string;
  /** Why git runs code from there, e.g. "core.hooksPath". */
  why: string;
  exists: boolean;
  /**
   * `rel` is a top-level entry of the work tree that is a symbolic link on the way to such a place:
   * the sandbox could point it somewhere else.
   */
  link?: boolean;
}

/** Keys whose value git runs as a command (or as the path of a program). */
const COMMAND_KEY_RE = new RegExp(
  '^(' +
    [
      'core\\.(fsmonitor|pager|editor|sshcommand|askpass|gitproxy|alternaterefscommand)',
      'hook\\..+\\.command',
      'guitool\\..+\\.cmd',
      'sequence\\.editor',
      'diff\\.external',
      'diff\\..+\\.(command|textconv)',
      '(diff|merge)tool\\..+\\.(cmd|path)',
      'merge\\..+\\.driver',
      'filter\\..+\\.(clean|smudge|process)',
      'gpg(\\..+)?\\.program',
      'gpg\\.ssh\\.defaultkeycommand',
      'credential(\\..+)?\\.helper',
      'pager\\..+',
      'interactive\\.difffilter',
      'trailer\\..+\\.(cmd|command)',
      'sendemail\\.(.+\\.)?(sendmailcmd|smtpserver|tocmd|cccmd|headercmd)',
      'remote\\..+\\.(uploadpack|receivepack)',
      'submodule\\..+\\.update',
      '(browser|man)\\..+\\.(cmd|path)',
      'uploadpack\\.packobjectshook',
      'gc\\.recentobjectshook',
      'tar\\..+\\.command',
      'imap\\.tunnel',
      'lfs\\.customtransfer\\..+\\.path',
      'lfs\\.extension\\..+\\.(clean|smudge)',
    ].join('|') +
    ')$',
  's',
);
const INCLUDE_KEY_RE = /^(include|includeif\..+)\.path$/s;
/** Keys whose value is a directory git takes code from (hooks of new repositories). */
const DIR_KEY_RE = /^init\.templatedir$/s;
/** Addresses of a remote; `ext::<command>` runs the command. */
const URL_KEY_RE = /^remote\..+\.(url|pushurl)$/s;
const ALIAS_KEY_RE = /^alias\..+$/s;
const BOOLEAN_RE = /^(true|false|yes|no|on|off|1|0)?$/i;

interface Entry {
  origin: string;
  key: string;
  value: string;
}

/** `git config --list --show-origin -z`: origin NUL key LF value NUL. */
function parseList(out: string): Entry[] {
  const parts = out.split('\0');
  const entries: Entry[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const origin = parts[i] ?? '';
    const kv = parts[i + 1] ?? '';
    const nl = kv.indexOf('\n');
    const key = (nl < 0 ? kv : kv.slice(0, nl)).toLowerCase();
    const value = nl < 0 ? '' : kv.slice(nl + 1);
    entries.push({ origin, key, value });
  }
  return entries;
}

async function listConfig(
  args: string[],
  gitDir: string,
  cwd: string,
  env: Record<string, string>,
  depth = 0,
  seen = new Set<string>(),
): Promise<Entry[]> {
  // In the repository's context, so that `includeIf "gitdir:..."` and `~/` in includes resolve as
  // they do for the user's own git.
  const run = (includes: boolean) =>
    runGit(
      ['config', '--list', '--show-origin', '-z', ...(includes ? ['--includes'] : []), ...args],
      {
        gitDir,
        cwd,
        env,
        allowFailure: true,
      },
    );
  const r = await run(true);
  if (r.code === 0) return parseList(r.stdout);
  // An included file that git cannot read (broken, which the sandbox could repair later) must not
  // hide the file's own entries, and with them the include itself: read it without includes, and
  // every file it includes on its own (whatever the condition of an includeIf: stricter).
  const plain = await run(false);
  if (plain.code !== 0) return [];
  const entries = parseList(plain.stdout);
  const out = [...entries];
  if (depth >= 8) return out;
  const home = env['HOME'] ?? homedir();
  for (const e of entries) {
    if (!INCLUDE_KEY_RE.test(e.key) || !e.origin.startsWith('file:')) continue;
    const value = expandHome(e.value.trim(), home);
    if (value === '') continue;
    const file = e.origin.slice('file:'.length);
    const from = isAbsolute(file) ? dirname(file) : join(cwd, dirname(file));
    const target = isAbsolute(value) ? value : join(from, value);
    // each file once: files that include themselves or each other would multiply
    if (!seen.has(target) && (await isFile(target))) {
      seen.add(target);
      out.push(...(await listConfig(['--file', target], gitDir, cwd, env, depth + 1, seen)));
    }
  }
  return out;
}

/** Splits a shell command into words (quotes and backslashes as in sh; operators end a word). */
export function shellWords(cmd: string): string[] {
  const words: string[] = [];
  let cur = '';
  let inWord = false;
  const end = (): void => {
    if (inWord) words.push(cur);
    cur = '';
    inWord = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] as string;
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      cur += j < 0 ? cmd.slice(i + 1) : cmd.slice(i + 1, j);
      inWord = true;
      i = j < 0 ? cmd.length : j;
    } else if (c === '"') {
      inWord = true;
      for (i++; i < cmd.length && cmd[i] !== '"'; i++) {
        if (cmd[i] === '\\' && i + 1 < cmd.length && '"\\$`'.includes(cmd[i + 1] as string)) i++;
        cur += cmd[i];
      }
    } else if (c === '\\') {
      if (i + 1 < cmd.length) cur += cmd[++i];
      inWord = true;
    } else if (/\s/.test(c) || ';&|()<>'.includes(c)) {
      end();
    } else {
      cur += c;
      inWord = true;
    }
  }
  end();
  return words;
}

/** A path a command or an alias names. */
interface CodeRef {
  path: string;
  /** Not surely a path (a branch `origin/main`, a command in quotes): counts only if it exists. */
  ifExists?: boolean;
  /**
   * Found inside this text, which may be one path with a space in it. A file of that name settles
   * it only outside the work tree: inside, the sandbox could create one to hide the programs.
   */
  unless?: string;
}

/** Ways to write the work tree's top level and the home directory in a command. */
const TOP_RE = /\$PWD\b|\$\{PWD\}|\$\(pwd\)|`pwd`|\$\(git rev-parse --show-toplevel\)/g;
const HOME_RE = /\$HOME\b|\$\{HOME\}/g;

/**
 * The paths a command value names: every word that contains a `/` (not a URL), in a word with `=`
 * (`-oProxyCommand=./p.sh`, `core.fsmonitor=./x`) what follows the `=`, in an option with its value
 * attached (`-F./ssh.conf`) the value, and in a quoted word with spaces (`sh -c './x.sh --all'`)
 * the paths of that command. So `sh tools/x.sh`, `!./tools/x.sh`, `"$PWD/tools/x.sh"` and
 * `ssh -o ProxyCommand=./tools/p.sh` count as well as `./tools/x.sh`.
 */
function commandPaths(value: string): CodeRef[] {
  let v = value.trim();
  if (v.startsWith('!')) v = v.slice(1);
  else if (BOOLEAN_RE.test(v)) return [];
  const out: CodeRef[] = [];
  const word = (w: string, depth: number): void => {
    if (!w.includes('/')) return;
    if (/\s/.test(w)) {
      // a path with a space in it, or a command in quotes
      out.push({ path: w, ifExists: true });
      if (depth >= 4) return;
      const from = out.length;
      const inner = shellWords(w);
      for (const x of inner) word(x, depth + 1);
      const program = inner[0] ?? '';
      for (const ref of out.slice(from)) {
        ref.unless ??= w;
        // `/opt/Some App/bin/app`, where that does not exist: `App/bin/app` is no path
        if (/^~?\//.test(program) && ref.path !== program && !/^\.{0,2}\//.test(ref.path))
          ref.ifExists = true;
      }
      return;
    }
    const eq = w.indexOf('=');
    let p = eq >= 0 ? w.slice(eq + 1) : w;
    if (/^-[A-Za-z]./.test(p)) p = p.slice(2);
    if (p.startsWith('ext::')) p = p.slice('ext::'.length);
    if (p.includes('/') && !p.startsWith('-') && !p.includes('://')) out.push({ path: p });
  };
  for (const w of shellWords(v.replace(TOP_RE, '.').replace(HOME_RE, '~'))) word(w, 0);
  return out;
}

/**
 * Git commands whose arguments are revisions, paths and messages: none of them names a program.
 * Every command that is not listed here or below may (another alias, a program `git-...`).
 */
const PLAIN_COMMANDS = new Set(
  (
    'add am annotate apply blame branch bundle cat-file check-attr check-ignore checkout cherry ' +
    'cherry-pick clean commit config count-objects describe diff diff-files diff-index diff-tree ' +
    'for-each-ref format-patch fsck gc log ls-files ls-tree maintenance merge merge-base mv ' +
    'name-rev notes range-diff read-tree reflog remote repack reset restore rev-list rev-parse ' +
    'revert rm shortlog show show-branch show-ref sparse-checkout stash status switch symbolic-ref ' +
    'tag update-index update-ref verify-commit verify-tag whatchanged worktree write-tree'
  ).split(' '),
);
/** Git commands where only these options name a program, or a directory with hooks. */
const CODE_OPTIONS: Record<string, string[]> = {
  archive: ['--exec'],
  clone: ['-u', '--upload-pack', '--template', '-c', '--config'],
  difftool: ['-x', '--extcmd'],
  fetch: ['--upload-pack'],
  grep: ['-O', '--open-files-in-pager'],
  init: ['--template'],
  'ls-remote': ['--upload-pack', '--exec'],
  mergetool: [],
  pull: ['--upload-pack'],
  push: ['--receive-pack', '--exec'],
  rebase: ['-x', '--exec'],
};
/** Options of `git` itself that take the next word. */
const GIT_VALUE_OPTIONS = new Set(['-C', '--namespace', '--super-prefix', '--attr-source']);

/**
 * A git alias: with `!` a shell command. Without, the arguments of git: `-c key=value` for a key
 * that runs a program (`-c core.fsmonitor=./x status`) or names where code comes from
 * (`-c core.hooksPath=hk commit`), `--exec-path` and `--git-dir`, and then a git command, of which
 * several run a program they are given (`rebase --exec ./x`).
 */
function aliasPaths(value: string): CodeRef[] {
  const v = value.trim();
  if (v.startsWith('!')) return commandPaths(v);
  const words = shellWords(v);
  const out: CodeRef[] = [];
  let i = 0;
  for (; i < words.length; i++) {
    const w = words[i] as string;
    if (!w.startsWith('-')) break;
    if (GIT_VALUE_OPTIONS.has(w)) {
      i++;
      continue;
    }
    const dir = /^--(?:exec-path|git-dir)=(.+)$/s.exec(w)?.[1];
    if (dir !== undefined) out.push({ path: dir });
    if (w === '--git-dir') out.push({ path: words[++i] ?? '' });
    if (w === '--work-tree') i++;
    const setting = w === '-c' ? words[++i] : /^-c./s.test(w) ? w.slice(2) : undefined;
    if (setting === undefined) continue;
    out.push(...settingPaths(setting));
  }
  const command = words[i] ?? '';
  const args = words.slice(i + 1);
  // `./x` is a path; `origin/main` more likely a branch
  const argPaths = (w: string): CodeRef[] =>
    commandPaths(quoteWord(w)).map((ref) =>
      /^(\.{0,2}|~)\//.test(ref.path) ? ref : { ...ref, ifExists: true },
    );
  if (PLAIN_COMMANDS.has(command)) return out.filter((ref) => ref.path !== '');
  const options = Object.hasOwn(CODE_OPTIONS, command) ? CODE_OPTIONS[command] : undefined;
  // what `submodule foreach` and `bisect run` are given; their other forms run nothing
  const runs = command === 'submodule' ? 'foreach' : command === 'bisect' ? 'run' : undefined;
  if (options !== undefined) {
    for (const [option, val] of optionValues(args, options)) {
      if (option === '-c' || option === '--config') out.push(...settingPaths(val));
      else if (option === '--template') out.push({ path: val });
      else out.push(...argPaths(val));
    }
  } else {
    const from = runs === undefined ? 0 : args.indexOf(runs);
    if (from >= 0) for (const w of args.slice(from)) out.push(...argPaths(w));
  }
  if (options !== undefined || runs !== undefined)
    for (const w of args) if (w.includes('ext::')) out.push(...argPaths(w));
  return out.filter((ref) => ref.path !== '');
}

/** What a setting given with `-c key=value` names. */
function settingPaths(setting: string): CodeRef[] {
  const eq = setting.indexOf('=');
  if (eq <= 0) return [];
  const key = setting.slice(0, eq).toLowerCase();
  const val = setting.slice(eq + 1).trim();
  if (COMMAND_KEY_RE.test(key) || ALIAS_KEY_RE.test(key)) return commandPaths(val);
  if (key === 'core.hookspath' || DIR_KEY_RE.test(key) || INCLUDE_KEY_RE.test(key))
    return [{ path: val }];
  return [];
}

/**
 * The values that `args` gives to `options`: `-x v`, `-xv`, also after other letters (`-nO./v`),
 * `--long v`, `--long=v` and, as git accepts it, a shortened `--lon=v`. Ends at `--`.
 * (`-O` of grep takes its value only without a space.)
 */
function optionValues(args: string[], options: string[]): [option: string, value: string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < args.length && args[i] !== '--'; i++) {
    const w = args[i] as string;
    const next = options.includes('-O') ? '' : (args[i + 1] ?? '');
    if (w.startsWith('--')) {
      const eq = w.indexOf('=');
      const name = eq < 0 ? w : w.slice(0, eq);
      const option = options.find((o) => o.startsWith('--') && o.startsWith(name));
      if (option !== undefined) out.push([option, eq < 0 ? next : w.slice(eq + 1)]);
      continue;
    }
    if (!/^-[A-Za-z]/.test(w)) continue;
    for (const option of options) {
      if (option.startsWith('--')) continue;
      const at = w.indexOf(option.slice(1));
      if (at >= 1) out.push([option, w.slice(at + 1) || next]);
    }
  }
  return out;
}

/** One word for `shellWords`. */
function quoteWord(w: string): string {
  return `'${w.replaceAll("'", "'\\''")}'`;
}

function expandHome(p: string, home: string): string {
  return p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p;
}

/** `p` resolved and relative to the work tree, if it is inside (lexically or after symlinks). */
async function insideWorkTree(
  abs: string,
  workTree: string,
  workTreeReal: string,
): Promise<{ real?: { rel: string; exists: boolean }; lexical?: string[] }> {
  const out: { real?: { rel: string; exists: boolean }; lexical?: string[] } = {};
  // `abs` is as written (`a/../h` is not collapsed): the system resolves a link `a` before `..`,
  // as git does, and so does realpath below. Lexically `..` goes back over a real directory only;
  // after a link the components end at the link, which keeps it in sight.
  for (const root of new Set([workTree, workTreeReal])) {
    if (!abs.startsWith(root + sep)) continue;
    const stack: string[] = [];
    let inside = true;
    for (const c of abs.slice(root.length + 1).split(sep)) {
      if (c === '' || c === '.') continue;
      if (c !== '..') {
        stack.push(c);
        continue;
      }
      if (stack.length === 0) {
        inside = false;
        break;
      }
      let link = false;
      try {
        link = (await lstat(join(root, ...stack))).isSymbolicLink();
      } catch {
        // missing: `..` goes back over it as over a directory
      }
      if (link) break;
      stack.pop();
    }
    if (inside && stack.length > 0) out.lexical = stack;
    break;
  }
  let real: string | undefined;
  let exists = true;
  try {
    real = await realpath(abs);
  } catch {
    exists = false;
    // the nearest existing parent decides where a new entry would end up
    let parent = abs;
    let rest = '';
    for (;;) {
      const i = parent.lastIndexOf(sep);
      if (i <= 0) break;
      rest = join(parent.slice(i + 1), rest);
      parent = parent.slice(0, i);
      try {
        real = join(await realpath(parent), rest);
        break;
      } catch {
        /* keep going up */
      }
    }
  }
  if (real !== undefined && (real === workTreeReal || real.startsWith(workTreeReal + sep))) {
    out.real = { rel: relative(workTreeReal, real), exists };
  }
  return out;
}

async function isFile(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isFile();
  } catch {
    return false;
  }
}

export async function gitCodeInWorkTree(
  gitDir: string,
  workTree: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<GitCodePath[]> {
  const workTreeReal = await realpath(workTree);
  const home = env['HOME'] || homedir();
  const gitEnv: Record<string, string> = { HOME: home };
  if (env['XDG_CONFIG_HOME']) gitEnv['XDG_CONFIG_HOME'] = env['XDG_CONFIG_HOME'];
  else gitEnv['XDG_CONFIG_HOME'] = join(home, '.config');

  // system, global, repository, worktree: in increasing priority
  const entries: Entry[] = [];
  if (!env['GIT_CONFIG_NOSYSTEM']) {
    const sysEnv: Record<string, string> = { ...gitEnv, GIT_CONFIG_NOSYSTEM: '0' };
    if (env['GIT_CONFIG_SYSTEM']) sysEnv['GIT_CONFIG_SYSTEM'] = env['GIT_CONFIG_SYSTEM'];
    entries.push(...(await listConfig(['--system'], gitDir, workTreeReal, sysEnv)));
  }
  const globals = env['GIT_CONFIG_GLOBAL']
    ? [env['GIT_CONFIG_GLOBAL']]
    : [join(gitEnv['XDG_CONFIG_HOME'], 'git', 'config'), join(home, '.gitconfig')];
  for (const f of globals) {
    if (await isFile(f))
      entries.push(...(await listConfig(['--file', f], gitDir, workTreeReal, gitEnv)));
  }
  entries.push(...(await listConfig(['--local'], gitDir, workTreeReal, gitEnv)));
  const wtConfig = join(gitDir, 'config.worktree');
  if (await isFile(wtConfig)) {
    entries.push(...(await listConfig(['--file', wtConfig], gitDir, workTreeReal, gitEnv)));
  }

  const found = new Map<string, GitCodePath>();
  const note = (rel: string, why: string, exists: boolean, link?: boolean): void => {
    const key = `${link ? 'L' : 'P'}:${rel}`;
    const prev = found.get(key);
    if (prev) {
      if (!prev.why.split(', ').includes(why)) prev.why += `, ${why}`;
      return;
    }
    found.set(key, { rel, why, exists, ...(link ? { link: true } : {}) });
  };
  const add = async (ref: string | CodeRef, why: string, base: string): Promise<void> => {
    const { path: p, unless } = typeof ref === 'string' ? { path: ref } : ref;
    let ifExists = typeof ref !== 'string' && ref.ifExists === true;
    if (unless !== undefined) {
      const whole = resolve(base, expandHome(unless, home));
      if (await isFile(whole)) {
        const roots = [workTree, workTreeReal].map((r) => r + sep);
        const real = await realpath(whole).catch(() => whole);
        if (![whole, real].some((f) => roots.some((r) => f.startsWith(r)))) return;
        ifExists = true;
      }
    }
    const expanded = expandHome(p, home);
    // not normalized: `..` after a link is resolved by the system, not by text
    const abs = isAbsolute(expanded)
      ? expanded
      : `${base.endsWith(sep) ? base : base + sep}${expanded}`;
    const hit = await insideWorkTree(abs, workTree, workTreeReal);
    if (ifExists && !hit.real?.exists) return;
    const top = hit.lexical?.[0];
    if (hit.lexical !== undefined && top !== undefined && top !== '.git') {
      // A symbolic link on the way: the sandbox could point it elsewhere. Below the top level the
      // top-level entry is a real directory and is mounted read-only, which keeps the link as it
      // is; a top-level link cannot be protected by a mount and is reported.
      for (let k = 1; k <= hit.lexical.length; k++) {
        let st;
        try {
          st = await lstat(join(workTreeReal, ...hit.lexical.slice(0, k)));
        } catch {
          break; // missing: handled through the real path
        }
        if (!st.isSymbolicLink()) continue;
        if (k === 1) note(top, why, true, true);
        else note(top, why, true);
        break;
      }
    }
    if (!hit.real) return;
    if (hit.real.rel.split(sep)[0] === '.git') return; // read-only already
    note(hit.real.rel, why, hit.real.exists);
  };

  // the last value wins, as in git
  let hooksPath: string | undefined;
  for (const e of entries) {
    if (!e.origin.startsWith('file:')) continue; // only files, never the hardened `-c` of runGit
    const file = e.origin.slice('file:'.length);
    const fileAbs = isAbsolute(file) ? file : join(workTreeReal, file);
    await add(fileAbs, 'git config file', '/');
    if (e.key === 'core.hookspath') hooksPath = e.value;
    else if (INCLUDE_KEY_RE.test(e.key)) {
      // relative to the file that contains it; listed whether the file exists or the condition holds
      if (e.value.trim() !== '') await add(e.value.trim(), e.key, dirname(fileAbs));
    } else if (ALIAS_KEY_RE.test(e.key)) {
      for (const ref of aliasPaths(e.value)) await add(ref, e.key, workTreeReal);
    } else if (URL_KEY_RE.test(e.key)) {
      if (e.value.trim().startsWith('ext::'))
        for (const ref of commandPaths(e.value.trim().slice('ext::'.length)))
          await add(ref, e.key, workTreeReal);
    } else if (COMMAND_KEY_RE.test(e.key)) {
      for (const ref of commandPaths(e.value)) await add(ref, e.key, workTreeReal);
    } else if (DIR_KEY_RE.test(e.key)) {
      if (e.value.trim() !== '') await add(e.value.trim(), e.key, workTreeReal);
    }
  }
  if (hooksPath !== undefined && hooksPath.trim() !== '')
    await add(hooksPath.trim(), 'core.hooksPath', workTreeReal);
  return [...found.values()];
}
