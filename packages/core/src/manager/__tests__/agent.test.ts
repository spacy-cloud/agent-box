import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseConfig } from '../../config/config.js';
import type { Abox } from '../abox.js';
import { A, EMPTY_WS, HUMAN, HUMAN_YES, created, fakeOf, makeEnv, openAbox } from './harness.js';
import type { OpenOpts, TestEnv } from './harness.js';

/** As long as a token from `claude setup-token` (108 characters). */
const TOKEN = `sk-ant-oat01-${'t'.repeat(95)}`;

let env: TestEnv;
let abox: Abox | undefined;

/** What the Docker backend reports for a sandbox created with the default hardening. */
const HARDENED = { privileged: false, capAdd: [], devices: [], user: '1000:1000', mounts: [] };

async function setup(
  o: OpenOpts & { effective?: Record<string, unknown>; token?: string } = {},
): Promise<Abox> {
  env = makeEnv();
  await env.secrets.set!('claude-code-oauth-token', o.token ?? TOKEN);
  const { effective, token: _token, ...rest } = o;
  abox = await openAbox(env, {
    fake: { capabilities: { tty: true }, effective: effective ?? HARDENED },
    ...rest,
  });
  return abox;
}
afterEach(() => {
  abox?.close();
  abox = undefined;
  env.cleanup();
});

/** A sandbox from the built-in claude-code template (empty workspace: the fake has no git). */
async function claudeBox(
  a: Abox,
  overrides: Parameters<Abox['createSandbox']>[1]['overrides'] = undefined,
): Promise<string> {
  return created(
    await a.createSandbox(HUMAN_YES, {
      template: 'claude-code',
      workspace: EMPTY_WS,
      ...(overrides ? { overrides } : {}),
    }),
  ).sandbox.id;
}

const json = (b: Buffer | undefined): Record<string, unknown> =>
  JSON.parse(b!.toString('utf8')) as Record<string, unknown>;

async function audited(a: Abox, action: string): Promise<Array<Record<string, unknown>>> {
  const rows = await a.queryAudit(HUMAN, { action, order: 'asc', limit: 100 });
  return rows.map((r) => ({ decision: r.decision, actor: r.actor, ...r.details }));
}

