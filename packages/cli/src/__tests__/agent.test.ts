import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AgentCheckResult, Caller } from '@abox/core';
import type { AboxRuntime } from '@abox/runtime';
import { makeEnv, run, type TestEnv } from './harness.js';

/** What `abox agent claude` prints and refuses, against a stub manager (the decision is tested in packages/core). */
const ID = 'local/1a2b3c4d';

let t: TestEnv;
beforeEach(() => {
  t = makeEnv();
});
afterEach(() => t.cleanup());

function stub(result: AgentCheckResult): { calls: unknown[]; rt: AboxRuntime } {
  const calls: unknown[] = [];
  const abox = {
    checkAgent: (caller: Caller, id: string, agent: string) => {
      calls.push({ caller, id, agent });
      return Promise.resolve(result);
    },
    startAgent: () => Promise.reject(new Error('must not start')),
    createSandbox: () => Promise.reject(new Error('must not create')),
  };
  const rt = {
    abox,
    caller: { contextId: 'human' },
    close: () => Promise.resolve(),
  } as unknown as AboxRuntime;
  return { calls, rt };
}

describe('abox agent claude', () => {
  it('--check says that bypass mode is on', async () => {
    const s = stub({ agent: 'claude', sandboxId: ID, bypass: true });
    const r = await run(t, ['agent', 'claude', ID, '--check'], {
      openRuntime: () => Promise.resolve(s.rt),
    });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('bypass mode on');
    expect(s.calls).toEqual([{ caller: { contextId: 'human' }, id: ID, agent: 'claude' }]);
  });

  it('--check names the failed condition, also in --json', async () => {
    const s = stub({
      agent: 'claude',
      sandboxId: ID,
      bypass: false,
      condition: 'network',
      reason: 'the network is open; bypass mode needs an allowlist',
    });
    const r = await run(t, ['agent', 'claude', ID, '--check'], {
      openRuntime: () => Promise.resolve(s.rt),
    });
    expect(r.stdout).toContain('normal mode with permission prompts (network: the network is open');
    const j = await run(t, ['--json', 'agent', 'claude', ID, '--check'], {
      openRuntime: () => Promise.resolve(s.rt),
    });
    expect(j.json).toMatchObject({ ok: true, data: { bypass: false, condition: 'network' } });
  });

  it('--check prints the warnings about the token, also in --json', async () => {
    const warning =
      'the secret claude-code-oauth-token (CLAUDE_CODE_OAUTH_TOKEN) has only 89 characters';
    const s = stub({ agent: 'claude', sandboxId: ID, bypass: true, warnings: [warning] });
    const r = await run(t, ['agent', 'claude', ID, '--check'], {
      openRuntime: () => Promise.resolve(s.rt),
    });
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toContain('bypass mode on');
    expect(r.stdout).toContain(`warning: ${warning}`);
    const j = await run(t, ['--json', 'agent', 'claude', ID, '--check'], {
      openRuntime: () => Promise.resolve(s.rt),
    });
    expect(j.json).toMatchObject({ ok: true, data: { warnings: [warning] } });
  });

  it('needs an interactive terminal to start Claude', async () => {
    const s = stub({ agent: 'claude', sandboxId: ID, bypass: true });
    const r = await run(t, ['--json', 'agent', 'claude', ID], {
      openRuntime: () => Promise.resolve(s.rt),
    });
    expect(r.code).toBe(2);
    expect(r.json.hint).toContain('abox exec');
  });

  it('refuses options for a new sandbox together with an existing one, and --check without one', async () => {
    const s = stub({ agent: 'claude', sandboxId: ID, bypass: true });
    const open = { openRuntime: () => Promise.resolve(s.rt) };
    expect((await run(t, ['agent', 'claude', ID, '-w', '.'], open)).code).toBe(2);
    expect((await run(t, ['agent', 'claude', ID, '--template', 'node-dev'], open)).code).toBe(2);
    expect((await run(t, ['agent', 'claude', '--check'], open)).code).toBe(2);
    expect((await run(t, ['agent', 'claude', '--mode', 'copy'], open)).code).toBe(2);
  });

  it('reads text after "--" as arguments for claude, not as a sandbox', async () => {
    const s = stub({ agent: 'claude', sandboxId: ID, bypass: true });
    const open = { openRuntime: () => Promise.resolve(s.rt) };
    const none = await run(t, ['--json', 'agent', 'claude', '--check', '--', 'fix the bug'], open);
    expect(none.code).toBe(2);
    expect(none.json.message).toContain('--check needs a sandbox');
    const named = await run(t, ['agent', 'claude', ID, '--check', '--', 'fix the bug'], open);
    expect(named.code, named.stderr).toBe(0);
    expect(s.calls).toEqual([{ caller: { contextId: 'human' }, id: ID, agent: 'claude' }]);
  });

  it('is listed in the help', async () => {
    const h = await run(t, ['agent', 'claude', '--help']);
    expect(h.stdout).toContain('--no-bypass');
    expect(h.stdout).toContain('--check');
  });
});
