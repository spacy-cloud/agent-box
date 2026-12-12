/**
 * Start an agent (today: Claude Code) inside a sandbox, in an interactive terminal (issue #55).
 *
 * Human only, like every terminal: starting an agent spends the human's subscription, and an agent
 * that could start further agents would get prompt-free helpers. The manager decides from what it
 * recorded about the sandbox (never from files inside it) whether bypass mode is allowed, writes
 * the two settings files Claude Code reads at start, audits `agent.start`, and opens the terminal
 * through `attachSandbox` (which audits `sandbox.attach` / `.end` and handles takeovers).
 */
import {
  AGENT_KINDS,
  type AgentKind,
  type AgentSandboxFacts,
  type BypassDecision,
  type ClaudeAuthCurrent,
  checkClaudeBypass,
  claudeAuthFingerprint,
  claudeAuthShape,
  claudeAuthWarnings,
  claudeArgv,
  claudeSettings,
  claudeState,
  parseJsonObject,
  permissionArg,
} from '../agents/claude.js';
import { AboxError } from '../errors.js';
import type { SandboxRecord } from '../state/sandbox-registry.js';
import type { TtySession } from '../types.js';
import { requireRunning } from './exec.js';
import { attachSandbox } from './interactive.js';
import type { Internals, StoredEffective } from './internals.js';
import type { AgentCheckResult, AgentSession, AgentStartOptions, Caller } from './types.js';
import { errMessage } from './util.js';

/** Claude's state file grows with its history; above this abox refuses rather than replace it. */
const SETTINGS_READ_MAX = 16 * 1024 * 1024;

function agentKind(v: unknown): AgentKind {
  if (typeof v === 'string' && (AGENT_KINDS as readonly string[]).includes(v))
    return v as AgentKind;
  throw new AboxError(
    'invalid_input',
    `unknown agent ${JSON.stringify(v)} (known: ${AGENT_KINDS.join(', ')})`,
  );
}

/** The facts the decision is based on: what the manager stored at create, nothing read from the sandbox. */
export function agentFacts(I: Internals, rec: SandboxRecord): AgentSandboxFacts {
  const view = I.toView(rec);
  const eff = rec.effective as StoredEffective | null;
  const provider = (eff?.provider ?? null) as Record<string, unknown> | null;
  return {
    backend: view.backend,
    isolation: view.isolation,
    workspace: view.workspace
      ? {
          mode: view.workspace.mode,
          access: view.workspace.access,
          sandboxPath: view.workspace.sandboxPath,
        }
      : null,
    network: view.network,
    mounts: view.mounts,
    secretRefs: view.secretRefs,
    provider,
    user: eff?.user ?? null,
  };
}

/**
 * Warnings about the login the sandbox got at create (wrong kind of token, cut off, changed in the
 * keyring since). Compares kinds, lengths and salted fingerprints; never returns or keeps a value.
 */
async function authWarnings(I: Internals, rec: SandboxRecord): Promise<string[]> {
  const recorded = (rec.effective as StoredEffective | null)?.claudeAuth;
  if (!recorded || recorded.length === 0) return [];
  const current = new Map<string, ClaudeAuthCurrent>();
  for (const r of recorded) {
    try {
      const v = await I.secretStore.get(r.ref);
      if (v) {
        current.set(r.ref, {
          ...claudeAuthShape(v),
          ...(r.salt ? { fingerprint: claudeAuthFingerprint(v, r.salt) } : {}),
        });
      }
    } catch {
      /* keyring locked or unavailable: compare with nothing */
    }
  }
  return claudeAuthWarnings(recorded, current);
}

function decide(facts: AgentSandboxFacts, bypassWanted: boolean): BypassDecision {
  const d = checkClaudeBypass(facts);
  if (!d.bypass || bypassWanted) return d;
  return {
    bypass: false,
    condition: 'requested',
    reason: 'normal mode was requested (--no-bypass)',
  };
}