describe('startAgent (Claude Code inside a sandbox)', () => {
  it('starts Claude in bypass mode when every condition holds, with the settings written by abox', async () => {
    const a = await setup();
    const id = await claudeBox(a);
    const fake = fakeOf(env);

    const s = await a.startAgent(HUMAN, id, { agent: 'claude', cols: 100, rows: 30, args: ['-c'] });
    expect(s).toMatchObject({ agent: 'claude', sandboxId: id, bypass: true });
    expect(fake.ttyCalls.at(-1)).toMatchObject({
      id,
      cols: 100,
      rows: 30,
      argv: ['claude', '--permission-mode', 'bypassPermissions', '-c'],
    });
    const files = fake.sandboxFiles(id);
    expect(json(files.get('/home/agent/.claude/settings.json'))).toEqual({
      permissions: { defaultMode: 'bypassPermissions', disableAutoMode: 'disable' },
      skipDangerousModePermissionPrompt: true,
    });
    expect(json(files.get('/home/agent/.claude.json'))).toEqual({
      hasCompletedOnboarding: true,
      projects: { '/workspace': { hasTrustDialogAccepted: true } },
    });
    expect(await audited(a, 'agent.start')).toEqual([
      { decision: 'allow', actor: 'human', agent: 'claude', bypass: true },
    ]);
    // the terminal itself is audited as usual, the token never appears
    const attach = await audited(a, 'sandbox.attach');
    expect(attach).toHaveLength(1);
    expect(JSON.stringify(await a.queryAudit(HUMAN, { limit: 200 }))).not.toContain(TOKEN);
    fake.ttyExits.at(-1)!(0);
    await expect(s.wait()).resolves.toBe(0);
  });

  it('keeps what Claude stored in its files and only sets the keys abox owns', async () => {
    const a = await setup();
    const id = await claudeBox(a);
    const fake = fakeOf(env);
    await fake.writeFile(
      id,
      '/home/agent/.claude.json',
      Buffer.from(JSON.stringify({ numStartups: 7, projects: { '/workspace': { history: [1] } } })),
    );
    await fake.writeFile(
      id,
      '/home/agent/.claude/settings.json',
      Buffer.from(JSON.stringify({ model: 'opus', permissions: { allow: ['Bash(ls)'] } })),
    );
    await a.startAgent(HUMAN, id, { agent: 'claude', cols: 80, rows: 24 });
    const files = fake.sandboxFiles(id);
    expect(json(files.get('/home/agent/.claude.json'))).toEqual({
      numStartups: 7,
      hasCompletedOnboarding: true,
      projects: { '/workspace': { history: [1], hasTrustDialogAccepted: true } },
    });
    expect(json(files.get('/home/agent/.claude/settings.json'))).toMatchObject({
      model: 'opus',
      permissions: { allow: ['Bash(ls)'], defaultMode: 'bypassPermissions' },
    });
  });

  it('starts in normal mode and says why when a condition fails, removing earlier bypass settings', async () => {
    const a = await setup();
    const id = await claudeBox(a, { network: { mode: 'open' } });
    const fake = fakeOf(env);
    await fake.writeFile(
      id,
      '/home/agent/.claude/settings.json',
      Buffer.from(
        JSON.stringify({
          permissions: { defaultMode: 'bypassPermissions', disableAutoMode: 'disable' },
          skipDangerousModePermissionPrompt: true,
        }),
      ),
    );
    expect(await a.checkAgent(HUMAN, id, 'claude')).toMatchObject({
      bypass: false,
      condition: 'network',
    });
    const s = await a.startAgent(HUMAN, id, { agent: 'claude', cols: 80, rows: 24 });
    expect(s).toMatchObject({
      bypass: false,
      condition: 'network',
      reason: expect.stringMatching(/open/),
    });
    expect(fake.ttyCalls.at(-1)!.argv).toEqual(['claude', '--permission-mode', 'default']);
    const files = fake.sandboxFiles(id);
    expect(json(files.get('/home/agent/.claude/settings.json'))).toEqual({ permissions: {} });
    // the trust question stays the human's
    expect(json(files.get('/home/agent/.claude.json'))).toEqual({ hasCompletedOnboarding: true });
    expect(await audited(a, 'agent.start')).toEqual([
      {
        decision: 'allow',
        actor: 'human',
        agent: 'claude',
        bypass: false,
        condition: 'network',
        reason: expect.any(String),
      },
    ]);
    // the activity timeline shows the start with the reason
    const v = await a.activity(HUMAN, id);
    expect(v.entries.find((e) => e.action === 'agent.start')).toMatchObject({
      kind: 'exec',
      summary: expect.stringContaining('normal mode'),
      detail: { condition: 'network', reason: expect.stringMatching(/open/) },
    });
  });

  it('reports a privileged-looking or unknown container configuration as an isolation failure', async () => {
    const a = await setup({ effective: { capAdd: ['NET_ADMIN'], privileged: false } });
    const id = await claudeBox(a);
    expect(await a.checkAgent(HUMAN, id, 'claude')).toMatchObject({
      bypass: false,
      condition: 'isolation',
      reason: expect.stringContaining('NET_ADMIN'),
    });
  });

  it('honours --no-bypass', async () => {
    const a = await setup();
    const id = await claudeBox(a);
    const s = await a.startAgent(HUMAN, id, { agent: 'claude', cols: 80, rows: 24, bypass: false });
    expect(s).toMatchObject({ bypass: false, condition: 'requested' });
    expect(fakeOf(env).ttyCalls.at(-1)!.argv).toEqual(['claude', '--permission-mode', 'default']);
  });

  it('refuses permission options in the arguments: bypass cannot be forced', async () => {
    const a = await setup();
    const id = await claudeBox(a, { network: { mode: 'open' } });
    for (const arg of [
      '--dangerously-skip-permissions',
      '--permission-mode=bypassPermissions',
      '--allow-dangerously-skip-permissions',
    ]) {
      await expect(
        a.startAgent(HUMAN, id, { agent: 'claude', cols: 80, rows: 24, args: [arg] }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
    expect(fakeOf(env).ttyCalls).toHaveLength(0);
    await expect(
      a.startAgent(HUMAN, id, { agent: 'codex' as 'claude', cols: 80, rows: 24 }),
    ).rejects.toMatchObject({ code: 'invalid_input' });
  });

  it('is human only: an agent can neither start nor check an agent', async () => {
    const a = await setup();
    const id = await claudeBox(a);
    await expect(
      a.startAgent(A, id, { agent: 'claude', cols: 80, rows: 24 }),
    ).rejects.toMatchObject({ code: 'policy_denied' });
    await expect(a.checkAgent(A, id, 'claude')).rejects.toMatchObject({ code: 'policy_denied' });
    expect(fakeOf(env).ttyCalls).toHaveLength(0);
    expect(fakeOf(env).sandboxFiles(id).has('/home/agent/.claude/settings.json')).toBe(false);
    expect((await audited(a, 'agent.start_denied'))[0]).toMatchObject({ decision: 'deny' });
  });

  it('the default policy keeps the claude-code template away from agents', async () => {
    const a = await setup({ bare: true });
    await expect(
      a.createSandbox({ contextId: 'default' }, { template: 'claude-code', workspace: EMPTY_WS }),
    ).rejects.toMatchObject({ code: 'policy_denied' });
  });

  it('normal mode after a bypass start takes the workspace trust back', async () => {
    const a = await setup();
    const id = await claudeBox(a);
    const fake = fakeOf(env);
    await a.startAgent(HUMAN, id, { agent: 'claude', cols: 80, rows: 24 });
    fake.ttyExits.at(-1)!(0);
    await a.startAgent(HUMAN, id, { agent: 'claude', cols: 80, rows: 24, bypass: false });
    expect(json(fake.sandboxFiles(id).get('/home/agent/.claude.json'))).toEqual({
      hasCompletedOnboarding: true,
      projects: { '/workspace': {} },
    });
    expect(json(fake.sandboxFiles(id).get('/home/agent/.claude/settings.json'))).toEqual({
      permissions: {},
    });
  });

  it('refuses to replace a state file it cannot read whole, and changes nothing', async () => {
    const a = await setup();
    const id = await claudeBox(a);
    const fake = fakeOf(env);
    const big = Buffer.from(`{"history":"${'x'.repeat(17 * 1024 * 1024)}"}`);
    await fake.writeFile(id, '/home/agent/.claude.json', big);
    await expect(
      a.startAgent(HUMAN, id, { agent: 'claude', cols: 80, rows: 24 }),
    ).rejects.toMatchObject({ code: 'conflict' });
    expect(fake.sandboxFiles(id).get('/home/agent/.claude.json')!.length).toBe(big.length);
    expect(fake.sandboxFiles(id).has('/home/agent/.claude/settings.json')).toBe(false);
    expect(fake.ttyCalls).toHaveLength(0);
    expect((await audited(a, 'agent.start'))[0]).toMatchObject({ decision: 'error' });
  });

  it('audits a start whose terminal does not open as an error, not as started', async () => {
    env = makeEnv();
    await env.secrets.set!('claude-code-oauth-token', TOKEN);
    abox = await openAbox(env, { fake: { capabilities: { tty: false }, effective: HARDENED } });
    const id = await claudeBox(abox);
    await expect(
      abox.startAgent(HUMAN, id, { agent: 'claude', cols: 80, rows: 24 }),
    ).rejects.toMatchObject({ code: 'unsupported' });
    expect(await audited(abox, 'agent.start')).toEqual([
      expect.objectContaining({ decision: 'error', bypass: true }),
    ]);
  });

  it('takes bypass only as a boolean, and never returns the token', async () => {
    const a = await setup();
    const id = await claudeBox(a);
    for (const bypass of ['false', 0, null]) {
      await expect(
        a.startAgent(HUMAN, id, {
          agent: 'claude',
          cols: 80,
          rows: 24,
          bypass: bypass as unknown as boolean,
        }),
      ).rejects.toMatchObject({ code: 'invalid_input' });
    }
    const s = await a.startAgent(HUMAN, id, { agent: 'claude', cols: 80, rows: 24 });
    const { stream: _stream, ...rest } = s;
    expect(JSON.stringify(rest)).not.toContain('sk-ant-oat01');
    expect(JSON.stringify(await a.checkAgent(HUMAN, id, 'claude'))).not.toContain('sk-ant-oat01');
  });

  it('needs a running sandbox', async () => {
    const a = await setup();
    const id = await claudeBox(a);
    await a.stopSandbox(HUMAN, id);
    await expect(
      a.startAgent(HUMAN, id, { agent: 'claude', cols: 80, rows: 24 }),
    ).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('the login the sandbox got (token warnings)', () => {
  const API_KEY = `sk-ant-api03-${'k'.repeat(95)}`;
  const start = (a: Abox, id: string) =>
    a.startAgent(HUMAN, id, { agent: 'claude', cols: 80, rows: 24 });

  it('says nothing about a token from claude setup-token', async () => {
    const a = await setup();
    const id = await claudeBox(a);
    expect((await a.checkAgent(HUMAN, id, 'claude')).warnings).toBeUndefined();
    expect((await start(a, id)).warnings).toBeUndefined();
  });

  it('warns about an API key passed as CLAUDE_CODE_OAUTH_TOKEN, and audits it without the value', async () => {
    const a = await setup({ token: API_KEY });
    const id = await claudeBox(a);
    const s = await start(a, id);
    expect(s.bypass).toBe(true);
    expect(s.warnings).toHaveLength(1);
    expect(s.warnings![0]).toContain('is an API key');
    expect(s.warnings![0]).toContain('ANTHROPIC_API_KEY');
    expect((await a.checkAgent(HUMAN, id, 'claude')).warnings).toEqual(s.warnings);
    const [row] = await audited(a, 'agent.start');
    expect(row!['warnings']).toEqual(s.warnings);
    expect(JSON.stringify(s)).not.toContain(API_KEY);
    expect(JSON.stringify(await a.queryAudit(HUMAN, { limit: 200 }))).not.toContain(API_KEY);
  });

  it('warns about a token cut off when pasted, with its length', async () => {
    const a = await setup({ token: TOKEN.slice(0, 89) });
    const id = await claudeBox(a);
    const w = (await a.checkAgent(HUMAN, id, 'claude')).warnings;
    expect(w).toHaveLength(1);
    expect(w![0]).toContain('only 89 characters');
  });

  it('warns about a value that is no token at all', async () => {
    const a = await setup({ token: 'not-a-token' });
    const id = await claudeBox(a);
    expect((await a.checkAgent(HUMAN, id, 'claude')).warnings![0]).toContain(
      'does not start like a token',
    );
  });

  it('says when the keyring value changed after the sandbox was created', async () => {
    const a = await setup({ token: TOKEN.slice(0, 89) });
    const id = await claudeBox(a);
    await env.secrets.set!('claude-code-oauth-token', TOKEN);
    const w = (await a.checkAgent(HUMAN, id, 'claude')).warnings ?? [];
    expect(w).toHaveLength(2);
    expect(w[1]).toContain('changed in the keyring after this sandbox was created');
    // a new sandbox gets the new value, and the warnings are gone
    const fresh = await claudeBox(a);
    expect((await a.checkAgent(HUMAN, fresh, 'claude')).warnings).toBeUndefined();
  });

  it('notices a renewed token of the same kind and length, and keeps only a salted fingerprint', async () => {
    const a = await setup();
    const id = await claudeBox(a);
    const renewed = `sk-ant-oat01-${'r'.repeat(95)}`;
    await env.secrets.set!('claude-code-oauth-token', renewed);
    const w = (await a.checkAgent(HUMAN, id, 'claude')).warnings ?? [];
    expect(w).toHaveLength(1);
    expect(w[0]).toContain('changed in the keyring');
    const view = JSON.stringify(await a.inspectSandbox(HUMAN, id));
    expect(view).not.toContain(TOKEN.slice(13, 30));
    expect(view).not.toContain(renewed.slice(13, 30));
  });

  it('masks the token a sandbox was created with, also after the keyring got a new one', async () => {
    const renewed = `sk-ant-oat01-${'r'.repeat(95)}`;
    const a = await setup({
      fake: { execHandler: () => ({ stdout: `old ${TOKEN}\nnew ${renewed}\n` }) },
    });
    const id = await claudeBox(a);
    const backend = fakeOf(env);
    await env.secrets.set!('claude-code-oauth-token', renewed);
    a.close();
    // another process, which never saw the old value
    abox = await openAbox(env, { providers: { docker: () => backend } });
    const r = await abox.exec(HUMAN, id, { command: 'env' });
    expect(JSON.stringify(r)).toContain('old ***');
    expect(JSON.stringify(r)).not.toContain(TOKEN.slice(13, 30));
    expect(JSON.stringify(r)).not.toContain(renewed.slice(13, 30));
  });

  it('does not wait for a backend that never says what a sandbox was created with', async () => {
    const renewed = TOKEN.replace(/ab/g, 'cd');
    const a = await setup({ fake: { execHandler: () => ({ stdout: `new ${renewed}\n` }) } });
    const id = await claudeBox(a);
    const backend = fakeOf(env);
    await env.secrets.set!('claude-code-oauth-token', renewed);
    let asked = 0;
    const createdEnv = backend.createdEnv.bind(backend);
    backend.createdEnv = () => (asked++ === 0 ? new Promise(() => undefined) : createdEnv(id));
    const r = await a.exec(HUMAN, id, { command: 'env' });
    expect(JSON.stringify(r)).toContain('new ***');
    // nothing was kept from the attempt that failed
    await a.exec(HUMAN, id, { command: 'env' });
    expect(asked).toBeGreaterThan(1);
  }, 20_000);

  it('keeps no fingerprint of a value that could be guessed', async () => {
    const stored = async (token: string): Promise<string> => {
      const a = await setup({ token });
      await claudeBox(a);
      a.close();
      abox = undefined;
      let all = '';
      for (const e of readdirSync(env.aboxHome, { withFileTypes: true, recursive: true }))
        if (e.isFile()) all += readFileSync(join(e.parentPath, e.name), 'latin1');
      env.cleanup();
      return all;
    };
    expect(await stored(TOKEN)).toMatch(/"fingerprint":"[0-9a-f]{32}"/);
    for (const token of ['a-password', TOKEN.slice(0, 30)]) {
      const state = await stored(token);
      expect(state).toContain('claudeAuth');
      expect(state).not.toContain('"fingerprint"');
    }
    env = makeEnv();
  });

  it('follows the env mapping in config.yaml (an API key as ANTHROPIC_API_KEY is fine)', async () => {
    const config = parseConfig(
      'secrets:\n  claude-code-oauth-token:\n    env: ANTHROPIC_API_KEY\n',
    );
    const a = await setup({ token: API_KEY, config });
    const id = await claudeBox(a);
    expect((await a.checkAgent(HUMAN, id, 'claude')).warnings).toBeUndefined();
    abox?.close();
    env.cleanup();
    const b = await setup({ config });
    const id2 = await claudeBox(b);
    expect((await b.checkAgent(HUMAN, id2, 'claude')).warnings![0]).toContain(
      'passed as an API key',
    );
  });
});
