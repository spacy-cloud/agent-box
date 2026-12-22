/**
 * Claude Code inside a sandbox (issue #55): when may it run without permission prompts
 * ("bypass mode"), and which settings files make it start that way.
 *
 * Everything here is pure: the manager collects the facts about a sandbox, `checkClaudeBypass`
 * decides, and `claudeSettings` / `claudeState` merge the two files Claude Code reads at start.
 * abox never weakens a sandbox to make bypass possible: a failed condition only means that
 * Claude starts in its normal mode, with prompts, and the human is told which condition failed.
 */
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { domainCovered } from '../policy/domains.js';
import type {
  AccessMode,
  BackendKind,
  IsolationLevel,
  NetworkMode,
  WorkspaceMode,
} from '../types.js';
import { isolationAtLeast } from '../types.js';

/** The agents abox can start in a sandbox. */
export const AGENT_KINDS = ['claude'] as const;
export type AgentKind = (typeof AGENT_KINDS)[number];

/** The built-in template made for Claude Code. */
export const CLAUDE_TEMPLATE = 'claude-code';
/** Destination Claude Code needs; the `anthropic` network preset. */
export const CLAUDE_API_HOST = 'api.anthropic.com';
/** Program started in the sandbox. */
export const CLAUDE_PROGRAM = 'claude';

/** The conditions, in the order they are checked; the first one that fails is reported. */
export const BYPASS_CONDITIONS = [
  'isolation',
  'workspace',
  'network',
  'credentials',
  'user',
] as const;
export type BypassCondition = (typeof BYPASS_CONDITIONS)[number];

/** What the manager knows about a sandbox; collected from its record, never from inside it. */
export interface AgentSandboxFacts {
  backend: BackendKind;
  isolation: IsolationLevel;
  workspace: { mode: WorkspaceMode; access: AccessMode; sandboxPath: string } | null;
  network: { mode: NetworkMode; allow: readonly string[] };
  /** Extra mounts of the template (not the workspace). */
  mounts: ReadonlyArray<{ hostPath: string; target: string; access: AccessMode }>;
  /** How secrets are injected (refs only, never values). */
  secretRefs: ReadonlyArray<{ ref: string; inject: string }>;
  /** What the backend reported at create (`effective.provider`): privileged, capAdd, devices, mounts, user. */
  provider: Record<string, unknown> | null;
  /** The sandbox user as the template defined it; absent for sandboxes created before it was recorded. */
  user: { name: string; uid: number; sudo: boolean } | null;
}

export type BypassDecision =
  { bypass: true } | { bypass: false; condition: BypassCondition | 'requested'; reason: string };

/** Workspace modes that give the sandbox its own files (nothing it writes reaches the project directly). */
const COPY_MODES: ReadonlySet<WorkspaceMode> = new Set([
  'copy',
  'clone',
  'worktree',
  'sync',
  'empty',
]);

/** Host paths that would hand the sandbox control over the host or over the human's Claude login. */
function isHostControlPath(p: string): boolean {
  const s = posix.normalize(p).replace(/\/+$/, '');
  return (
    /\.sock$/.test(s) ||
    /(^|\/)(docker|containerd|podman|crio)(\.sock)?$/.test(s) ||
    /^\/(var\/)?run(\/|$)/.test(s)
  );
}
/** `~/.claude`, `~/.claude.json` and their siblings (`.claude.json.backup`, `.claude-work`, macOS `.Claude`). */
function isClaudeConfigPath(p: string): boolean {
  return /(^|\/)\.claude([.\-_][^/]*)?(\/|$)/i.test(posix.normalize(p));
}

/** Engine namespace modes that share the host's (or another container's) namespace. */
function sharedNamespace(v: unknown): boolean {
  return typeof v === 'string' && (v === 'host' || v.startsWith('container:'));
}

function fail(condition: BypassCondition, reason: string): BypassDecision {
  return { bypass: false, condition, reason };
}

function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}

/**
 * Decides whether Claude Code may start in bypass mode in this sandbox. Every condition must hold;
 * the first one that does not is returned with a sentence for the human.
 */
