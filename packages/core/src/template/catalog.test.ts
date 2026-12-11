import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AboxError } from '../errors.js';
import { TemplateCatalog, builtinTemplatesDir } from './catalog.js';
import { validateTemplate } from './validate.js';
import { renderToolPreset, STYLUA_SHA256, TOOL_PRESETS } from './presets.js';

const tpl = (name: string, extra = '', base = 'base:\n  os: alpine:3.22\n') =>
  `apiVersion: 1\nname: ${name}\ndescription: Template ${name} used in catalog tests\nbackend: docker\n${base}${extra}`;

let root: string;
let project: string;
let userDir: string;
let builtin: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'abox-catalog-'));
  project = join(root, 'project');
  userDir = join(root, 'user');
  builtin = join(root, 'builtin');
  await mkdir(join(project, '.sandbox'), { recursive: true });
  await mkdir(userDir);
  await mkdir(builtin);
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe('builtin templates', () => {
  const catalog = new TemplateCatalog();

  it('builtinTemplatesDir exists and contains the standard templates', async () => {
    expect(existsSync(builtinTemplatesDir)).toBe(true);
    const names = (await catalog.list()).map((t) => t.name);
    expect(names).toEqual([
      'alpine-min',
      'claude-code',
      'flutter-dev',
      'host-shell',
      'node-dev',
      'php-dev',
      'py-dev',
      'py-offline',
      'py-uv',
      'rust-dev',
      'shell-dev',
      'tauri-dev',
    ]);
  });

  it('all builtin templates parse, resolve and validate (static checks, strict description)', async () => {
    const { templates, problems } = await catalog.listAll();
    expect(problems).toEqual([]);
    for (const s of templates) {
      const t = await catalog.get(s.name);
      const r = validateTemplate(t, { strictDescription: true });
      expect(r.issues, s.name).toEqual([]);
      expect(t.labels['use-for'], s.name).toBeTruthy();
      expect(t.source.kind).toBe('builtin');
      expect(t.user.uid).toBe(1000);
      expect(t.resources.ttlMs).toBeGreaterThan(0);
    }
  });

  it('has the documented security shape', async () => {
    const byName = Object.fromEntries((await catalog.list()).map((t) => [t.name, t]));
    expect(byName['alpine-min']).toMatchObject({ backend: 'docker', networkMode: 'none' });
    expect(byName['py-offline']).toMatchObject({ networkMode: 'none' });
    expect(byName['node-dev']).toMatchObject({ networkMode: 'allowlist' });
    expect(byName['host-shell']).toMatchObject({
      backend: 'process',
      isolation: 'none',
      networkMode: 'open',
    });
    expect(byName['host-shell']!.description).toContain('NO isolation');
    const node = await catalog.get('node-dev');
    expect(node.network.allow).toEqual(
      expect.arrayContaining(['registry.npmjs.org', 'github.com']),
    );
    expect(node.tools.map((t) => t.name)).toEqual(['node', 'pnpm', 'git']);
    const hostShell = validateTemplate(await catalog.get('host-shell'));
    expect(hostShell.warnings.join('\n')).toContain('NOT isolated');
    expect(hostShell.warnings.join('\n')).toContain('"open"');
  });

  it('the stack templates have the documented tools, packages and network', async () => {
    const flutter = await catalog.get('flutter-dev');
    expect(flutter.tools.map((t) => `${t.name}${t.version ? `@${t.version}` : ''}`)).toEqual([
      'flutter@3.47.7',
      'git',
    ]);
    expect(flutter.network.mode).toBe('allowlist');
    expect(flutter.network.allow).toEqual(expect.arrayContaining(['pub.dev', 'github.com']));
    expect(flutter.env.PUB_CACHE).toBe('/opt/pub-cache');
    expect(flutter.base.osFamily).toBe('debian');

    const tauri = await catalog.get('tauri-dev');
    expect(tauri.tools.map((t) => t.name)).toEqual(['rust', 'node', 'pnpm', 'git']);
    expect(tauri.network.allow).toEqual(
      expect.arrayContaining(['crates.io', 'static.crates.io', 'registry.npmjs.org', 'github.com']),
    );
    const tauriApt = tauri.build.find((s) => s.name.startsWith('apt: '))?.script ?? '';
    for (const pkg of [
      'build-essential',
      'pkg-config',
      'libssl-dev',
      'libwebkit2gtk-4.1-dev',
      'libsoup-3.0-dev',
      'librsvg2-dev',
      'libayatana-appindicator3-dev',
    ])
      expect(tauriApt, pkg).toContain(`'${pkg}'`);

    const php = await catalog.get('php-dev');
    expect(php.tools.map((t) => t.name)).toEqual(['composer', 'git']);
    expect(php.network.allow).toEqual(
      expect.arrayContaining(['packagist.org', 'repo.packagist.org', 'codeload.github.com']),
    );
    const phpApt = php.build.find((s) => s.name.startsWith('apt: '))?.script ?? '';
    for (const ext of ['mbstring', 'xml', 'curl', 'zip', 'sqlite3', 'intl'])
      expect(phpApt, ext).toContain(`'php-${ext}'`);

    const shell = await catalog.get('shell-dev');
    expect(shell.network.mode).toBe('none');
    expect(shell.tools.map((t) => t.name)).toEqual(['stylua', 'git']);
    const shellApt = shell.build.find((s) => s.name.startsWith('apt: '))?.script ?? '';
    for (const pkg of ['fish', 'shellcheck', 'shfmt', 'lua5.4', 'lua-check', 'jq'])
      expect(shellApt, pkg).toContain(`'${pkg}'`);
  });

  it('the descriptions state the image size and what is not included', async () => {
    for (const name of ['flutter-dev', 'tauri-dev', 'php-dev', 'shell-dev']) {
      const t = await catalog.get(name);
      expect(t.description, name).toMatch(/image is about [\d.]+ ?(MB|GB)/);
    }
    expect((await catalog.get('flutter-dev')).description).toContain('no Android SDK');
    expect((await catalog.get('tauri-dev')).description).toContain('no display');
  });
});

