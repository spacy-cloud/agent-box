import { describe, expect, it } from 'vitest';
import {
  type AgentSandboxFacts,
  checkClaudeBypass,
  claudeArgv,
  claudeSettings,
  claudeState,
  parseJsonObject,
  permissionArg,
} from './claude.js';

function facts(over: Partial<AgentSandboxFacts> = {}): AgentSandboxFacts {
  return {
    backend: 'docker',
    isolation: 'container',
    workspace: { mode: 'worktree', access: 'rw', sandboxPath: '/workspace' },
    network: { mode: 'allowlist', allow: ['api.anthropic.com', 'registry.npmjs.org'] },
    mounts: [],
    secretRefs: [{ ref: 'claude-code-oauth-token', inject: 'env' }],
    provider: {
      privileged: false,
      capAdd: [],
      devices: [],
      user: '1000:1000',
      mounts: [
        { type: 'bind', source: '/home/u/.abox/wt/x', target: '/workspace', readOnly: false },
      ],
    },
    user: { name: 'agent', uid: 1000, sudo: false },
    ...over,
  };
}

function failed(f: AgentSandboxFacts): { condition: string; reason: string } {
  const d = checkClaudeBypass(f);
  if (d.bypass) throw new Error('expected bypass to be refused');
  return d;
}

describe('checkClaudeBypass', () => {
  it('allows bypass when every condition holds', () => {
    expect(checkClaudeBypass(facts())).toEqual({ bypass: true });
    for (const mode of ['copy', 'clone', 'sync', 'empty'] as const) {
      expect(
        checkClaudeBypass(facts({ workspace: { mode, access: 'rw', sandboxPath: '/workspace' } }))
          .bypass,
      ).toBe(true);
    }
    expect(checkClaudeBypass(facts({ backend: 'podman', isolation: 'hardened' })).bypass).toBe(
      true,
    );
    // a wildcard, even one that covers the API, is not an exact destination
    expect(
      checkClaudeBypass(facts({ network: { mode: 'allowlist', allow: ['*.anthropic.com'] } }))
        .bypass,
    ).toBe(false);
  });

  it('refuses the process backend: Claude would run on the host', () => {
    const d = failed(facts({ backend: 'process', isolation: 'none' }));
    expect(d.condition).toBe('isolation');
    expect(d.reason).toMatch(/host/);
  });

  it('refuses other non-container backends and weak isolation', () => {
    expect(failed(facts({ backend: 'vm', isolation: 'vm' })).condition).toBe('isolation');
    expect(failed(facts({ backend: 'python' })).condition).toBe('isolation');
    expect(failed(facts({ isolation: 'none' })).condition).toBe('isolation');
  });

  it('refuses a privileged container, added capabilities, devices and unknown hardening', () => {
    const p = facts().provider!;
    expect(failed(facts({ provider: { ...p, privileged: true } })).reason).toMatch(/privileged/);
    expect(failed(facts({ provider: { ...p, privileged: undefined } })).condition).toBe(
      'isolation',
    );
    expect(failed(facts({ provider: { ...p, capAdd: ['SYS_ADMIN'] } })).reason).toMatch(
      /SYS_ADMIN/,
    );
    expect(
      failed(facts({ provider: { ...p, devices: [{ PathOnHost: '/dev/kvm' }] } })).condition,
    ).toBe('isolation');
    expect(failed(facts({ provider: null })).condition).toBe('isolation');
  });

  it('refuses a mounted Docker socket or another host control path', () => {
    const p = facts().provider!;
    for (const source of [
      '/var/run/docker.sock',
      '/run/user/1000/podman/podman.sock',
      '/run/containerd',
    ]) {
      const d = failed(
        facts({
          provider: { ...p, mounts: [{ type: 'bind', source, target: '/x', readOnly: true }] },
        }),
      );
      expect(d.condition, source).toBe('isolation');
    }
    expect(
      failed(facts({ mounts: [{ hostPath: '/var/run/docker.sock', target: '/s', access: 'ro' }] }))
        .condition,
    ).toBe('isolation');
  });

  it('refuses a writable mount of the project, and any writable extra mount', () => {
    const d = failed(
      facts({ workspace: { mode: 'mount', access: 'rw', sandboxPath: '/workspace' } }),
    );
    expect(d.condition).toBe('workspace');
    expect(d.reason).toMatch(/git hooks/);
    expect(
      checkClaudeBypass(
        facts({ workspace: { mode: 'mount', access: 'ro', sandboxPath: '/workspace' } }),
      ).bypass,
    ).toBe(true);
    expect(
      failed(facts({ mounts: [{ hostPath: '/home/u/data', target: '/data', access: 'rw' }] }))
        .condition,
    ).toBe('workspace');
    expect(
      checkClaudeBypass(
        facts({ mounts: [{ hostPath: '/home/u/data', target: '/data', access: 'ro' }] }),
      ).bypass,
    ).toBe(true);
  });

  it('refuses an open network, no network, a wildcard and an allowlist without the API', () => {
    expect(failed(facts({ network: { mode: 'open', allow: [] } })).condition).toBe('network');
    expect(failed(facts({ network: { mode: 'none', allow: [] } })).reason).toMatch(
      /api\.anthropic\.com/,
    );
    expect(failed(facts({ network: { mode: 'allowlist', allow: ['*'] } })).reason).toMatch(/'\*'/);
    expect(
      failed(facts({ network: { mode: 'allowlist', allow: ['registry.npmjs.org'] } })).condition,
    ).toBe('network');
  });

  it('refuses without an env token, and with the host Claude configuration mounted', () => {
    expect(failed(facts({ secretRefs: [] })).condition).toBe('credentials');
    expect(
      failed(facts({ secretRefs: [{ ref: 'claude-code-oauth-token', inject: 'proxy' }] }))
        .condition,
    ).toBe('credentials');
    for (const hostPath of [
      '/home/u/.claude',
      '/home/u/.claude.json',
      '/home/u/.claude/projects',
    ]) {
      expect(
        failed(facts({ mounts: [{ hostPath, target: '/c', access: 'ro' }] })).condition,
        hostPath,
      ).toBe('credentials');
    }
    const p = facts().provider!;
    expect(
      failed(
        facts({
          provider: {
            ...p,
            mounts: [
              {
                type: 'bind',
                source: '/home/u/.claude',
                target: '/home/agent/.claude',
                readOnly: true,
              },
            ],
          },
        }),
      ).condition,
    ).toBe('credentials');
  });

  it('refuses root, sudo, a container running as root and an unknown user', () => {
    expect(failed(facts({ user: { name: 'root', uid: 0, sudo: false } })).reason).toMatch(/root/);
    expect(failed(facts({ user: { name: 'agent', uid: 1000, sudo: true } })).reason).toMatch(
      /sudo/,
    );
    expect(failed(facts({ user: null })).condition).toBe('user');
    expect(failed(facts({ provider: { ...facts().provider!, user: '0:0' } })).condition).toBe(
      'user',
    );
  });
});