export function checkClaudeBypass(f: AgentSandboxFacts): BypassDecision {
  // 1. real isolation: a container backend, not privileged, nothing added, no host control socket
  if (f.backend !== 'docker' && f.backend !== 'podman') {
    return fail(
      'isolation',
      f.backend === 'process'
        ? 'the process backend has no isolation: Claude would run on the host'
        : `backend '${f.backend}' is not a container backend (Docker or Podman)`,
    );
  }
  if (!isolationAtLeast(f.isolation, 'container')) {
    return fail('isolation', `isolation is '${f.isolation}', at least 'container' is needed`);
  }
  const p = f.provider;
  if (!p) return fail('isolation', 'the backend did not report how the container is configured');
  if (p['privileged'] !== false) return fail('isolation', 'the container is privileged');
  const capAdd =
    typeof p['capAdd'] === 'string' ? [p['capAdd']].filter(Boolean) : list(p['capAdd']);
  if (capAdd.length > 0) {
    return fail('isolation', `the container has added capabilities (${capAdd.join(', ')})`);
  }
  if (list(p['devices']).length > 0)
    return fail('isolation', 'host devices are passed into the container');
  for (const ns of ['pidMode', 'ipcMode', 'utsMode', 'networkMode'] as const) {
    if (sharedNamespace(p[ns])) {
      return fail('isolation', `the container shares a namespace (${ns} ${String(p[ns])})`);
    }
  }
  const unconfined = list(p['securityOpt']).find(
    (o) => typeof o === 'string' && /unconfined|^label[=:]disable$/i.test(o),
  );
  if (unconfined !== undefined) {
    return fail('isolation', `a security profile is switched off (${String(unconfined)})`);
  }
  const workspaceTarget = f.workspace ? posix.normalize(f.workspace.sandboxPath) : undefined;
  for (const m of list(p['mounts'])) {
    const mm = (m ?? {}) as Record<string, unknown>;
    const src = typeof mm['source'] === 'string' ? mm['source'] : '';
    const dst = typeof mm['target'] === 'string' ? mm['target'] : '';
    if (mm['type'] === 'bind' && (isHostControlPath(src) || isHostControlPath(dst))) {
      return fail('isolation', `a host control path is mounted (${src || dst})`);
    }
    if (mm['type'] === 'bind' && isClaudeConfigPath(src)) {
      return fail('credentials', `the host's Claude configuration is mounted (${src})`);
    }
    // the engine's own view: a writable host directory other than the workspace
    if (
      mm['type'] === 'bind' &&
      mm['readOnly'] !== true &&
      dst !== '' &&
      posix.normalize(dst) !== workspaceTarget
    ) {
      return fail('workspace', `${src || 'a host directory'} is mounted read-write at ${dst}`);
    }
  }

  // 2. the workspace is the sandbox's own: no writable path into the project or the host
  if (f.workspace) {
    if (f.workspace.mode === 'mount' && f.workspace.access !== 'ro') {
      return fail(
        'workspace',
        'the workspace is your project directory mounted read-write; Claude could change files your machine runs (git hooks, .envrc, editor tasks). Use copy, clone or worktree',
      );
    }
    if (f.workspace.mode !== 'mount' && !COPY_MODES.has(f.workspace.mode)) {
      return fail('workspace', `workspace mode '${f.workspace.mode}' is not a copy`);
    }
  }
  for (const m of f.mounts) {
    if (isClaudeConfigPath(m.hostPath)) {
      return fail('credentials', `the host's Claude configuration is mounted (${m.hostPath})`);
    }
    if (isHostControlPath(m.hostPath)) {
      return fail('isolation', `a host control path is mounted (${m.hostPath})`);
    }
    if (m.access !== 'ro') {
      return fail('workspace', `${m.hostPath} is mounted read-write at ${m.target}`);
    }
  }

  // 3. the network is an allowlist that reaches the Anthropic API
  if (f.network.mode === 'open') {
    return fail('network', 'the network is open; bypass mode needs an allowlist');
  }
  if (f.network.mode !== 'allowlist') {
    return fail(
      'network',
      `the network is '${f.network.mode}': Claude cannot reach ${CLAUDE_API_HOST}`,
    );
  }
  const wildcard = f.network.allow.find((a) => a.includes('*'));
  if (wildcard !== undefined) {
    return fail(
      'network',
      wildcard === '*'
        ? "the allowlist contains '*', which allows every destination"
        : `the allowlist contains the wildcard '${wildcard}'; bypass mode needs exact destinations`,
    );
  }
  if (!domainCovered(CLAUDE_API_HOST, f.network.allow)) {
    return fail('network', `the allowlist does not contain ${CLAUDE_API_HOST}`);
  }

  // 4. own, revocable credentials: an abox secret in the environment
  if (!f.secretRefs.some((s) => s.inject === 'env')) {
    return fail(
      'credentials',
      'no token: the template injects no secret as an environment variable (see "abox secret set claude-code-oauth-token")',
    );
  }

  // 5. a non-root user without sudo (Claude Code refuses bypass mode as root anyway)
  if (!f.user) {
    return fail('user', 'the sandbox user is not known (sandbox created by an older abox)');
  }
  if (f.user.uid === 0 || f.user.sudo) {
    return fail(
      'user',
      f.user.uid === 0 ? 'the sandbox user is root' : 'the sandbox user has sudo',
    );
  }
  const reported = typeof p['user'] === 'string' ? p['user'] : '';
  if (reported !== '' && /^(0|root)(:|$)/.test(reported)) {
    return fail('user', 'the container runs as root');
  }
  return { bypass: true };
}

