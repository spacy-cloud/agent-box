import { describe, expect, it } from 'vitest';
import {
  type AgentSandboxFacts,
  checkClaudeBypass,
  claudeSettings,
  claudeState,
  parseJsonObject,
  permissionArg,
} from './claude.js';

/**
 * Attempts to get bypass mode where it must stay off, and to abuse the settings merge (issue #55).
 * Most cases come from the independent test review of the feature.
 */
const WS_BIND = {
  type: 'bind',
  source: '/home/u/.abox/wt/x',
  target: '/workspace',
  readOnly: false,
};
const P: Record<string, unknown> = {
  privileged: false,
  capAdd: [],
  devices: [],
  user: '1000:1000',
  mounts: [WS_BIND],
};
function facts(over: Partial<AgentSandboxFacts> = {}): AgentSandboxFacts {
  return {
    backend: 'docker',
    isolation: 'container',
    workspace: { mode: 'worktree', access: 'rw', sandboxPath: '/workspace' },
    network: { mode: 'allowlist', allow: ['api.anthropic.com', 'registry.npmjs.org'] },
    mounts: [],
    secretRefs: [{ ref: 'claude-code-oauth-token', inject: 'env' }],
    provider: P,
    user: { name: 'agent', uid: 1000, sudo: false },
    ...over,
  };
}
const withProvider = (extra: Record<string, unknown>): AgentSandboxFacts =>
  facts({ provider: { ...P, ...extra } });
const bind = (source: string, target: string, readOnly = true): Record<string, unknown> => ({
  type: 'bind',
  source,
  target,
  readOnly,
});
const bypass = (f: AgentSandboxFacts): boolean => checkClaudeBypass(f).bypass;

describe('bypass decision under attack', () => {
  it('the baseline (worktree bound at the workspace, read-only .git on top) allows bypass', () => {
    expect(bypass(withProvider({ mounts: [WS_BIND, bind('/repo/.git', '/workspace/.git')] }))).toBe(
      true,
    );
  });

  it('look-alike domains, other ports and wildcards do not count as the API', () => {
    for (const allow of [
      ['api.anthropic.com.evil.tld'],
      ['evilapi.anthropic.com'],
      ['api-anthropic.com'],
      ['anthropic.com'],
      ['api.anthropic.com:8443'],
      ['api.anthropic.com', '*.amazonaws.com'],
      ['*.anthropic.com'],
      ['api.anthropic.com', '*'],
    ]) {
      expect(bypass(facts({ network: { mode: 'allowlist', allow } })), allow.join()).toBe(false);
    }
    expect(
      checkClaudeBypass(
        facts({ network: { mode: 'allowlist', allow: ['api.anthropic.com', '*.co.uk'] } }),
      ),
    ).toMatchObject({ condition: 'network', reason: expect.stringContaining('*.co.uk') });
  });

  it('engine control sockets in every spelling, as source or as target', () => {
    for (const [source, target] of [
      ['/var/run/docker.sock', '/x'],
      ['/run/docker.sock', '/x'],
      ['/run/user/1000/podman/podman.sock', '/x'],
      ['/run/containerd/containerd.sock', '/x'],
      ['/var/run/', '/x'],
      ['//var/run', '/x'],
      ['/var//run', '/x'],
      ['/var/./run/docker.sock', '/x'],
      ['/srv/harmless', '/var/run/docker.sock'],
    ] as const) {
      const f = withProvider({ mounts: [WS_BIND, bind(source, target)] });
      expect(checkClaudeBypass(f), source).toMatchObject({ condition: 'isolation' });
    }
  });

  it("the host's Claude configuration, also its siblings and other spellings", () => {
    for (const hostPath of [
      '/home/u/.claude',
      '/home/u/.claude/',
      '/home/u/.claude.json',
      '/home/u/.claude/projects',
      '/Users/u/.Claude',
      '/home/u/.claude.json.backup',
      '/home/u/.claude-work',
      '/home/u//.claude',
    ]) {
      expect(
        checkClaudeBypass(facts({ mounts: [{ hostPath, target: '/m', access: 'ro' }] })),
        hostPath,
      ).toMatchObject({ condition: 'credentials' });
      expect(
        checkClaudeBypass(withProvider({ mounts: [WS_BIND, bind(hostPath, '/m')] })),
        hostPath,
      ).toMatchObject({ bypass: false });
    }
    // a project that merely mentions claude is fine
    expect(
      bypass(facts({ mounts: [{ hostPath: '/home/u/claude-notes', target: '/m', access: 'ro' }] })),
    ).toBe(true);
  });

  it('shared namespaces, switched-off security profiles and a writable extra bind the engine reports', () => {
    for (const extra of [
      { pidMode: 'host' },
      { networkMode: 'host' },
      { ipcMode: 'host' },
      { utsMode: 'host' },
      { pidMode: 'container:abc' },
      { securityOpt: ['seccomp=unconfined'] },
      { securityOpt: ['apparmor=unconfined'] },
      { securityOpt: ['label=disable'] },
      { capAdd: 'SYS_ADMIN' },
      { mounts: [WS_BIND, bind('/home/u/projects/real', '/data', false)] },
    ]) {
      expect(bypass(withProvider(extra)), JSON.stringify(extra)).toBe(false);
    }
    // what the engine reports for an ordinary sandbox stays fine
    expect(
      bypass(
        withProvider({
          networkMode: 'abox-net-1234',
          ipcMode: 'private',
          pidMode: '',
          securityOpt: ['no-new-privileges'],
        }),
      ),
    ).toBe(true);
  });

  it('root in any form the engine reports, and odd privileged values', () => {
    for (const user of ['0', '0:0', 'root', 'root:root']) {
      expect(checkClaudeBypass(withProvider({ user })), user).toMatchObject({ condition: 'user' });
    }
    for (const privileged of ['false', 0, undefined, null]) {
      expect(bypass(withProvider({ privileged })), String(privileged)).toBe(false);
    }
  });
});