/** Human only. Would the agent start in bypass mode in this sandbox, and if not, why? Changes nothing. */
export async function checkAgent(
  I: Internals,
  caller: Caller,
  id: string,
  agent: unknown,
): Promise<AgentCheckResult> {
  const ctx = await I.context(caller);
  I.requireHuman(ctx, 'agent.check', id);
  const kind = agentKind(agent);
  const rec = I.lookup(ctx, id);
  const warnings = await authWarnings(I, rec);
  return {
    agent: kind,
    sandboxId: rec.id,
    ...decide(agentFacts(I, rec), true),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

async function readJson(
  I: Internals,
  rec: SandboxRecord,
  path: string,
): Promise<Record<string, unknown>> {
  const provider = await I.providerForRecord(rec);
  try {
    const r = await provider.readFile(rec.id, path, SETTINGS_READ_MAX);
    if (r.truncated) {
      throw new AboxError(
        'conflict',
        `${path} in the sandbox is larger than ${SETTINGS_READ_MAX / 1024 / 1024} MiB; abox does not replace it`,
        { hint: 'Shrink or remove the file in the sandbox, or use a new sandbox.' },
      );
    }
    return parseJsonObject(r.data.toString('utf8'));
  } catch (e) {
    if (e instanceof AboxError && e.code === 'not_found') return {};
    throw e;
  }
}

/**
 * Human only. Writes Claude Code's settings for this start and opens `claude` in a terminal. Bypass
 * mode only when every condition holds and the caller did not ask for normal mode; a human cannot
 * force it with arguments (`--permission-mode` and the skip-permission flags are refused).
 */
export async function startAgent(
  I: Internals,
  caller: Caller,
  id: string,
  rawOpts: AgentStartOptions,
): Promise<AgentSession> {
  const ctx = await I.context(caller);
  I.requireHuman(ctx, 'agent.start', id);
  const o = (rawOpts ?? {}) as Partial<AgentStartOptions>;
  const kind = agentKind(o.agent);
  const args = o.args ?? [];
  if (
    !Array.isArray(args) ||
    args.length > 200 ||
    args.some((a) => typeof a !== 'string' || a.length > 4096 || a.includes('\0'))
  ) {
    throw new AboxError('invalid_input', 'args must be at most 200 strings without NUL');
  }
  if (o.bypass !== undefined && typeof o.bypass !== 'boolean') {
    throw new AboxError('invalid_input', 'bypass must be true or false');
  }
  const refused = permissionArg(args);
  if (refused) {
    throw new AboxError('invalid_input', `${refused} is set by abox, not by the arguments`, {
      hint: 'abox starts Claude in bypass mode when the sandbox meets every condition; use --no-bypass for normal mode.',
    });
  }
  const rec = I.lookup(ctx, id);
  requireRunning(I, rec);
  const facts = agentFacts(I, rec);
  const decision = decide(facts, o.bypass !== false);
  const bypass = decision.bypass;
  const user = facts.user?.name;
  if (!user) {
    // no recorded user: the files cannot be placed, and bypass is off anyway
    I.audit(ctx.owner, 'agent.start', {
      sandboxId: rec.id,
      decision: 'error',
      details: { agent: kind, bypass: false, message: 'sandbox user unknown' },
    });
    throw new AboxError('unsupported', 'this sandbox was created before abox recorded its user', {
      hint: 'Create a new sandbox (for example "abox agent claude -w .").',
    });
  }
  const home = `/home/${user}`;
  const workspacePath = facts.workspace?.sandboxPath ?? '/workspace';
  const provider = await I.providerForRecord(rec);
  try {
    const settings = claudeSettings(
      await readJson(I, rec, `${home}/.claude/settings.json`),
      bypass,
    );
    const state = claudeState(
      await readJson(I, rec, `${home}/.claude.json`),
      workspacePath,
      bypass,
    );
    await provider.writeFile(
      rec.id,
      `${home}/.claude/settings.json`,
      Buffer.from(`${JSON.stringify(settings, null, 2)}\n`),
      0o600,
    );
    await provider.writeFile(
      rec.id,
      `${home}/.claude.json`,
      Buffer.from(`${JSON.stringify(state, null, 2)}\n`),
      0o600,
    );
  } catch (e) {
    I.audit(ctx.owner, 'agent.start', {
      sandboxId: rec.id,
      decision: 'error',
      details: { agent: kind, bypass, message: errMessage(e) },
    });
    throw e;
  }
  const warnings = await authWarnings(I, rec);
  const details = {
    agent: kind,
    bypass,
    ...(decision.bypass ? {} : { condition: decision.condition, reason: decision.reason }),
    ...(warnings.length > 0 ? { warnings } : {}),
  };
  let session: TtySession;
  try {
    session = await attachSandbox(I, caller, rec.id, {
      cols: o.cols ?? 80,
      rows: o.rows ?? 24,
      argv: claudeArgv(bypass, args),
    });
  } catch (e) {
    // audited as started only once the terminal is open
    I.audit(ctx.owner, 'agent.start', {
      sandboxId: rec.id,
      decision: 'error',
      details: { ...details, message: errMessage(e) },
    });
    throw e;
  }
  I.audit(ctx.owner, 'agent.start', { sandboxId: rec.id, decision: 'allow', details });
  return Object.assign(session, {
    agent: kind,
    sandboxId: rec.id,
    ...decision,
    ...(warnings.length > 0 ? { warnings } : {}),
  });
}
