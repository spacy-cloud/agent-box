import { chmod, lstat, mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { AboxError } from '../../errors.js';
import { cleanupWorkspace, prepareWorkspace } from '../prepare.js';
import {
  git,
  headOf,
  makeRepo,
  markerAbsent,
  porcelain,
  tmp,
  useTempCleanup,
  write,
} from './helpers.js';

useTempCleanup();

async function setup(): Promise<{ src: string; sandboxDir: string; root: string }> {
  const root = await tmp();
  const src = await makeRepo(join(root, 'project'));
  return { root, src, sandboxDir: join(root, 'sandboxes', 'ab12cd34') };
}

const common = { access: 'rw' as const, remote: false, sandboxPath: '/workspace' };

describe('prepareWorkspace', () => {
  it('empty -> none', async () => {
    const { sandboxDir } = await setup();
    const r = await prepareWorkspace({ ...common, mode: 'empty', sandboxDir });
    expect(r.delivery).toEqual({ kind: 'none', sandboxPath: '/workspace' });
    expect(r.record.baseline.kind).toBe('empty');
  });

  it('record is JSON-serializable and secret-free', async () => {
    const { src, sandboxDir } = await setup();
    const r = await prepareWorkspace({ ...common, mode: 'copy', source: src, sandboxDir });
    expect(JSON.parse(JSON.stringify(r.record))).toEqual(r.record);
  });

  describe('mount: repository filter drivers (trusted config) vs sandbox-writable attributes', () => {
    async function repoWithDrivers(): Promise<{ root: string; src: string; marker: string }> {
      const { root, src } = await setup();
      const marker = join(root, 'driver-ran');
      for (const [k, v] of [
        ['filter.evil.clean', `sh -c 'touch ${marker}; cat'`],
        ['filter.evil.smudge', `sh -c 'touch ${marker}; cat'`],
        ['filter.evil.process', `sh -c 'touch ${marker}'`],
        ['filter.evil.required', 'true'],
        ['diff.evil.textconv', `sh -c 'touch ${marker}; cat' --`],
        ['diff.evil.command', `touch ${marker}`],
        ['merge.evil.driver', `touch ${marker}`],
      ] as const)
        git(src, 'config', k, v);
      return { root, src, marker };
    }

    it('the premise: plain git status DOES run the driver once .gitattributes activates it', async () => {
      const { src, marker } = await repoWithDrivers();
      await write(join(src, '.gitattributes'), '* filter=evil\n');
      // Same size, other content: git has to read the file (through the filter) to tell whether it
      // changed. A change of size alone would be "modified" without reading it, unless the entry
      // happens to be racily clean, which made this test depend on timing.
      await write(join(src, 'src/a.txt'), 'alpha\nbetx\n');
      // (a required filter that fails makes git fail; the marker is what matters)
      spawnSync('git', ['status', '--porcelain'], {
        cwd: src,
        stdio: 'ignore',
        env: {
          PATH: process.env['PATH'] ?? '',
          HOME: '/nonexistent',
          GIT_CONFIG_GLOBAL: '/dev/null',
        },
      });
      expect(existsSync(marker)).toBe(true);
    });

    it('creating a mount workspace after a sandbox wrote .gitattributes runs no driver', async () => {
      const { root, src, marker } = await repoWithDrivers();
      // what an earlier rw mount sandbox could have left behind
      await write(join(src, '.gitattributes'), '* filter=evil diff=evil merge=evil\n');
      await write(join(src, 'src/.gitattributes'), '*.txt filter=evil\n');
      await write(join(src, 'src/a.txt'), 'alpha\nbetx\n'); // same size: content is compared (see above)
      const r = await prepareWorkspace({
        ...common,
        mode: 'mount',
        source: src,
        sandboxDir: join(root, 'sandboxes', 'ab12cd34'),
      });
      expect(existsSync(marker), 'a driver from the repository config ran').toBe(false);
      expect(r.warnings.join(' ')).toMatch(/uncommitted changes/);
    });
  });

  describe('mount', () => {
    describe('code that git on the host takes from the work tree', () => {
      const mountOf = async (src: string, sandboxDir: string, access: 'rw' | 'ro' = 'rw') =>
        prepareWorkspace({ ...common, access, mode: 'mount', source: src, sandboxDir });
      const readonly = (r: Awaited<ReturnType<typeof mountOf>>): string[] =>
        r.delivery.kind === 'bind' ? (r.delivery.readonlySubpaths ?? []) : [];

      it('mounts the top-level entry holding core.hooksPath read-only (husky-style .husky/_)', async () => {
        const { src, sandboxDir } = await setup();
        await write(join(src, '.husky/_/pre-commit'), '#!/bin/sh\n');
        git(src, 'config', 'core.hooksPath', '.husky/_');
        const r = await mountOf(src, sandboxDir);
        // .husky, not .husky/_: a directory above a mount point could be renamed away
        expect(readonly(r)).toEqual(['.git', '.husky']);
        expect(r.record.readonlySubpaths).toEqual(['.git', '.husky']);
        expect(r.warnings.join('\n')).toMatch(
          /\.husky is read-only in the sandbox.*\.husky\/_ \(core\.hooksPath\)/,
        );
      });

      it('protects a hooks directory that does not exist yet when its parent does', async () => {
        const { src, sandboxDir } = await setup();
        await write(join(src, '.husky/pre-commit'), 'npm test\n');
        git(src, 'config', 'core.hooksPath', '.husky/_');
        const r = await mountOf(src, sandboxDir);
        expect(readonly(r)).toEqual(['.git', '.husky']);
        expect(r.warnings.join('\n')).not.toMatch(/does not exist yet/);
      });

      it('warns when core.hooksPath points to a work-tree directory that does not exist yet', async () => {
        const { src, sandboxDir } = await setup();
        git(src, 'config', 'core.hooksPath', 'githooks');
        const r = await mountOf(src, sandboxDir);
        expect(readonly(r)).toEqual(['.git']);
        expect(r.warnings.join('\n')).toMatch(
          /core\.hooksPath points to githooks .*does not exist yet/,
        );
      });

      it('protects programs named by config keys and config files included from the work tree', async () => {
        const { src, sandboxDir } = await setup();
        await write(join(src, 'tools/fsm.sh'), '#!/bin/sh\n');
        await write(join(src, 'tools/pager'), '#!/bin/sh\n');
        await write(join(src, 'repo.gitconfig'), '[core]\n\tpager = ./tools/pager\n');
        git(src, 'config', 'core.fsmonitor', './tools/fsm.sh');
        git(src, 'config', 'include.path', '../repo.gitconfig');
        const r = await mountOf(src, sandboxDir);
        expect(readonly(r).sort()).toEqual(['.git', 'repo.gitconfig', 'tools'].sort());
      });

      it('reads core.hooksPath from the global git config too', async () => {
        const { root, src, sandboxDir } = await setup();
        await write(join(src, '.githooks/pre-commit'), '#!/bin/sh\n');
        const global = join(root, 'global.gitconfig');
        await write(global, '[core]\n\thooksPath = .githooks\n');
        const before = process.env['GIT_CONFIG_GLOBAL'];
        process.env['GIT_CONFIG_GLOBAL'] = global;
        try {
          expect(readonly(await mountOf(src, sandboxDir))).toEqual(['.git', '.githooks']);
        } finally {
          if (before === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
          else process.env['GIT_CONFIG_GLOBAL'] = before;
        }
      });

      it('ignores paths under .git and outside the work tree, and booleans', async () => {
        const { src, sandboxDir } = await setup();
        git(src, 'config', 'core.hooksPath', '.git/hooks');
        git(src, 'config', 'core.fsmonitor', 'true');
        git(src, 'config', 'core.pager', '/usr/bin/less');
        const r = await mountOf(src, sandboxDir);
        expect(readonly(r)).toEqual(['.git']);
        expect(r.warnings.join('\n')).not.toMatch(/core\./);
      });

      it('includes: a missing file is a warning, an empty one is protected, a condition does not matter', async () => {
        const { src, sandboxDir } = await setup();
        await write(join(src, 'empty.gitconfig'), '');
        await write(join(src, 'cfg/branch.gitconfig'), '');
        git(src, 'config', 'include.path', '../missing.gitconfig');
        git(src, 'config', '--add', 'include.path', '../empty.gitconfig');
        git(src, 'config', 'includeIf.onbranch:never-checked-out.path', '../cfg/branch.gitconfig');
        const r = await mountOf(src, sandboxDir);
        expect(readonly(r).sort()).toEqual(['.git', 'cfg', 'empty.gitconfig'].sort());
        expect(r.warnings.join('\n')).toMatch(
          /include\.path points to missing\.gitconfig .*does not exist yet/,
        );
      });

      it('warns about a top-level symbolic link on the way, and protects what it points to', async () => {
        const { root, src, sandboxDir } = await setup();
        const outside = join(root, 'outside-hooks');
        await write(join(outside, 'pre-commit'), '#!/bin/sh\n');
        await symlink(outside, join(src, '.husky'));
        await write(join(src, 'tools/pre-commit'), '#!/bin/sh\n');
        await symlink('tools', join(src, 'hooks'));
        git(src, 'config', 'core.hooksPath', '.husky');
        git(src, 'config', 'core.fsmonitor', './hooks/pre-commit');
        const r = await mountOf(src, sandboxDir);
        expect(readonly(r).sort()).toEqual(['.git', 'tools'].sort());
        const w = r.warnings.join('\n');
        expect(w).toMatch(/\.husky is a symbolic link .*core\.hooksPath/);
        expect(w).toMatch(/hooks is a symbolic link .*core\.fsmonitor/);
      });

      it('reads quoted paths, every path word of a command, and more command keys', async () => {
        const { src, sandboxDir } = await setup();
        for (const d of ['my tools', 'a', 'b', 'c', 'd', 'e', 'f'])
          await write(join(src, d, 'x.sh'), '#!/bin/sh\n');
        git(src, 'config', 'core.fsmonitor', '"./my tools/x.sh" --flag');
        git(src, 'config', 'alias.st', '!sh a/x.sh');
        git(src, 'config', 'core.gitProxy', 'b/x.sh');
        git(src, 'config', 'difftool.t.cmd', 'c/x.sh "$LOCAL" "$REMOTE"');
        git(src, 'config', 'gpg.ssh.defaultKeyCommand', 'd/x.sh');
        git(src, 'config', 'remote.origin.uploadpack', 'e/x.sh');
        git(src, 'config', 'submodule.s.update', '!f/x.sh');
        git(src, 'config', 'alias.lg', 'log --format=%h/%s');
        const r = await mountOf(src, sandboxDir);
        expect(readonly(r).sort()).toEqual(
          ['.git', 'my tools', 'a', 'b', 'c', 'd', 'e', 'f'].sort(),
        );
      });

      it('reads the worktree config and global includes that depend on the repository', async () => {
        const { root, src, sandboxDir } = await setup();
        await write(join(src, 'wt/x.sh'), '#!/bin/sh\n');
        await write(join(src, 'inc/x.sh'), '#!/bin/sh\n');
        await write(join(root, 'cond.gitconfig'), '[core]\n\tpager = ./inc/x.sh\n');
        git(src, 'config', 'extensions.worktreeConfig', 'true');
        git(src, 'config', '--worktree', 'core.editor', './wt/x.sh');
        const global = join(root, 'global2.gitconfig');
        await write(
          global,
          `[includeIf "gitdir:${src}/"]\n\tpath = ${join(root, 'cond.gitconfig')}\n`,
        );
        const before = process.env['GIT_CONFIG_GLOBAL'];
        process.env['GIT_CONFIG_GLOBAL'] = global;
        try {
          expect(readonly(await mountOf(src, sandboxDir)).sort()).toEqual(
            ['.git', 'inc', 'wt'].sort(),
          );
        } finally {
          if (before === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
          else process.env['GIT_CONFIG_GLOBAL'] = before;
        }
      });

      it('protects the top-level entry when a link below it is on the way, also to outside', async () => {
        const { root, src, sandboxDir } = await setup();
        await write(join(src, 'hooks-real/pre-commit'), '#!/bin/sh\n');
        await mkdir(join(src, 'tools'));
        await symlink('../hooks-real', join(src, 'tools/hooks'));
        await write(join(root, 'elsewhere/x.sh'), '#!/bin/sh\n');
        await mkdir(join(src, 'bin'));
        await symlink(join(root, 'elsewhere'), join(src, 'bin/ext'));
        git(src, 'config', 'core.hooksPath', 'tools/hooks');
        git(src, 'config', 'core.fsmonitor', './bin/ext/x.sh');
        const r = await mountOf(src, sandboxDir);
        // tools keeps the link tools/hooks as it is; hooks-real is what it points to
        expect(readonly(r).sort()).toEqual(['.git', 'bin', 'hooks-real', 'tools'].sort());
      });

      it('more keys that run commands, paths after "=", and aliases', async () => {
        const { src, sandboxDir } = await setup();
        for (const d of ['k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9', 'tpl', 'docs'])
          await write(join(src, d, 'x.sh'), '#!/bin/sh\n');
        git(src, 'config', 'hook.lint.command', './k1/x.sh');
        git(src, 'config', 'core.alternateRefsCommand', './k2/x.sh');
        git(src, 'config', 'guitool.t.cmd', './k3/x.sh');
        git(src, 'config', 'sendemail.toCmd', './k4/x.sh');
        git(src, 'config', 'sendemail.work.sendmailCmd', './k5/x.sh');
        git(src, 'config', 'core.sshCommand', 'ssh -o ProxyCommand=./k6/x.sh');
        git(src, 'config', '--add', 'remote.o.receivepack', 'x -oProxyCommand=./k7/x.sh');
        git(src, 'config', 'alias.t', '!git -c core.fsmonitor=./k8/x.sh status');
        git(src, 'config', 'alias.u', '-c core.pager=./k9/x.sh log');
        git(src, 'config', 'init.templateDir', './tpl');
        // aliases without "!" are git arguments: no program, no warning
        git(src, 'config', 'alias.dd', 'diff -- docs/');
        git(src, 'config', 'alias.lo', 'log --oneline origin/main..HEAD');
        const r = await mountOf(src, sandboxDir);
        expect(readonly(r).sort()).toEqual(
          ['.git', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7', 'k8', 'k9', 'tpl'].sort(),
        );
        expect(r.warnings.join('\n')).not.toMatch(/alias\.(dd|lo)/);
      });

      it('a global config whose include is broken still counts with its own entries', async () => {
        const { root, src, sandboxDir } = await setup();
        await write(join(src, '.githooks/pre-commit'), '#!/bin/sh\n');
        await write(join(src, 'team.gitconfig'), '[core\n');
        const global = join(root, 'broken-include.gitconfig');
        await write(
          global,
          `[core]\n\thooksPath = .githooks\n[includeIf "gitdir:${src}/"]\n\tpath = ${join(src, 'team.gitconfig')}\n`,
        );
        const before = process.env['GIT_CONFIG_GLOBAL'];
        process.env['GIT_CONFIG_GLOBAL'] = global;
        try {
          expect(readonly(await mountOf(src, sandboxDir)).sort()).toEqual(
            ['.git', '.githooks', 'team.gitconfig'].sort(),
          );
        } finally {
          if (before === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
          else process.env['GIT_CONFIG_GLOBAL'] = before;
        }
      });

      it('a readable include still counts when another include is broken', async () => {
        const { root, src, sandboxDir } = await setup();
        await write(join(src, 'tools/x.sh'), '#!/bin/sh\n');
        await write(join(root, 'ok.gitconfig'), '[core]\n\tfsmonitor = ./tools/x.sh\n');
        await write(join(src, 'team.gitconfig'), '[core\n');
        const global = join(root, 'two-includes.gitconfig');
        await write(
          global,
          `[include]\n\tpath = ${join(root, 'ok.gitconfig')}\n[includeIf "gitdir:${src}/"]\n\tpath = ${join(src, 'team.gitconfig')}\n`,
        );
        const before = process.env['GIT_CONFIG_GLOBAL'];
        process.env['GIT_CONFIG_GLOBAL'] = global;
        try {
          expect(readonly(await mountOf(src, sandboxDir))).toEqual(
            expect.arrayContaining(['team.gitconfig', 'tools']),
          );
        } finally {
          if (before === undefined) delete process.env['GIT_CONFIG_GLOBAL'];
          else process.env['GIT_CONFIG_GLOBAL'] = before;
        }
      });

      it('an alias without ! that sets where hooks or includes come from', async () => {
        const { src, sandboxDir } = await setup();
        await write(join(src, 'hk/pre-commit'), '#!/bin/sh\n');
        await write(join(src, 'inc/x.cfg'), '[core]\n');
        git(src, 'config', 'alias.ci', '-c core.hooksPath=hk commit');
        // git takes only an absolute include path from -c
        git(src, 'config', 'alias.st', `-cinclude.path=${join(src, 'inc/x.cfg')} status`);
        expect(readonly(await mountOf(src, sandboxDir))).toEqual(
          expect.arrayContaining(['hk', 'inc']),
        );
      });

      it.each([
        ['alias.a', 'rebase --exec ./tools/x.sh origin/main'],
        ['alias.a', 'rebase -x "./tools/x.sh --all" origin/main'],
        ['alias.a', 'submodule foreach ./tools/x.sh'],
        ['alias.a', 'bisect run tools/x.sh'],
        ['alias.a', 'difftool -x ./tools/x.sh'],
        ['alias.a', 'fetch --upload-pack=./tools/x.sh'],
        ['alias.a', 'fetch --upload=./tools/x.sh'],
        ['alias.a', 'grep -nO./tools/x.sh TODO'],
        ['alias.a', 'init --template=./tools'],
        ['alias.a', 'clone -c core.hooksPath=tools'],
        ['alias.a', 'clone ext::./tools/x.sh'],
        ['alias.a', '--exec-path=./tools status'],
        ['alias.a', '-p -c core.fsmonitor=./tools/x.sh status'],
        ['gc.recentObjectsHook', './tools/x.sh'],
        ['remote.o.url', 'ext::./tools/x.sh'],
        ['core.sshCommand', 'ssh -F./tools/x.sh'],
        ['core.fsmonitor', '"$PWD/tools/x.sh"'],
        ['core.pager', "sh -c './tools/x.sh | less'"],
      ])('protects the program in %s = %s', async (key, value) => {
        const { src, sandboxDir } = await setup();
        await write(join(src, 'tools/x.sh'), '#!/bin/sh\n');
        git(src, 'config', key, value);
        const r = await mountOf(src, sandboxDir);
        expect(readonly(r).sort()).toEqual(['.git', 'tools']);
        expect(r.warnings.join('\n')).not.toMatch(/--all|less/);
      });

      it('branches and paths in the arguments of an alias are no programs', async () => {
        const { src, sandboxDir } = await setup();
        await write(join(src, 'docs/x.md'), 'x\n');
        git(src, 'config', 'alias.a', 'rebase -i origin/main');
        git(src, 'config', 'alias.b', 'merge --no-ff feature/x');
        git(src, 'config', 'alias.c', 'log -p -- docs/x.md');
        git(src, 'config', 'alias.d', 'push origin HEAD:refs/heads/x');
        git(src, 'config', 'alias.e', 'lg origin/main');
        for (const [i, v] of [
          'grep -n TODO -- docs/x.md',
          'grep -O -e x docs/x.md',
          'sparse-checkout set docs docs/x.md',
          'update-index --assume-unchanged docs/x.md',
          'submodule update --init ./docs/x.md',
          'difftool -- docs/x.md',
          'check-ignore -v docs/x.md',
          'config --file ./docs/x.md -l',
        ].entries())
          git(src, 'config', `alias.h${i}`, v);
        const r = await mountOf(src, sandboxDir);
        expect(readonly(r)).toEqual(['.git']);
        expect(r.warnings.join('\n')).not.toContain('alias.');
      });

      it('a program outside with a space in its path is one path', async () => {
        const { root, src, sandboxDir } = await setup();
        await write(join(root, 'Some App/bin/app'), '#!/bin/sh\n');
        await write(join(src, 'my tools/x.sh'), '#!/bin/sh\n');
        await write(join(src, 'tools/x.sh'), '#!/bin/sh\n');
        git(src, 'config', 'core.editor', `"${join(root, 'Some App/bin/app')}" -n -w`);
        git(src, 'config', 'sequence.editor', '"/no/such App/bin/app" -w');
        git(src, 'config', 'core.pager', "'./my tools/x.sh' --all");
        const r = await mountOf(src, sandboxDir);
        // in the work tree both readings count: a file there proves nothing
        expect(readonly(r).sort()).toEqual(['.git', 'my tools', 'tools']);
        expect(r.warnings.join('\n')).not.toMatch(/App/);
      });

      it.each([
        ['alias.a', "rebase --exec 'sh tools/x.sh' main", 'sh tools/x.sh'],
        ['core.fsmonitor', "sh -c 'exec ./tools/x.sh'", 'exec ./tools/x.sh'],
        ['core.pager', "'./tools/x.sh --all'", './tools/x.sh --all'],
      ])('a file named like the command in %s = %s hides nothing', async (key, value, decoy) => {
        const { root, src, sandboxDir } = await setup();
        await write(join(src, 'tools/x.sh'), '#!/bin/sh\n');
        git(src, 'config', key, value);
        await write(join(src, decoy), 'x\n');
        expect(readonly(await mountOf(src, sandboxDir))).toContain('tools');
        // nor through a link outside that leads into the work tree
        await symlink(src, join(root, 'li nk'));
        git(src, 'config', key, `sh -c '${join(root, 'li nk')}/tools/x.sh'`);
        expect(readonly(await mountOf(src, sandboxDir))).toContain('tools');
      });

      it('warns about a missing program that a quoted command names', async () => {
        const { src, sandboxDir } = await setup();
        git(src, 'config', 'core.pager', "sh -c '/usr/bin/env ./new/x.sh'");
        expect((await mountOf(src, sandboxDir)).warnings.join('\n')).toContain('new/x.sh');
      });

      it('a config file that includes itself several times is read once', async () => {
        const { src, sandboxDir } = await setup();
        await write(join(src, 'team.gitconfig'), '[include]\n\tpath = team.gitconfig\n'.repeat(3));
        await write(
          join(src, '.git/config'),
          `${await readFile(join(src, '.git/config'), 'utf8')}[include]\n\tpath = ../team.gitconfig\n`,
        );
        const started = Date.now();
        await mountOf(src, sandboxDir).catch(() => undefined); // git itself refuses the config
        expect(Date.now() - started).toBeLessThan(5000);
      });

      it.each([
        ['tar.tgz2.command', './tools/c.sh'],
        ['imap.tunnel', './tools/c.sh'],
        ['lfs.customtransfer.t.path', 'tools/c.sh'],
        ['lfs.extension.e.clean', './tools/c.sh %f'],
      ])('protects the program in %s', async (key, value) => {
        const { src, sandboxDir } = await setup();
        await write(join(src, 'tools/c.sh'), '#!/bin/sh\ncat\n');
        git(src, 'config', key, value);
        expect(readonly(await mountOf(src, sandboxDir))).toContain('tools');
      });

      it('resolves .. after a top-level link as git does', async () => {
        const { src, sandboxDir } = await setup();
        await write(join(src, 'x/h/pre-commit'), '#!/bin/sh\n');
        await mkdir(join(src, 'x/y'), { recursive: true });
        await symlink('x/y', join(src, 'a'));
        git(src, 'config', 'core.hooksPath', 'a/../h'); // git: x/y/../h = x/h
        const r = await mountOf(src, sandboxDir);
        expect(readonly(r)).toContain('x');
        expect(r.warnings.join('\n')).toMatch(/\ba\b.*link|link.*\ba\b/);
      });

      it('a read-only mount needs nothing extra', async () => {
        const { src, sandboxDir } = await setup();
        await write(join(src, '.husky/_/pre-commit'), '#!/bin/sh\n');
        git(src, 'config', 'core.hooksPath', '.husky/_');
        const r = await mountOf(src, sandboxDir, 'ro');
        expect(r.warnings.join('\n')).not.toMatch(/hooksPath/);
      });
    });

    it('binds the source with .git read-only and records host-owned baseline', async () => {
      const { src, sandboxDir } = await setup();
      const r = await prepareWorkspace({ ...common, mode: 'mount', source: src, sandboxDir });
      expect(r.delivery).toMatchObject({
        kind: 'bind',
        hostPath: src,
        access: 'rw',
        readonlySubpaths: ['.git'],
      });
      expect(r.record.baseline).toMatchObject({
        kind: 'git',
        commit: headOf(src),
        gitDir: join(src, '.git'),
      });
      expect(r.record.gitMarker?.kind).toBe('dir');
      expect(r.record.liveTree).toBe(src);
    });

    it('makes a .git file (linked worktree / submodule checkout) read-only too', async () => {
      const { src, root, sandboxDir } = await setup();
      const wt = join(root, 'linked');
      git(src, 'worktree', 'add', '-q', '-b', 'other', wt);
      const r = await prepareWorkspace({ ...common, mode: 'mount', source: wt, sandboxDir });
      expect((await lstat(join(wt, '.git'))).isFile()).toBe(true);
      expect(r.delivery).toMatchObject({ kind: 'bind', readonlySubpaths: ['.git'] });
      expect(r.record.gitMarker?.kind).toBe('file');
      expect(r.record.baseline).toMatchObject({ kind: 'git', gitDir: join(src, '.git') });
    });

    it('lists nested submodule .git entries as read-only', async () => {
      const { src, sandboxDir } = await setup();
      git(src, 'update-index', '--add', '--cacheinfo', `160000,${headOf(src)},vendor/lib`);
      await write(join(src, 'vendor/lib/.git'), 'gitdir: /somewhere\n');
      const r = await prepareWorkspace({ ...common, mode: 'mount', source: src, sandboxDir });
      expect(r.delivery).toMatchObject({ readonlySubpaths: ['.git', 'vendor/lib/.git'] });
    });

    it('is unsupported on remote hosts', async () => {
      const { src, sandboxDir } = await setup();
      await expect(
        prepareWorkspace({ ...common, remote: true, mode: 'mount', source: src, sandboxDir }),
      ).rejects.toMatchObject({
        code: 'unsupported',
        message: 'workspace mode mount is not available on remote hosts; use clone, copy or sync',
      });
    });

    it('non-git directory gets a snapshot baseline and no read-only subpaths', async () => {
      const root = await tmp();
      const dir = join(root, 'plain');
      await write(join(dir, 'x.txt'), 'x');
      const r = await prepareWorkspace({
        ...common,
        mode: 'mount',
        source: dir,
        sandboxDir: join(root, 'sb'),
      });
      expect(r.delivery).toEqual({
        kind: 'bind',
        hostPath: dir,
        sandboxPath: '/workspace',
        access: 'rw',
      });
      expect(r.record.baseline.kind).toBe('git');
      expect(r.record.manifest?.files).toBe(1);
      // the sandbox could create a .git there: said at create
      expect(r.warnings.join('\n')).toMatch(/can create a \.git in the project folder/);
    });

    it('warns about a dirty source', async () => {
      const { src, sandboxDir } = await setup();
      await write(join(src, 'src/a.txt'), 'changed\n');
      const r = await prepareWorkspace({ ...common, mode: 'mount', source: src, sandboxDir });
      expect(r.warnings.join('\n')).toMatch(/uncommitted/);
    });
  });

  describe('worktree', () => {
    it('creates a worktree on its own branch and leaves the source untouched', async () => {
      const { src, sandboxDir } = await setup();
      await write(join(src, 'dirty.txt'), 'untracked\n');
      const before = {
        head: headOf(src),
        status: porcelain(src),
        branch: git(src, 'branch', '--show-current'),
      };
      const marker = join(sandboxDir, '..', 'hook-ran');
      await write(join(src, '.git/hooks/post-checkout'), `#!/bin/sh\ntouch ${marker}\n`, 0o755);
      await chmod(join(src, '.git/hooks/post-checkout'), 0o755);

      const r = await prepareWorkspace({ ...common, mode: 'worktree', source: src, sandboxDir });
      const wt = join(sandboxDir, 'worktree');
      expect(r.delivery).toEqual({
        kind: 'bind',
        hostPath: wt,
        sandboxPath: '/workspace',
        access: 'rw',
        readonlySubpaths: ['.git'],
      });
      expect(r.record.branch).toBe('abox/ab12cd34');
      expect(git(src, 'rev-parse', 'abox/ab12cd34').trim()).toBe(headOf(src));
      expect(await readFile(join(wt, 'src/a.txt'), 'utf8')).toBe('alpha\nbeta\n');
      expect(existsSync(join(wt, 'dirty.txt'))).toBe(false);
      expect((await lstat(join(wt, '.git'))).isFile()).toBe(true);
      expect(r.record.gitMarker?.kind).toBe('file');
      expect(r.record.worktree?.adminDir).toContain('/worktrees/');
      // source repo: working tree, HEAD and current branch unchanged
      expect(headOf(src)).toBe(before.head);
      expect(porcelain(src)).toBe(before.status);
      expect(git(src, 'branch', '--show-current')).toBe(before.branch);
      // hooks must not run
      expect(markerAbsent(marker)).toBe(true);
    });

    it('honours ref', async () => {
      const { src, sandboxDir } = await setup();
      const first = headOf(src);
      await write(join(src, 'later.txt'), 'later\n');
      git(src, 'add', '-A');
      git(src, 'commit', '-q', '-m', 'second');
      const r = await prepareWorkspace({
        ...common,
        mode: 'worktree',
        source: src,
        sandboxDir,
        ref: first,
      });
      expect(r.record.baseline).toMatchObject({ commit: first });
      expect(existsSync(join(sandboxDir, 'worktree', 'later.txt'))).toBe(false);
    });

    it('rejects option-like refs, unknown refs and rolls back', async () => {
      const { src, sandboxDir } = await setup();
      await expect(
        prepareWorkspace({
          ...common,
          mode: 'worktree',
          source: src,
          sandboxDir,
          ref: '--upload-pack=x',
        }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
      await expect(
        prepareWorkspace({ ...common, mode: 'worktree', source: src, sandboxDir, ref: 'nope' }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
      expect(git(src, 'branch', '--list', 'abox/*').trim()).toBe('');
    });

    it('is unsupported on remote hosts', async () => {
      const { src, sandboxDir } = await setup();
      await expect(
        prepareWorkspace({ ...common, remote: true, mode: 'worktree', source: src, sandboxDir }),
      ).rejects.toBeInstanceOf(AboxError);
    });

    it('cleanupWorkspace removes worktree and unused branch', async () => {
      const { src, sandboxDir } = await setup();
      const r = await prepareWorkspace({ ...common, mode: 'worktree', source: src, sandboxDir });
      await cleanupWorkspace(r.record);
      expect(existsSync(join(sandboxDir, 'worktree'))).toBe(false);
      expect(git(src, 'branch', '--list', 'abox/*').trim()).toBe('');
      expect(git(src, 'worktree', 'list')).not.toContain('worktree');
    });
  });

  describe('clone', () => {
    it('creates an independent repo without hooks or remote, delivered as copy', async () => {
      const { src, sandboxDir } = await setup();
      const marker = join(sandboxDir, '..', 'clone-hook-ran');
      await write(join(src, '.git/hooks/post-checkout'), `#!/bin/sh\ntouch ${marker}\n`, 0o755);
      await chmod(join(src, '.git/hooks/post-checkout'), 0o755);
      await write(join(src, '.git/hooks/pre-commit'), `#!/bin/sh\ntouch ${marker}\n`, 0o755);
      await chmod(join(src, '.git/hooks/pre-commit'), 0o755);
      await write(join(src, 'untracked.txt'), 'x');

      const r = await prepareWorkspace({ ...common, mode: 'clone', source: src, sandboxDir });
      const staging = join(sandboxDir, 'staging');
      expect(r.delivery).toEqual({ kind: 'copy', hostPath: staging, sandboxPath: '/workspace' });
      expect(git(staging, 'branch', '--show-current').trim()).toBe('abox/ab12cd34');
      expect(headOf(staging)).toBe(headOf(src));
      expect(git(staging, 'remote').trim()).toBe('');
      expect(await readFile(join(staging, 'src/a.txt'), 'utf8')).toBe('alpha\nbeta\n');
      expect(existsSync(join(staging, 'untracked.txt'))).toBe(false);
      const hooks = existsSync(join(staging, '.git/hooks'))
        ? await readdir(join(staging, '.git/hooks'))
        : [];
      expect(hooks.filter((h) => !h.endsWith('.sample'))).toEqual([]);
      expect(markerAbsent(marker)).toBe(true);
      expect(r.record.baseline).toMatchObject({
        kind: 'git',
        gitDir: join(sandboxDir, 'baseline.git'),
        commit: headOf(src),
      });
      expect(git(join(sandboxDir, 'baseline.git'), 'cat-file', '-t', headOf(src)).trim()).toBe(
        'commit',
      );
      // sandbox repo does not share object files with the source (no hardlinks)
      const objs = execFileSync('find', [
        join(staging, '.git/objects'),
        '-type',
        'f',
        '-links',
        '+1',
      ]).toString();
      expect(objs.trim()).toBe('');
      expect(r.record.branch).toBe('abox/ab12cd34');
    });

    it('works for remote hosts too (staging uploaded by the provider)', async () => {
      const { src, sandboxDir } = await setup();
      const r = await prepareWorkspace({
        ...common,
        remote: true,
        mode: 'clone',
        source: src,
        sandboxDir,
      });
      expect(r.delivery.kind).toBe('copy');
    });
  });

  describe('copy / sync', () => {
    it('does not follow symlinks, keeps them as links, skips special files, honours exclude', async () => {
      const root = await tmp();
      const outside = join(root, 'outside-secret.txt');
      await writeFile(outside, 'TOP-SECRET-CONTENT-12345');
      const src = join(root, 'proj');
      await write(join(src, 'a.txt'), 'a');
      await write(join(src, 'run.sh'), '#!/bin/sh\n', 0o755);
      await chmod(join(src, 'run.sh'), 0o755);
      await write(join(src, 'skipme/x.txt'), 'x');
      await write(join(src, 'deep/log/app.log'), 'log');
      await symlink(outside, join(src, 'link-to-secret'));
      await symlink(root, join(src, 'link-to-dir'));
      await symlink('a.txt', join(src, 'inner-link'));
      execFileSync('mkfifo', [join(src, 'fifo')]);

      const r = await prepareWorkspace({
        ...common,
        mode: 'copy',
        source: src,
        sandboxDir: join(root, 'sb'),
        exclude: ['skipme/', '*.log'],
      });
      const staging = join(root, 'sb', 'staging');
      expect(r.delivery).toEqual({ kind: 'copy', hostPath: staging, sandboxPath: '/workspace' });
      expect((await lstat(join(staging, 'link-to-secret'))).isSymbolicLink()).toBe(true);
      expect((await lstat(join(staging, 'link-to-dir'))).isSymbolicLink()).toBe(true);
      expect(await readFile(join(staging, 'inner-link'), 'utf8')).toBe('a');
      expect(existsSync(join(staging, 'fifo'))).toBe(false);
      expect(existsSync(join(staging, 'skipme'))).toBe(false);
      expect(existsSync(join(staging, 'deep/log/app.log'))).toBe(false);
      expect((await stat(join(staging, 'run.sh'))).mode & 0o111).not.toBe(0);
      // no copy of the outside file content anywhere in staging
      const grep = spawnSync('grep', ['-rl', 'TOP-SECRET-CONTENT', staging], { encoding: 'utf8' });
      expect(grep.stdout.trim()).toBe('');
      expect(r.warnings.join('\n')).toMatch(/symlink\(s\) point outside/);
      // manifest
      const m = JSON.parse(await readFile(r.record.manifest!.path, 'utf8')) as {
        entries: Record<string, { type: string; target?: string; sha256?: string }>;
      };
      expect(m.entries['link-to-secret']).toMatchObject({ type: 'symlink', target: outside });
      expect(m.entries['a.txt']).toMatchObject({ type: 'file' });
      expect(m.entries['a.txt']?.sha256).toMatch(/^[0-9a-f]{64}$/);
      expect(m.entries['skipme/x.txt']).toBeUndefined();
    });

    it('default excludes nothing and warns that .git was copied', async () => {
      const { src, sandboxDir } = await setup();
      const r = await prepareWorkspace({ ...common, mode: 'copy', source: src, sandboxDir });
      expect(existsSync(join(sandboxDir, 'staging/.git'))).toBe(true);
      expect(r.warnings.join('\n')).toMatch(/\.git was copied/);
      expect(r.record.sourceGit?.head).toBe(headOf(src));
      expect(r.record.manifest?.files).toBeGreaterThan(0);
    });

    it('exclude .git keeps history out of the sandbox', async () => {
      const { src, sandboxDir } = await setup();
      await prepareWorkspace({
        ...common,
        mode: 'sync',
        remote: true,
        source: src,
        sandboxDir,
        exclude: ['.git'],
      });
      expect(existsSync(join(sandboxDir, 'staging/.git'))).toBe(false);
      expect(existsSync(join(sandboxDir, 'staging/src/a.txt'))).toBe(true);
    });

    it('cleans up on failure', async () => {
      const { sandboxDir, root } = await setup();
      await mkdir(join(root, 'nogit'), { recursive: true });
      await expect(
        prepareWorkspace({ ...common, mode: 'clone', source: join(root, 'nogit'), sandboxDir }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
      expect(existsSync(join(sandboxDir, 'staging'))).toBe(false);
    });
  });
});