describe('precedence and shadowing', () => {
  it('project > user > builtin, with shadowing reported', async () => {
    await writeFile(join(builtin, 'a.yaml'), tpl('shared', 'labels: { use-for: builtin }\n'));
    await writeFile(join(builtin, 'only-builtin.yml'), tpl('only-builtin'));
    await writeFile(join(userDir, 'u.yaml'), tpl('shared', 'labels: { use-for: user }\n'));
    await writeFile(
      join(project, '.sandbox', 'p.yaml'),
      tpl('shared', 'labels: { use-for: project }\n'),
    );
    await writeFile(join(project, '.sandbox', 'notes.txt'), 'ignored');
    const catalog = new TemplateCatalog({ projectDir: project, userDir, builtinDir: builtin });

    const list = await catalog.list();
    expect(list.map((t) => t.name)).toEqual(['only-builtin', 'shared']);
    const shared = list.find((t) => t.name === 'shared')!;
    expect(shared.source.kind).toBe('project');
    expect(shared.useFor).toBe('project');
    expect(shared.shadows.map((s) => s.kind)).toEqual(['user', 'builtin']);

    expect((await catalog.get('shared')).labels['use-for']).toBe('project');
    expect((await catalog.get('only-builtin')).source.kind).toBe('builtin');
  });

  it('getShadowed: the hidden templates, and the next valid one resolved (a broken one is skipped)', async () => {
    await writeFile(join(builtin, 'a.yaml'), tpl('shared', 'labels: { use-for: builtin }\n'));
    await writeFile(join(userDir, 'u.yaml'), 'apiVersion: 1\nname: shared\nbackend: nope\n');
    await writeFile(join(project, '.sandbox', 'p.yaml'), tpl('shared'));
    await writeFile(join(project, '.sandbox', 'solo.yaml'), tpl('solo'));
    const catalog = new TemplateCatalog({ projectDir: project, userDir, builtinDir: builtin });
    const r = await catalog.getShadowed('shared');
    expect(r.hidden.map((h) => h.kind)).toEqual(['builtin']); // the broken user file is a problem, not an entry
    expect(r.source?.kind).toBe('builtin');
    expect(r.template?.labels['use-for']).toBe('builtin');
    expect(await catalog.getShadowed('solo')).toEqual({ hidden: [] });
    expect(await catalog.getShadowed('missing')).toEqual({ hidden: [] });
  });

  it('unknown names are not_found and list the available ones', async () => {
    await writeFile(join(builtin, 'a.yaml'), tpl('a'));
    const catalog = new TemplateCatalog({ builtinDir: builtin });
    await expect(catalog.get('nope')).rejects.toMatchObject({
      code: 'not_found',
      hint: expect.stringContaining('a'),
    });
  });

  it('missing directories are fine', async () => {
    const catalog = new TemplateCatalog({
      projectDir: join(root, 'nonexistent'),
      userDir: join(root, 'nope'),
      builtinDir: builtin,
    });
    expect(await catalog.list()).toEqual([]);
  });

  it('broken files are reported as problems and do not hide the rest', async () => {
    await writeFile(join(builtin, 'good.yaml'), tpl('good'));
    await writeFile(join(builtin, 'bad.yaml'), 'apiVersion: 1\nname: bad\nbackend: nope\n');
    await writeFile(join(builtin, 'aaa-first.yaml'), tpl('good'));
    const { templates, problems } = await new TemplateCatalog({ builtinDir: builtin }).listAll();
    expect(templates.map((t) => t.name)).toEqual(['good']);
    expect(problems.map((p) => p.path.split('/').pop()).sort()).toEqual(['bad.yaml', 'good.yaml']);
    expect(problems.find((p) => p.path.endsWith('bad.yaml'))!.error.issues[0]).toMatchObject({
      path: 'backend',
      line: 3,
    });
  });

  it('get() on a template that exists but is invalid throws template_invalid with file, line, column (F2)', async () => {
    await writeFile(
      join(project, '.sandbox', 'broken.yaml'),
      'apiVersion: 1\nname: broken\nbackend: nope\n',
    );
    // the file name differs from the declared name: found via either
    await writeFile(
      join(project, '.sandbox', 'other-file.yaml'),
      'apiVersion: 1\nname: declared\nbackend: nope\n',
    );
    const catalog = new TemplateCatalog({ projectDir: project, builtinDir: builtin });
    for (const name of ['broken', 'declared']) {
      const err = (await catalog.get(name).catch((e: unknown) => e)) as AboxError;
      expect(err).toBeInstanceOf(AboxError);
      expect(err.code).toBe('template_invalid');
      expect(err.issues[0]).toMatchObject({ path: 'backend', line: 3, column: expect.any(Number) });
      expect(err.details?.path).toContain('.sandbox');
      expect(err.message).toContain('line 3');
    }
    await expect(catalog.get('unrelated')).rejects.toMatchObject({ code: 'not_found' });
  });

  it('an invalid higher-precedence template is not silently replaced by a valid one of the same name', async () => {
    await writeFile(join(builtin, 'dup.yaml'), tpl('dup'));
    await writeFile(
      join(project, '.sandbox', 'dup.yaml'),
      'apiVersion: 1\nname: dup\nbackend: nope\n',
    );
    const catalog = new TemplateCatalog({ projectDir: project, builtinDir: builtin });
    await expect(catalog.get('dup')).rejects.toMatchObject({ code: 'template_invalid' });
    // the other way round the valid project template wins and the broken builtin one is ignored
    await writeFile(join(project, '.sandbox', 'dup.yaml'), tpl('dup'));
    await writeFile(join(builtin, 'dup.yaml'), 'apiVersion: 1\nname: dup\nbackend: nope\n');
    expect((await catalog.get('dup')).source.kind).toBe('project');
  });

  it('ignores symlinks', async () => {
    await writeFile(join(root, 'outside.yaml'), tpl('linked'));
    await symlink(join(root, 'outside.yaml'), join(project, '.sandbox', 'link.yaml'));
    const catalog = new TemplateCatalog({ projectDir: project, builtinDir: builtin });
    expect(await catalog.list()).toEqual([]);
  });
});