/** Claude Code options that switch the permission mode; refused in the arguments a human passes through. */
const PERMISSION_ARGS = [
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--permission-mode',
];
export function permissionArg(args: readonly string[]): string | undefined {
  return args.find((a) => PERMISSION_ARGS.some((p) => a === p || a.startsWith(`${p}=`)));
}

/** argv for the terminal: the mode is set on the command line, which wins over every settings file. */
export function claudeArgv(bypass: boolean, args: readonly string[]): string[] {
  return [CLAUDE_PROGRAM, '--permission-mode', bypass ? 'bypassPermissions' : 'default', ...args];
}

type Json = Record<string, unknown>;

function asObject(v: unknown): Json {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? { ...(v as Json) } : {};
}

/** Parses a JSON object file from the sandbox; anything else (missing, broken, an array) counts as empty. */
export function parseJsonObject(text: string | undefined): Json {
  if (!text) return {};
  try {
    return asObject(JSON.parse(text) as unknown);
  } catch {
    return {};
  }
}

/**
 * `~/.claude/settings.json`: the user settings in the sandbox, with the keys abox owns set for this
 * start. In bypass mode the consent dialog and the offer to switch to auto mode are turned off; in
 * normal mode those keys are removed again, so no earlier bypass start leaves them behind.
 */
export function claudeSettings(existing: Json, bypass: boolean): Json {
  const out = asObject(existing);
  const permissions = asObject(out['permissions']);
  if (bypass) {
    permissions['defaultMode'] = 'bypassPermissions';
    permissions['disableAutoMode'] = 'disable';
    out['skipDangerousModePermissionPrompt'] = true;
  } else {
    if (permissions['defaultMode'] === 'bypassPermissions') delete permissions['defaultMode'];
    delete permissions['disableAutoMode'];
    delete out['skipDangerousModePermissionPrompt'];
  }
  out['permissions'] = permissions;
  return out;
}

/**
 * `~/.claude.json`: Claude Code's own state. Onboarding is marked done (it would try to reach the
 * network before the first prompt). The workspace is marked trusted only in bypass mode; in normal
 * mode the mark is removed again, so the trust question stays the human's.
 */
export function claudeState(existing: Json, workspacePath: string, bypass: boolean): Json {
  const out = asObject(existing);
  out['hasCompletedOnboarding'] = true;
  const projects = asObject(out['projects']);
  const own = Object.prototype.hasOwnProperty.call(projects, workspacePath);
  if (bypass || own) {
    const project = asObject(own ? projects[workspacePath] : undefined);
    if (bypass) project['hasTrustDialogAccepted'] = true;
    else delete project['hasTrustDialogAccepted'];
    // `projects` keys are paths chosen by abox; defineProperty keeps a path like "__proto__" an own key
    Object.defineProperty(projects, workspacePath, {
      value: project,
      enumerable: true,
      writable: true,
      configurable: true,
    });
    out['projects'] = projects;
  }
  return out;
}

// -- the token Claude gets ---------------------------------------------------------------------

/** Environment variables Claude Code takes its login from. */
export const CLAUDE_AUTH_ENVS = [
  'CLAUDE_CODE_OAUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
] as const;

/**
 * What kind of value a secret holds, by its prefix: `oauth` from `claude setup-token`
 * (`sk-ant-oat01-…`), `api-key` from the Console (`sk-ant-api03-…`), anything else `other`.
 */
export type ClaudeAuthKind = 'oauth' | 'api-key' | 'other';

