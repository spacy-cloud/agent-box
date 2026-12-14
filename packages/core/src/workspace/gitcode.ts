import { lstat, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, normalize, relative, sep } from 'node:path';
import { runGit } from './git.js';

/**
 * Places inside a work tree from which git on the host runs code, found in the git configuration
 * that applies to the repository (system, global, the repository's own and the worktree's, with
 * includes):
 * - the hooks directory of `core.hooksPath` (husky and similar keep it in the work tree),
 * - programs that config keys name with a path into the work tree (`core.fsmonitor`, pagers,
 *   editors, `diff.external`, filter/diff/merge drivers, credential helpers, aliases, ...),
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
      'core\\.(fsmonitor|pager|editor|sshcommand|askpass|gitproxy)',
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
      'alias\\..+',
      'trailer\\..+\\.(cmd|command)',
      'sendemail\\.(sendmailcmd|smtpserver)',
      'remote\\..+\\.(uploadpack|receivepack)',
      'submodule\\..+\\.update',
      '(browser|man)\\..+\\.(cmd|path)',
      'uploadpack\\.packobjectshook',
    ].join('|') +
    ')$',
  's',
);
const INCLUDE_KEY_RE = /^(include|includeif\..+)\.path$/s;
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
): Promise<Entry[]> {
  // In the repository's context, so that `includeIf "gitdir:..."` and `~/` in includes resolve as
  // they do for the user's own git.
  const r = await runGit(['config', '--list', '--show-origin', '-z', '--includes', ...args], {
    gitDir,
    cwd,
    env,
    allowFailure: true,
  });
  return r.code === 0 ? parseList(r.stdout) : [];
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

/**
 * The paths a command value names: every word that contains a `/` (not an option, not a URL),
 * so `sh tools/x.sh` and `!./tools/x.sh` count as well as `./tools/x.sh`.
 */
function commandPaths(value: string): string[] {
  let v = value.trim();
  if (v.startsWith('!')) v = v.slice(1);
  else if (BOOLEAN_RE.test(v)) return [];
  return shellWords(v).filter(
    (w) => w.includes('/') && !w.startsWith('-') && !w.includes('://') && !w.includes('='),
  );
}

function expandHome(p: string, home: string): string {
  return p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p;
}

/** `p` resolved and relative to the work tree, if it is inside (lexically or after symlinks). */
async function insideWorkTree(
  abs: string,
  workTree: string,
  workTreeReal: string,
): Promise<{ real?: { rel: string; exists: boolean }; lexicalTop?: string }> {
  const out: { real?: { rel: string; exists: boolean }; lexicalTop?: string } = {};
  for (const root of new Set([workTree, workTreeReal])) {
    if (abs.startsWith(root + sep)) {
      out.lexicalTop = relative(root, abs).split(sep)[0];
      break;
    }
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
  const add = async (p: string, why: string, base: string): Promise<void> => {
    const expanded = expandHome(p, home);
    const abs = isAbsolute(expanded) ? normalize(expanded) : join(base, expanded);
    const hit = await insideWorkTree(abs, workTree, workTreeReal);
    if (hit.lexicalTop !== undefined && hit.lexicalTop !== '.git') {
      try {
        if ((await lstat(join(workTreeReal, hit.lexicalTop))).isSymbolicLink()) {
          note(hit.lexicalTop, why, true, true);
        }
      } catch {
        /* missing: handled through the real path */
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
    } else if (COMMAND_KEY_RE.test(e.key)) {
      for (const p of commandPaths(e.value)) await add(p, e.key, workTreeReal);
    }
  }
  if (hooksPath !== undefined && hooksPath.trim() !== '')
    await add(hooksPath.trim(), 'core.hooksPath', workTreeReal);
  return [...found.values()];
}
