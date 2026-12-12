import { spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Caller } from '@abox/core';
import { openAbox, type AboxRuntime } from '@abox/runtime';
import { makeEnv, type TestEnv } from './harness.js';

/**
 * Claude Code inside a Docker sandbox (issue #55), against a real engine (ABOX_TEST_DOCKER=1):
 * the built-in `claude-code` template builds, the sandbox user is not root, abox decides bypass
 * mode and writes Claude's settings, `claude --version` runs through `startAgent`, and the network
 * lets api.anthropic.com through while other destinations are denied. No model request is made:
 * the token is a dummy. In-process (the keyring of the test is a memory store).
 */
const DOCKER = process.env['ABOX_TEST_DOCKER'] === '1';
const HUMAN: Caller = { contextId: 'human' };
const HUMAN_YES: Caller = { contextId: 'human', humanConfirmed: true };
/** Shaped like a token from `claude setup-token` (108 characters), so abox has nothing to warn about. */
const DUMMY_TOKEN = `sk-ant-oat01-abox-test-dummy-not-a-token-${'x'.repeat(67)}`;

describe.runIf(DOCKER)('Claude Code in a Docker sandbox', () => {
  let t: TestEnv;
  let rt: AboxRuntime;
  let id = '';
  const extra: string[] = [];

  const sh = async (script: string): Promise<{ code: number; out: string }> => {
    const r = await rt.abox.exec(HUMAN, id, { argv: ['sh', '-c', script], timeoutMs: 60_000 });
    if (r.status !== 'completed') throw new Error(`exec ${r.status}`);
    return { code: r.exitCode, out: `${r.stdout}${r.stderr}` };
  };

  beforeAll(async () => {
    t = makeEnv();
    await t.secrets.set('claude-code-oauth-token', DUMMY_TOKEN);
    rt = await openAbox({ env: t.env, secretStore: t.secrets, contextId: 'human' });
    const r = await rt.abox.createSandbox(HUMAN_YES, {
      template: 'claude-code',
      name: 'claude-it',
      workspace: { mode: 'empty' },
      projectDir: t.project,
    });
    if (r.status !== 'created') throw new Error(`not created: ${JSON.stringify(r)}`);
    id = r.sandbox.id;
  }, 900_000);

  afterAll(async () => {
    for (const sid of [id, ...extra].filter(Boolean)) {
      await rt.abox.stopSandbox(HUMAN, sid).catch(() => undefined);
      await rt.abox.removeSandbox(HUMAN_YES, sid).catch(() => undefined);
    }
    await rt?.close();
    t.cleanup();
  }, 120_000);

  it('runs as a non-root user without sudo, with the token only as an environment variable', async () => {
    const u = await sh(
      'id -u; command -v sudo || echo no-sudo; test -e ~/.claude/.credentials.json && echo creds || echo no-creds',
    );
    expect(u.code).toBe(0);
    const [uid, sudo, creds] = u.out.trim().split('\n');
    expect(Number(uid)).toBeGreaterThan(0);
    expect(sudo).toBe('no-sudo');
    expect(creds).toBe('no-creds');
    const env = await sh(
      'printenv CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
    );
    // exec output masks known secret values
    expect(env.out.trim().split('\n')).toEqual(['***', '1']);
  });

  it('meets every bypass condition; startAgent writes the settings and runs claude', async () => {
    expect(await rt.abox.checkAgent(HUMAN, id, 'claude')).toEqual({
      agent: 'claude',
      sandboxId: id,
      bypass: true,
    });
    const s = await rt.abox.startAgent(HUMAN, id, {
      agent: 'claude',
      cols: 120,
      rows: 30,
      args: ['--version'],
    });
    expect(s.bypass).toBe(true);
    let out = '';
    s.stream.on('data', (d: Buffer | string) => (out += d.toString()));
    expect(await s.wait()).toBe(0);
    await s.close().catch(() => undefined);
    expect(out).toMatch(/\d+\.\d+\.\d+ \(Claude Code\)/);

    const settings = await sh('cat ~/.claude/settings.json');
    expect(JSON.parse(settings.out)).toMatchObject({
      permissions: { defaultMode: 'bypassPermissions' },
      skipDangerousModePermissionPrompt: true,
    });
    const state = await sh('cat ~/.claude.json');
    expect(JSON.parse(state.out)).toMatchObject({
      hasCompletedOnboarding: true,
      projects: { '/workspace': { hasTrustDialogAccepted: true } },
    });
    // owned by the sandbox user and private to it
    const st = await sh('id -u; stat -c "%u %a" ~/.claude/settings.json ~/.claude.json');
    const [uid, ...modes] = st.out.trim().split('\n');
    expect(modes).toEqual([`${uid} 600`, `${uid} 600`]);

    const audit = await rt.abox.queryAudit(HUMAN, { action: 'agent.start', sandboxId: id });
    expect(audit.map((e) => e.details)).toEqual([{ agent: 'claude', bypass: true }]);
    expect(JSON.stringify(await rt.abox.queryAudit(HUMAN, { limit: 500 }))).not.toContain(
      DUMMY_TOKEN,
    );
  }, 120_000);

  it('reaches api.anthropic.com through the proxy, other destinations are denied', async () => {
    const probe = (url: string): string =>
      `NODE_USE_ENV_PROXY=1 node -e "fetch('${url}',{signal:AbortSignal.timeout(20000)}).then(r=>console.log('status',r.status),e=>console.log('error',String(e.cause?.code??e.cause?.message??e.message)))"`;
    const allowed = await sh(probe('https://api.anthropic.com/'));
    expect(allowed.out).toMatch(/^status \d{3}/m);
    const denied = await sh(probe('https://example.com/'));
    expect(denied.out).toMatch(/^error /m);
    const egress = await rt.abox.queryAudit(HUMAN, {
      action: 'network.egress',
      sandboxId: id,
      limit: 200,
    });
    expect(egress.some((e) => e.decision === 'deny' && e.details?.['host'] === 'example.com')).toBe(
      true,
    );
  }, 120_000);

  it('a git worktree workspace (the template default) keeps bypass mode', async () => {
    const repo = join(t.home, 'repo');
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]): void => {
      const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.org', ...args], {
        cwd: repo,
      });
      expect(r.status, String(r.stderr)).toBe(0);
    };
    git('init', '-q', '-b', 'main');
    writeFileSync(join(repo, 'a.txt'), 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'init');
    const r = await rt.abox.createSandbox(HUMAN_YES, {
      template: 'claude-code',
      name: 'claude-wt',
      workspace: { path: repo, mode: 'worktree' },
      projectDir: repo,
    });
    if (r.status !== 'created') throw new Error(`not created: ${JSON.stringify(r)}`);
    extra.push(r.sandbox.id);
    expect(await rt.abox.checkAgent(HUMAN, r.sandbox.id, 'claude')).toMatchObject({
      bypass: true,
    });
  }, 300_000);
});
