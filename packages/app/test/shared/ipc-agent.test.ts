import { describe, expect, it } from 'vitest';
import { IPC } from '../../src/shared/ipc';

/** `tty:open` with kind `agent`: the renderer names the agent and the sandbox, never a command or a mode. */
const ok = (v: unknown): boolean => IPC['tty:open'].safeParse(v).success;
const base = { kind: 'agent', agent: 'claude', id: 'local/ab12cd34', cols: 80, rows: 24 };

describe('tty:open kind agent', () => {
  it('takes agent claude, a sandbox id, a size and an optional boolean bypass', () => {
    expect(ok(base)).toBe(true);
    expect(ok({ ...base, bypass: false })).toBe(true);
    expect(ok({ ...base, bypass: true })).toBe(true);
  });

  it('refuses arguments, commands, modes and other agents from the renderer', () => {
    for (const extra of [
      { args: ['--dangerously-skip-permissions'] },
      { argv: ['sh'] },
      { command: 'claude' },
      { permissionMode: 'bypassPermissions' },
      { bypass: 'true' },
      { bypass: 1 },
      { agent: 'codex' },
      { agent: 'Claude' },
      JSON.parse('{"__proto__":{"args":["x"]}}') as Record<string, unknown>,
      { constructor: { prototype: { x: 1 } } },
    ]) {
      expect(ok({ ...base, ...extra }), JSON.stringify(extra)).toBe(false);
    }
  });

  it('refuses an empty or oversized sandbox id', () => {
    expect(ok({ ...base, id: '' })).toBe(false);
    expect(ok({ ...base, id: 'x'.repeat(10_000) })).toBe(false);
  });
});
