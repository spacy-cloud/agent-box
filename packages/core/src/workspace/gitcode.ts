import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { runGit } from './git.js';

/**
 * Places inside a work tree from which git on the host runs code, found in the git configuration
 * that applies to the repository (system, global and the repository's own, with includes):
 * - the hooks directory of `core.hooksPath` (husky and similar keep it in the work tree),
 * - programs that config keys name with a path into the work tree (`core.fsmonitor`, pagers,
 *   editors, `diff.external`, filter/diff/merge drivers, credential helpers, ...),
 * - config files that an `include`/`includeIf` pulls in from the work tree.
 * A writable mount of the work tree must not let a sandbox change these: they are mounted read-only
 * on top of it (prepare.ts mounts their top-level entry), or reported (missing ones, which the
 * sandbox could create).
 * Only the configuration is read; nothing is run.
 */
export interface GitCodePath {
  /** Path relative to the work tree ('' = the work tree itself). */
  rel: string;
  /** Why git runs code from there, e.g. "core.hooksPath". */
  why: string;
  exists: boolean;
}

const COMMAND_KEY_RE =
  /^(core\.(fsmonitor|pager|editor|sshcommand|askpass)|sequence\.editor|diff\.external|diff\.[^\n]+\.(command|textconv)|merge\.[^\n]+\.driver|filter\.[^\n]+\.(clean|smudge|process)|gpg(\.[^\n]+)?\.program|credential(\.[^\n]+)?\.helper|pager\.[^\n]+|interactive\.difffilter)$/;
const BOOLEAN_RE = /^(true|false|yes|no|on|off|1|0)?$/i;

/** Config files outside the repository that git reads for the user, in increasing priority. */
function userConfigFiles(env: NodeJS.ProcessEnv = process.env): string[] {
  const files: string[] = [];
  if (env['GIT_CONFIG_NOSYSTEM'] === undefined || env['GIT_CONFIG_NOSYSTEM'] === '') {
    files.push(env['GIT_CONFIG_SYSTEM'] || '/etc/gitconfig');
  }
  const home = env['HOME'] || homedir();
  if (env['GIT_CONFIG_GLOBAL']) {
    files.push(env['GIT_CONFIG_GLOBAL']);
  } else {
    files.push(join(env['XDG_CONFIG_HOME'] || join(home, '.config'), 'git', 'config'));
    files.push(join(home, '.gitconfig'));
  }
  return files;
}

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

async function listConfig(args: string[], gitDir?: string): Promise<Entry[]> {
  const r = await runGit(['config', '--list', '--show-origin', '-z', '--includes', ...args], {
    ...(gitDir ? { gitDir } : {}),
    allowFailure: true,
  });
  return r.code === 0 ? parseList(r.stdout) : [];
}

/** The path the first word of a command names, if it is a path at all. */
function commandPath(value: string): string | undefined {
  let v = value.trim();
  if (v.startsWith('!'))
    v = v.slice(1).trim(); // a shell snippet: its first word
  else if (BOOLEAN_RE.test(v)) return undefined;
  const word = (v.split(/\s+/)[0] ?? '').replace(/^["']|["']$/g, '');
  return word !== '' && word.includes('/') ? word : undefined;
}

/** Resolves `p` (as git would, relative to the work tree) and returns it relative to the work tree. */
async function insideWorkTree(
  p: string,
  workTreeReal: string,
): Promise<{ rel: string; exists: boolean } | undefined> {
  const expanded = p.startsWith('~/') ? join(homedir(), p.slice(2)) : p;
  const abs = isAbsolute(expanded) ? expanded : join(workTreeReal, expanded);
  let real: string;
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
      if (i <= 0) return undefined;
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
  if (real !== workTreeReal && !real.startsWith(workTreeReal + sep)) return undefined;
  return { rel: relative(workTreeReal, real), exists };
}

export async function gitCodeInWorkTree(
  gitDir: string,
  workTree: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<GitCodePath[]> {
  const workTreeReal = await realpath(workTree);
  const entries: Entry[] = [];
  for (const f of userConfigFiles(env)) entries.push(...(await listConfig(['--file', f])));
  entries.push(...(await listConfig(['--local'], gitDir)));

  const found = new Map<string, GitCodePath>();
  const add = async (p: string, why: string): Promise<void> => {
    const hit = await insideWorkTree(p, workTreeReal);
    if (!hit) return;
    const parts = hit.rel.split(sep);
    if (parts[0] === '.git') return; // read-only already
    const prev = found.get(hit.rel);
    if (prev) {
      if (!prev.why.split(', ').includes(why)) prev.why += `, ${why}`;
      return;
    }
    found.set(hit.rel, { rel: hit.rel, why, exists: hit.exists });
  };

  // the last value wins, as in git
  let hooksPath: string | undefined;
  for (const e of entries) {
    if (e.origin.startsWith('file:')) {
      const file = e.origin.slice('file:'.length);
      if (isAbsolute(file)) await add(file, 'git config file');
    }
    if (e.key === 'core.hookspath') hooksPath = e.value;
    else if (COMMAND_KEY_RE.test(e.key)) {
      const p = commandPath(e.value);
      if (p) await add(p, e.key);
    }
  }
  if (hooksPath !== undefined && hooksPath.trim() !== '')
    await add(hooksPath.trim(), 'core.hooksPath');
  return [...found.values()];
}