describe('arguments', () => {
  it('sets the permission mode on the command line', () => {
    expect(claudeArgv(true, ['-c'])).toEqual([
      'claude',
      '--permission-mode',
      'bypassPermissions',
      '-c',
    ]);
    expect(claudeArgv(false, [])).toEqual(['claude', '--permission-mode', 'default']);
  });
  it('finds permission options a human passes through', () => {
    expect(permissionArg(['-c', '--dangerously-skip-permissions'])).toBe(
      '--dangerously-skip-permissions',
    );
    expect(permissionArg(['--permission-mode=bypassPermissions'])).toBe(
      '--permission-mode=bypassPermissions',
    );
    expect(permissionArg(['--allow-dangerously-skip-permissions'])).toBeTruthy();
    expect(permissionArg(['-p', 'hello', '--model', 'x'])).toBeUndefined();
  });
});

describe('settings files', () => {
  it('bypass: sets the keys abox owns and keeps the rest', () => {
    const out = claudeSettings({ theme: 'dark', permissions: { allow: ['Bash(ls)'] } }, true);
    expect(out).toEqual({
      theme: 'dark',
      permissions: {
        allow: ['Bash(ls)'],
        defaultMode: 'bypassPermissions',
        disableAutoMode: 'disable',
      },
      skipDangerousModePermissionPrompt: true,
    });
  });
  it('normal mode: removes what an earlier bypass start left behind', () => {
    const earlier = claudeSettings({}, true);
    expect(claudeSettings(earlier, false)).toEqual({ permissions: {} });
    expect(claudeSettings({ permissions: { defaultMode: 'plan' } }, false)).toEqual({
      permissions: { defaultMode: 'plan' },
    });
  });
  it('state: onboarding always, workspace trust only in bypass mode', () => {
    expect(claudeState({ numStartups: 3 }, '/workspace', false)).toEqual({
      numStartups: 3,
      hasCompletedOnboarding: true,
    });
    expect(
      claudeState({ projects: { '/workspace': { allowedTools: [] } } }, '/workspace', true),
    ).toEqual({
      hasCompletedOnboarding: true,
      projects: { '/workspace': { allowedTools: [], hasTrustDialogAccepted: true } },
    });
    const odd = claudeState({}, '__proto__', true);
    expect(Object.keys(odd['projects'] as object)).toEqual(['__proto__']);
    expect(({} as Record<string, unknown>)['hasTrustDialogAccepted']).toBeUndefined();
  });
  it('treats a broken or foreign file as empty', () => {
    expect(parseJsonObject('not json')).toEqual({});
    expect(parseJsonObject('[1,2]')).toEqual({});
    expect(parseJsonObject(undefined)).toEqual({});
    expect(
      claudeSettings({ permissions: 'x' } as Record<string, unknown>, true)['permissions'],
    ).toEqual({
      defaultMode: 'bypassPermissions',
      disableAutoMode: 'disable',
    });
  });
});