/** Kind and length of a value; never the value. */
export interface ClaudeAuthShape {
  kind: ClaudeAuthKind;
  length: number;
}

/** What a sandbox got at create, per secret Claude reads its login from. */
export interface ClaudeAuthRecord extends ClaudeAuthShape {
  ref: string;
  env: string;
  /**
   * Random per sandbox, and `claudeAuthFingerprint(value, salt)`: tells a renewed token of the same
   * kind and length from the old one. Absent in records written before it was added, and for values
   * that `claudeAuthHasFingerprint` excludes.
   */
  salt?: string;
  fingerprint?: string;
}

/** A keyring value now, as `claudeAuthWarnings` compares it with the record. */
export interface ClaudeAuthCurrent extends ClaudeAuthShape {
  fingerprint?: string;
}

/**
 * Salted SHA-256 of a value, 128 bits in hex. Only stored where `claudeAuthHasFingerprint` holds;
 * it lets abox tell whether the keyring still holds what a sandbox got, nothing more.
 */
export function claudeAuthFingerprint(value: string, salt: string): string {
  return createHash('sha256').update(salt).update('\0').update(value).digest('hex').slice(0, 32);
}

/**
 * May a fingerprint of this value be stored? Only of a long token with a known prefix, which is
 * random: anything else (a password, a token cut off early) could be guessed offline from the state.
 */
export function claudeAuthHasFingerprint(shape: ClaudeAuthShape): boolean {
  return shape.kind !== 'other' && shape.length >= 60;
}

/** Tokens from `claude setup-token` are longer than this; a shorter one was cut off when pasted. */
export const OAUTH_MIN_LENGTH = 100;

export function claudeAuthShape(value: string): ClaudeAuthShape {
  const kind: ClaudeAuthKind = /^sk-ant-oat\d+-/.test(value)
    ? 'oauth'
    : /^sk-ant-api\d+-/.test(value)
      ? 'api-key'
      : 'other';
  return { kind, length: [...value].length };
}

/**
 * Warnings about the login a sandbox got at create (`recorded`), and about the keyring value now
 * (`current`, by ref; absent when it cannot be read). Compared by salted fingerprint where the
 * record has one, otherwise by kind and length: abox does not keep the value. Empty when nothing looks wrong or nothing was recorded (older sandboxes).
 */
export function claudeAuthWarnings(
  recorded: readonly ClaudeAuthRecord[] | undefined,
  current: ReadonlyMap<string, ClaudeAuthCurrent> = new Map(),
): string[] {
  const out: string[] = [];
  for (const r of recorded ?? []) {
    const what = `the secret ${r.ref} (${r.env})`;
    if (r.env === 'CLAUDE_CODE_OAUTH_TOKEN') {
      if (r.kind === 'api-key') {
        out.push(
          `${what} is an API key (sk-ant-api…), not a token from "claude setup-token": Claude will answer 401. ` +
            `Store the token from "claude setup-token", or pass an API key as ANTHROPIC_API_KEY ` +
            `(config.yaml: secrets: { ${r.ref}: { env: ANTHROPIC_API_KEY } }).`,
        );
      } else if (r.kind === 'other') {
        out.push(
          `${what} does not start like a token from "claude setup-token" (sk-ant-oat01-…): Claude will probably answer 401.`,
        );
      } else if (r.length < OAUTH_MIN_LENGTH) {
        out.push(
          `${what} has only ${r.length} characters; a token from "claude setup-token" is longer. ` +
            `It was probably cut off when pasted: store it again and check the length "abox secret set" prints.`,
        );
      }
    } else if (r.env === 'ANTHROPIC_API_KEY' && r.kind !== 'api-key') {
      out.push(
        r.kind === 'oauth'
          ? `${what} is a token from "claude setup-token", but it is passed as an API key: Claude will answer 401. ` +
              `Remove the env mapping for ${r.ref} in config.yaml.`
          : `${what} does not start like an API key (sk-ant-api…): Claude will probably answer 401.`,
      );
    }
    const now = current.get(r.ref);
    const changed =
      now !== undefined &&
      (r.fingerprint !== undefined && now.fingerprint !== undefined
        ? now.fingerprint !== r.fingerprint
        : now.kind !== r.kind || now.length !== r.length);
    if (changed) {
      out.push(
        `${r.ref} changed in the keyring after this sandbox was created; the sandbox still has the old value. ` +
          `Create a new sandbox to use the new one.`,
      );
    }
  }
  return out;
}