describe('arguments for claude', () => {
  it('refuses every spelling of the permission options, also after "--"', () => {
    for (const a of [
      '--dangerously-skip-permissions',
      '--dangerously-skip-permissions=true',
      '--allow-dangerously-skip-permissions',
      '--permission-mode',
      '--permission-mode=bypassPermissions',
    ]) {
      expect(permissionArg(['-c', a]), a).toBe(a);
    }
    expect(permissionArg(['--', '--permission-mode'])).toBe('--permission-mode');
  });
});

describe('settings merge', () => {
  it('no payload pollutes Object.prototype', () => {
    const payloads = [
      '{"__proto__":{"polluted":"yes","defaultMode":"bypassPermissions"}}',
      '{"permissions":{"__proto__":{"defaultMode":"bypassPermissions"}}}',
      '{"constructor":{"prototype":{"polluted":"yes"}}}',
      '{"projects":{"__proto__":{"hasTrustDialogAccepted":true,"polluted":"yes"}}}',
      '{"permissions":"__proto__"}',
      '{"permissions":[1,2,3]}',
      '[{"__proto__":{"polluted":"yes"}}]',
    ];
    for (const p of payloads) {
      for (const b of [true, false]) {
        JSON.stringify(claudeSettings(parseJsonObject(p), b));
        JSON.stringify(claudeState(parseJsonObject(p), '/workspace', b));
        for (const ws of ['__proto__', 'constructor', 'prototype', 'toString']) {
          JSON.stringify(claudeState(parseJsonObject(p), ws, b));
        }
      }
    }
    const probe = {} as Record<string, unknown>;
    expect(probe['polluted']).toBeUndefined();
    expect(probe['defaultMode']).toBeUndefined();
    expect(probe['hasTrustDialogAccepted']).toBeUndefined();
  });

  it('a workspace path "__proto__" becomes an own key and can be untrusted again', () => {
    const st = claudeState({}, '__proto__', true);
    const projects = st['projects'] as Record<string, unknown>;
    expect(Object.getPrototypeOf(projects)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(projects, '__proto__')).toBe(true);
    const back = claudeState(parseJsonObject(JSON.stringify(st)), '__proto__', false);
    const p = JSON.parse(JSON.stringify(back)) as { projects: Record<string, unknown> };
    expect(Object.getOwnPropertyDescriptor(p.projects, '__proto__')?.value).toEqual({});
  });

  it('does not change its input', () => {
    const orig = { permissions: { defaultMode: 'bypassPermissions', allow: ['x'] }, a: 1 };
    const copy = JSON.parse(JSON.stringify(orig)) as unknown;
    claudeSettings(orig, false);
    claudeState(orig, '/workspace', false);
    expect(orig).toEqual(copy);
  });

  it('deeply nested JSON does not crash the parser', () => {
    const deep = `{"a":${'['.repeat(200_000)}${']'.repeat(200_000)}}`;
    expect(() => parseJsonObject(deep)).not.toThrow();
  });

  it('normal mode after a bypass start: abox keys and the trust mark go, Claude’s own entries stay', () => {
    const settings = claudeSettings(
      {
        permissions: {
          defaultMode: 'bypassPermissions',
          disableAutoMode: 'disable',
          allow: ['Bash'],
        },
        skipDangerousModePermissionPrompt: true,
      },
      false,
    );
    // allow rules are Claude's (or the human's) and stay: see docs/security.md on reusing a sandbox
    expect(settings).toEqual({ permissions: { allow: ['Bash'] } });
    const state = claudeState(
      {
        hasCompletedOnboarding: true,
        projects: { '/workspace': { hasTrustDialogAccepted: true, allowedTools: ['Bash'] } },
      },
      '/workspace',
      false,
    );
    expect(state).toEqual({
      hasCompletedOnboarding: true,
      projects: { '/workspace': { allowedTools: ['Bash'] } },
    });
  });
});