describe('extends across locations', () => {
  it('a user template can extend the builtin of the same name', async () => {
    await writeFile(join(builtin, 'base.yaml'), tpl('node-dev', 'packages:\n  apk: [git]\n'));
    await writeFile(
      join(userDir, 'mine.yaml'),
      tpl('node-dev', 'extends: node-dev\npackages:\n  apk: [curl]\n', ''),
    );
    const catalog = new TemplateCatalog({ userDir, builtinDir: builtin });
    const t = await catalog.get('node-dev');
    expect(t.source.kind).toBe('user');
    expect(t.build[0]!.name).toBe('apk: git curl');
  });

  it('a project template extends user and builtin templates by name', async () => {
    await writeFile(join(builtin, 'b.yaml'), tpl('root-tpl', 'labels: { team: core }\n'));
    await writeFile(
      join(userDir, 'u.yaml'),
      tpl('mid', 'extends: root-tpl\nenv: { A: "1" }\n', ''),
    );
    await writeFile(
      join(project, '.sandbox', 'p.yaml'),
      tpl('leaf', 'extends: mid\nenv: { B: "2" }\n', ''),
    );
    const t = await new TemplateCatalog({ projectDir: project, userDir, builtinDir: builtin }).get(
      'leaf',
    );
    expect(t.env).toEqual({ A: '1', B: '2' });
    expect(t.labels.team).toBe('core');
    expect(t.base.os).toBe('alpine:3.22');
  });

  it('a user template cannot extend a project template', async () => {
    await writeFile(join(project, '.sandbox', 'p.yaml'), tpl('proj-only'));
    await writeFile(join(userDir, 'u.yaml'), tpl('mine', 'extends: proj-only\n', ''));
    const catalog = new TemplateCatalog({ projectDir: project, userDir, builtinDir: builtin });
    await expect(catalog.get('mine')).rejects.toThrow(/unknown template "proj-only"/);
  });

  it('cycles across files are detected', async () => {
    await writeFile(join(userDir, 'a.yaml'), tpl('a', 'extends: b\n', ''));
    await writeFile(join(userDir, 'b.yaml'), tpl('b', 'extends: a\n', ''));
    const err = await new TemplateCatalog({ userDir, builtinDir: builtin })
      .get('a')
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(AboxError);
    expect((err as AboxError).message).toContain('cycle');
  });

  it('loadFile resolves an arbitrary file with the catalog as parent source', async () => {
    await writeFile(join(builtin, 'b.yaml'), tpl('parent', 'env: { A: "1" }\n'));
    const file = join(root, 'adhoc.yaml');
    await writeFile(file, tpl('adhoc', 'extends: parent\n', ''));
    const t = await new TemplateCatalog({ builtinDir: builtin }).loadFile(file, 'project');
    expect(t.source).toEqual({ kind: 'project', path: file });
    expect(t.env.A).toBe('1');
    await expect(
      new TemplateCatalog().loadFile(join(root, 'missing.yaml'), 'user'),
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('contentHash covers the raw file text of the leaf only', async () => {
    await writeFile(join(userDir, 'a.yaml'), tpl('a'));
    const c = new TemplateCatalog({ userDir, builtinDir: builtin });
    const h1 = (await c.get('a')).contentHash;
    await writeFile(join(userDir, 'a.yaml'), tpl('a') + '# comment\n');
    const t2 = await c.get('a');
    expect(t2.contentHash).not.toBe(h1);
  });
});

describe('tool presets catalog', () => {
  it('lists the documented presets', () => {
    expect(Object.keys(TOOL_PRESETS).sort()).toEqual([
      'composer',
      'docker-cli',
      'flutter',
      'gh',
      'git',
      'go',
      'java',
      'node',
      'playwright',
      'pnpm',
      'python',
      'rust',
      'stylua',
    ]);
  });

  it('every preset renders for debian and alpine or fails with a clear message', () => {
    const sample: Record<string, string> = {
      node: 'node@24',
      pnpm: 'pnpm@10',
      python: 'python@3.13',
      rust: 'rust',
      go: 'go@1.24',
      java: 'java@21',
      git: 'git',
      gh: 'gh',
      playwright: 'playwright',
      'docker-cli': 'docker-cli',
      flutter: 'flutter@3.47.7',
      composer: 'composer@2.10.3',
      stylua: 'stylua@2.6.0',
    };
    for (const [name, ref] of Object.entries(sample)) {
      const deb = renderToolPreset(ref, 'debian');
      expect(deb.step.script.startsWith('set -eu'), name).toBe(true);
      expect(deb.step.script.endsWith('\n')).toBe(true);
      expect(deb.tool.check.length).toBeGreaterThan(3);
      if (['playwright', 'flutter', 'composer'].includes(name)) {
        expect(() => renderToolPreset(ref, 'alpine')).toThrow(new RegExp(`"${name}".*"alpine"`));
      } else {
        expect(renderToolPreset(ref, 'alpine').step.script, name).toContain('set -eu');
      }
      expect(() => renderToolPreset(ref, 'fedora'), name).toThrow(/"fedora"/);
    }
  });

  it('rust: rustup proxies of the clippy and rustfmt components are on the PATH', () => {
    const s = renderToolPreset('rust', 'debian').step.script;
    for (const t of ['cargo-clippy', 'cargo-fmt', 'clippy-driver', 'rustfmt'])
      expect(s, t).toMatch(new RegExp(`for t in [^;]*\\b${t}\\b[^;]*; do ln -sf`));
  });

  it('validates versions', () => {
    expect(() => renderToolPreset('node', 'debian')).toThrow(/needs a version/);
    expect(() => renderToolPreset('node@lts', 'debian')).toThrow(/invalid version/);
    expect(() => renderToolPreset('git@2', 'debian')).toThrow(/does not take a version/);
    expect(() => renderToolPreset('cobol@1', 'debian')).toThrow(/unknown tool preset/);
    expect(() => renderToolPreset('python@2.7', 'debian')).toThrow(/invalid version/);
    expect(renderToolPreset('rust', 'debian').step.script).toContain(
      "--default-toolchain 'stable'",
    );
  });

  it('never pipes downloads into a shell', () => {
    for (const ref of [
      'node@24',
      'python@3.13',
      'rust',
      'go@1.24',
      'docker-cli',
      'flutter@3.47.7',
      'composer@2.10.3',
      'stylua@2.6.0',
    ]) {
      for (const os of ['debian', 'alpine'] as const) {
        if (['docker-cli', 'flutter@3.47.7', 'composer@2.10.3'].includes(ref) && os === 'alpine')
          continue;
        const s = renderToolPreset(ref, os).step.script;
        expect(s, `${ref}/${os}`).not.toMatch(/\|\s*(ba)?sh\b/);
      }
    }
  });

  it('flutter: version grammar, checksum from the release manifest, x86_64 only', () => {
    expect(() => renderToolPreset('flutter', 'debian')).toThrow(/needs a version/);
    expect(() => renderToolPreset('flutter@stable', 'debian')).toThrow(/invalid version/);
    expect(() => renderToolPreset('flutter@2.10.5', 'debian')).toThrow(/invalid version/);
    const exact = renderToolPreset('flutter@3.47.7', 'debian').step.script;
    expect(exact).toContain('flutter_infra_release/releases');
    expect(exact).toContain('flutter_linux_3\\.47\\.7-stable');
    expect(exact).toContain('sha_check flutter.tar.xz "$SUM"');
    expect(exact).toContain('x86_64 only');
    expect(exact).toContain('safe.directory /opt/flutter');
    expect(exact).not.toContain('--android');
    // A minor version picks the newest patch release (the manifest lists newest first).
    expect(renderToolPreset('flutter@3.47', 'debian').step.script).toContain(
      'flutter_linux_3\\.47(\\.[0-9]+)?-stable',
    );
    expect(renderToolPreset('flutter@3.47.7', 'debian').env).toMatchObject({
      FLUTTER_SUPPRESS_ANALYTICS: 'true',
    });
  });

  it('composer: exact version, sha256 file from the same origin, needs php', () => {
    expect(() => renderToolPreset('composer', 'debian')).toThrow(/needs a version/);
    expect(() => renderToolPreset('composer@2', 'debian')).toThrow(/invalid version/);
    expect(() => renderToolPreset('composer@1.10.27', 'debian')).toThrow(/invalid version/);
    const s = renderToolPreset('composer@2.10.3', 'debian').step.script;
    expect(s).toContain('command -v php');
    expect(s).toContain('composer.phar.sha256sum');
    expect(s).toContain('sha_check composer.phar');
    expect(s).toContain("V='2.10.3'");
  });

  it('stylua: only versions with a pinned checksum; the pinned sums are in the script', () => {
    expect(() => renderToolPreset('stylua', 'debian')).toThrow(/needs a version/);
    expect(() => renderToolPreset('stylua@0.1.0', 'debian')).toThrow(/invalid version/);
    for (const [version, sums] of Object.entries(STYLUA_SHA256)) {
      for (const sum of Object.values(sums)) expect(sum).toMatch(/^[0-9a-f]{64}$/);
      const deb = renderToolPreset(`stylua@${version}`, 'debian').step.script;
      expect(deb).toContain(sums.x86_64);
      expect(deb).toContain(sums.aarch64);
      expect(deb).not.toContain(sums['x86_64-musl']);
      expect(deb).toContain(`/download/v${version}/stylua-linux-$ARCH_GNU.zip`);
      const alp = renderToolPreset(`stylua@${version}`, 'alpine').step.script;
      expect(alp).toContain(sums['x86_64-musl']);
      expect(alp).toContain('stylua-linux-$ARCH_GNU-musl.zip');
      expect(alp).toContain('apk add');
    }
  });
});
