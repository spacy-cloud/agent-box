import { describe, expect, it, vi } from 'vitest';
import { TtyManager, type TerminalBackend, type TtyDeps } from '../../src/main/tty';

/** A backend that records what the manager does with it. */
function backend(label: string) {
  let onData: ((c: Uint8Array) => void) | undefined;
  let onExit: ((code: number | null, reason?: string) => void) | undefined;
  const b: TerminalBackend & { written: string[]; closed: number } = {
    label,
    written: [],
    closed: 0,
    write: (d) => void b.written.push(d),
    resize: () => undefined,
    close: () => void (b.closed += 1),
    onData: (cb) => void (onData = cb),
    onExit: (cb) => void (onExit = cb),
  };
  return {
    b,
    emit: (s: string) => onData?.(new TextEncoder().encode(s)),
    exit: (code: number | null) => onExit?.(code),
  };
}

function manager(over: Partial<TtyDeps> = {}) {
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const shell = backend('shell');
  const agent = backend('claude');
  const deps: TtyDeps = {
    send: (channel, payload) => void sent.push({ channel, payload }),
    openSandbox: vi.fn(() => Promise.resolve(shell.b)),
    openSsh: vi.fn(() => Promise.reject(new Error('no ssh'))),
    openAgent: vi.fn(() =>
      Promise.resolve({
        backend: agent.b,
        mode: { bypass: false, condition: 'network', reason: 'the network is open' },
      }),
    ),
    ...over,
  };
  return { m: new TtyManager(deps), deps, sent, shell, agent };
}

describe('TtyManager: agent terminals', () => {
  it('opens Claude through openAgent and returns its permission mode', async () => {
    const { m, deps } = manager();
    const r = await m.open({
      kind: 'agent',
      agent: 'claude',
      id: 'local/ab12cd34',
      cols: 90,
      rows: 20,
    });
    expect(deps.openAgent).toHaveBeenCalledWith('local/ab12cd34', 'claude', true, {
      cols: 90,
      rows: 20,
    });
    expect(deps.openSandbox).not.toHaveBeenCalled();
    expect(r).toMatchObject({
      kind: 'agent',
      label: 'claude',
      cols: 90,
      rows: 20,
      agentMode: { bypass: false, condition: 'network', reason: 'the network is open' },
    });
  });

  it('passes an explicit bypass: false on and only false', async () => {
    const { m, deps } = manager();
    await m.open({
      kind: 'agent',
      agent: 'claude',
      id: 'local/a',
      bypass: false,
      cols: 80,
      rows: 24,
    });
    expect(deps.openAgent).toHaveBeenLastCalledWith('local/a', 'claude', false, {
      cols: 80,
      rows: 24,
    });
  });

  it('forwards output, input and exit like any terminal, and a shell has no agent mode', async () => {
    const { m, sent, agent } = manager();
    const r = await m.open({ kind: 'agent', agent: 'claude', id: 'local/a', cols: 80, rows: 24 });
    agent.emit('hello');
    m.input(r.sessionId, 'y');
    expect(agent.b.written).toEqual(['y']);
    agent.exit(0);
    expect(sent.map((s) => s.channel)).toEqual(['evt:tty-data', 'evt:tty-exit']);
    expect(m.size).toBe(0);
    const sh = await m.open({ kind: 'sandbox', id: 'local/a', cols: 80, rows: 24 });
    expect(sh).not.toHaveProperty('agentMode');
  });

  it('opens no session when the manager refuses the start', async () => {
    const { m } = manager({
      openAgent: () =>
        Promise.reject(Object.assign(new Error('denied'), { code: 'policy_denied' })),
    });
    await expect(
      m.open({ kind: 'agent', agent: 'claude', id: 'local/a', cols: 80, rows: 24 }),
    ).rejects.toThrow('denied');
    expect(m.size).toBe(0);
  });
});
