import { chmodSync, lstatSync, mkdirSync } from 'node:fs';
import { AboxError } from '../errors.js';
import { homedir, tmpdir, userInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';

/** All filesystem locations abox uses. Resolved once, passed around explicitly. */
export interface AboxPaths {
  /** Human-edited configuration (`config.yaml`, `policy.yaml`, …). */
  configDir: string;
  /** Persistent state (`state.db`, logs). */
  dataDir: string;
  /** SQLite database shared by CLI, MCP server and GUI. */
  stateDb: string;
  /** Disposable caches (image build contexts, downloads). */
  cacheDir: string;
  /** Per-sandbox rotating output logs. */
  logsDir: string;
  /** Sockets and pid files; must not survive a reboot. */
  runtimeDir: string;
  /** User templates (`*.yaml`). */
  templatesDir: string;
  /** User skills (`<name>/SKILL.md`); not created by abox. */
  skillsDir: string;
  policyFile: string;
  hostsFile: string;
  configFile: string;
}

const APP = 'abox';

/** XDG: a variable only counts when it is set to an absolute path. */
function xdg(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name];
  return value && isAbsolute(value) ? value : undefined;
}

function homeOf(env: NodeJS.ProcessEnv): string {
  return env['HOME'] && isAbsolute(env['HOME']) ? env['HOME'] : homedir();
}

/**
 * Environment variables that move the abox configuration or its state (approvals, agent tokens,
 * audit log in state.db) away from the default.
 */
const CONFIG_OVERRIDES = ['ABOX_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME'] as const;

/** The home directory of the user account (from the user database, not from `$HOME`). */
function accountHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}

/**
 * When `env` puts the configuration (policy, tokens, hosts) or the state (state.db: approvals,
 * agent tokens, audit log) somewhere else than it would be without `ABOX_HOME`,
 * `XDG_CONFIG_HOME`, `XDG_DATA_HOME` and with the account's own `HOME`: the directories used,
 * the default ones and the variables responsible. `undefined` when they are the same.
 * Pure apart from reading the account's home directory (pass `home` to avoid that).
 */
export function configOverride(
  env: NodeJS.ProcessEnv = process.env,
  home: string = accountHome(),
):
  | {
      configDir: string;
      defaultConfigDir: string;
      dataDir: string;
      defaultDataDir: string;
      vars: string[];
    }
  | undefined {
  const plain: NodeJS.ProcessEnv = { ...env, HOME: home };
  for (const v of CONFIG_OVERRIDES) delete plain[v];
  const used = resolvePaths(env);
  const def = resolvePaths(plain);
  if (used.configDir === def.configDir && used.dataDir === def.dataDir) return undefined;
  const vars: string[] = CONFIG_OVERRIDES.filter((v) => (env[v] ?? '').trim() !== '');
  if (env['HOME'] !== undefined && env['HOME'] !== home) vars.push('HOME');
  return {
    configDir: used.configDir,
    defaultConfigDir: def.configDir,
    dataDir: used.dataDir,
    defaultDataDir: def.dataDir,
    vars,
  };
}

/**
 * Resolve all abox paths (pure; does not touch the filesystem).
 *
 * - `ABOX_HOME=<dir>` puts everything under `<dir>/{config,data,cache,run}` (used by tests).
 * - Otherwise XDG: `$XDG_CONFIG_HOME/abox` (`~/.config/abox`), `$XDG_DATA_HOME/abox`
 *   (`~/.local/share/abox`), `$XDG_CACHE_HOME/abox` (`~/.cache/abox`),
 *   `$XDG_RUNTIME_DIR/abox` (fallback: `<tmpdir>/abox-<uid>`).
 */
export function resolvePaths(env: NodeJS.ProcessEnv = process.env): AboxPaths {
  let configDir: string;
  let dataDir: string;
  let cacheDir: string;
  let runtimeDir: string;

  const aboxHome = env['ABOX_HOME'];
  if (aboxHome && aboxHome.trim() !== '') {
    configDir = join(aboxHome, 'config');
    dataDir = join(aboxHome, 'data');
    cacheDir = join(aboxHome, 'cache');
    runtimeDir = join(aboxHome, 'run');
  } else {
    const home = homeOf(env);
    configDir = join(xdg(env, 'XDG_CONFIG_HOME') ?? join(home, '.config'), APP);
    dataDir = join(xdg(env, 'XDG_DATA_HOME') ?? join(home, '.local', 'share'), APP);
    cacheDir = join(xdg(env, 'XDG_CACHE_HOME') ?? join(home, '.cache'), APP);
    const runtimeBase = xdg(env, 'XDG_RUNTIME_DIR');
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    runtimeDir = runtimeBase ? join(runtimeBase, APP) : join(tmpdir(), `${APP}-${uid}`);
  }

  return {
    configDir,
    dataDir,
    stateDb: join(dataDir, 'state.db'),
    cacheDir,
    logsDir: join(dataDir, 'logs'),
    runtimeDir,
    templatesDir: join(configDir, 'templates'),
    skillsDir: join(configDir, 'skills'),
    policyFile: join(configDir, 'policy.yaml'),
    hostsFile: join(configDir, 'hosts.yaml'),
    configFile: join(configDir, 'config.yaml'),
  };
}

/**
 * Creates `dir` (mode 0700) and makes sure it is private: a real directory, not a symlink, owned
 * by this user. For the runtime directory, which falls back to a shared temp directory where
 * another local user could create `abox-<uid>` first; ssh configs, sockets and scan files go
 * there.
 */
export function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new AboxError('conflict', `${dir} is not a real directory (symlink or file)`, {
      hint: 'Remove it, or set XDG_RUNTIME_DIR to a private directory.',
    });
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
  if (uid !== undefined && st.uid !== uid) {
    throw new AboxError('conflict', `${dir} belongs to another user (uid ${st.uid})`, {
      hint: 'Another account created it first. Set XDG_RUNTIME_DIR to a private directory, or ask an administrator to remove it.',
    });
  }
  chmodSync(dir, 0o700);
}

/** Create all abox directories with mode 0700 (also tightens existing abox-owned directories). */
export function ensureDirs(paths: AboxPaths): AboxPaths {
  const dirs = [paths.configDir, paths.templatesDir, paths.dataDir, paths.logsDir, paths.cacheDir];
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  ensurePrivateDir(paths.runtimeDir);
  return paths;
}
