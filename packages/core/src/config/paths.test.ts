import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { configOverride, ensureDirs, ensurePrivateDir, resolvePaths } from './paths.js';

const tmp: string[] = [];
afterEach(() => {
  for (const d of tmp.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('resolvePaths', () => {
  it('ABOX_HOME puts everything under one directory', () => {
    const p = resolvePaths({ ABOX_HOME: '/x/abox-test', XDG_CONFIG_HOME: '/ignored' });
    expect(p.configDir).toBe('/x/abox-test/config');
    expect(p.dataDir).toBe('/x/abox-test/data');
    expect(p.cacheDir).toBe('/x/abox-test/cache');
    expect(p.runtimeDir).toBe('/x/abox-test/run');
    expect(p.stateDb).toBe('/x/abox-test/data/state.db');
    expect(p.logsDir).toBe('/x/abox-test/data/logs');
    expect(p.templatesDir).toBe('/x/abox-test/config/templates');
    expect(p.configFile).toBe('/x/abox-test/config/config.yaml');
    expect(p.policyFile).toBe('/x/abox-test/config/policy.yaml');
    expect(p.hostsFile).toBe('/x/abox-test/config/hosts.yaml');
  });

  it('honours XDG variables', () => {
    const p = resolvePaths({
      HOME: '/home/u',
      XDG_CONFIG_HOME: '/xc',
      XDG_DATA_HOME: '/xd',
      XDG_CACHE_HOME: '/xk',
      XDG_RUNTIME_DIR: '/run/user/7',
    });
    expect(p.configDir).toBe('/xc/abox');
    expect(p.dataDir).toBe('/xd/abox');
    expect(p.stateDb).toBe('/xd/abox/state.db');
    expect(p.cacheDir).toBe('/xk/abox');
    expect(p.runtimeDir).toBe('/run/user/7/abox');
  });

  it('falls back to XDG defaults below HOME and ignores relative XDG values', () => {
    const p = resolvePaths({ HOME: '/home/u', XDG_CONFIG_HOME: 'relative/path' });
    expect(p.configDir).toBe('/home/u/.config/abox');
    expect(p.dataDir).toBe('/home/u/.local/share/abox');
    expect(p.cacheDir).toBe('/home/u/.cache/abox');
    expect(p.runtimeDir.startsWith(tmpdir())).toBe(true);
  });
});

describe('ensureDirs', () => {
  it('creates all directories with mode 0700', () => {
    const root = mkdtempSync(join(tmpdir(), 'abox-paths-'));
    tmp.push(root);
    const paths = ensureDirs(resolvePaths({ ABOX_HOME: join(root, 'h') }));
    for (const d of [
      paths.configDir,
      paths.dataDir,
      paths.cacheDir,
      paths.logsDir,
      paths.runtimeDir,
      paths.templatesDir,
    ]) {
      expect(statSync(d).mode & 0o777).toBe(0o700);
    }
  });
});

describe('configOverride', () => {
  const home = '/home/u';
  const dflt = {
    defaultConfigDir: `${home}/.config/abox`,
    defaultDataDir: `${home}/.local/share/abox`,
  };
  it('is undefined for the default location', () => {
    expect(configOverride({ HOME: home }, home)).toBeUndefined();
    expect(
      configOverride({ HOME: home, XDG_CONFIG_HOME: `${home}/.config` }, home),
    ).toBeUndefined();
    expect(
      configOverride({ HOME: home, XDG_DATA_HOME: `${home}/.local/share` }, home),
    ).toBeUndefined();
    expect(configOverride({ HOME: home, ABOX_HOME: '  ' }, home)).toBeUndefined();
  });
  it('names the directories, the defaults and the variable that moved them', () => {
    expect(configOverride({ HOME: home, ABOX_HOME: '/tmp/x' }, home)).toEqual({
      ...dflt,
      configDir: '/tmp/x/config',
      dataDir: '/tmp/x/data',
      vars: ['ABOX_HOME'],
    });
    expect(configOverride({ HOME: home, XDG_CONFIG_HOME: '/srv/cfg' }, home)).toEqual({
      ...dflt,
      configDir: '/srv/cfg/abox',
      dataDir: dflt.defaultDataDir,
      vars: ['XDG_CONFIG_HOME'],
    });
  });
  it('notices XDG_DATA_HOME, which moves state.db (approvals, agent tokens, audit log)', () => {
    expect(configOverride({ HOME: home, XDG_DATA_HOME: '/srv/data' }, home)).toEqual({
      ...dflt,
      configDir: dflt.defaultConfigDir,
      dataDir: '/srv/data/abox',
      vars: ['XDG_DATA_HOME'],
    });
  });
  it('also notices a HOME other than the home directory of the account', () => {
    expect(configOverride({ HOME: '/srv/agent-home' }, home)).toEqual({
      ...dflt,
      configDir: '/srv/agent-home/.config/abox',
      dataDir: '/srv/agent-home/.local/share/abox',
      vars: ['HOME'],
    });
  });
});

describe('ensurePrivateDir (runtime directory, also the shared temp fallback)', () => {
  const base = (): string => {
    const d = mkdtempSync(join(tmpdir(), 'abox-priv-'));
    tmp.push(d);
    return d;
  };

  it('creates the directory with mode 0700 and tightens an own one', () => {
    const d = join(base(), 'abox-1000');
    ensurePrivateDir(d);
    expect(statSync(d).mode & 0o777).toBe(0o700);
    const loose = join(base(), 'loose');
    mkdirSync(loose);
    chmodSync(loose, 0o777);
    ensurePrivateDir(loose);
    expect(statSync(loose).mode & 0o777).toBe(0o700);
  });

  it('refuses a symlink in its place, also one to an own directory', () => {
    const b = base();
    mkdirSync(join(b, 'elsewhere'));
    symlinkSync(join(b, 'elsewhere'), join(b, 'abox-1000'));
    expect(() => ensurePrivateDir(join(b, 'abox-1000'))).toThrow(/not a real directory/);
    writeFileSync(join(b, 'file'), '');
    expect(() => ensurePrivateDir(join(b, 'file'))).toThrow();
  });

  it('refuses a directory that belongs to another user (created first by someone else)', () => {
    const d = join(base(), 'abox-1000');
    mkdirSync(d);
    chmodSync(d, 0o777);
    const real = process.getuid?.() ?? 0;
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(real + 4242);
    try {
      expect(() => ensurePrivateDir(d)).toThrow(/belongs to another user/);
      // nothing was changed on the foreign directory
      expect(statSync(d).mode & 0o777).toBe(0o777);
    } finally {
      spy.mockRestore();
    }
  });

  it('ensureDirs checks the runtime directory the same way', () => {
    const b = base();
    mkdirSync(join(b, 'target'));
    symlinkSync(join(b, 'target'), join(b, 'run'));
    expect(() => ensureDirs(resolvePaths({ ABOX_HOME: b }))).toThrow(/not a real directory/);
  });
});
