import { createHash, randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import { PassThrough, Readable as ReadableCtor, pipeline } from 'node:stream';
import Docker from 'dockerode';
import { AboxError, SKILLS_DIR, collectBuildContext, parseSandboxId } from '@abox/core';
import type {
  BackendKind,
  BackendStatus,
  CacheVolume,
  CopyOutOptions,
  DirEntry,
  ExecEvent,
  ExecRequest,
  ExecResult,
  DiskSpace,
  ForeignResource,
  HostConnection,
  ImageStatus,
  IsolationLevel,
  NetworkEvent,
  NetworkSpec,
  PortForwardRequest,
  PreparedImage,
  PrepareOptions,
  ProviderCapabilities,
  ProviderSnapshot,
  ResolvedTemplate,
  ResourceUsage,
  SandboxFilter,
  SandboxId,
  SandboxInfo,
  SandboxPortForward,
  SandboxProvider,
  SandboxSpec,
  TtyOptions,
  TtySession,
} from '@abox/core';
import { buildImage, pullImage } from './build.js';
import {
  assertCacheMount,
  cacheVolumeLabels,
  cacheVolumeName,
  ensureCacheVolume,
  listCacheVolumes,
  ownCachePaths,
  removeCacheVolumes,
} from './caches.js';
import { renderDockerfile } from './dockerfile.js';
import {
  envName,
  isSnapshotImageTag,
  parseSnapshotRef,
  snapshotComment,
  snapshotLayerSize,
} from './snapshots.js';
import {
  EXPIRY_STORAGE_RESOLUTION_MS,
  effectiveExpiresAt,
  clearExpiryFile,
  hasMovableExpiry,
  toEpochSeconds,
  writeExpiryFile,
} from './expiry.js';
import {
  FORWARD_CONFIG_DIR,
  FORWARD_EXPIRES_PATH,
  FORWARD_PORT,
  FORWARD_UID,
  ensureForwardImage,
  parseForwardLog,
} from './forward.js';
import { effectiveFromInspect, infoFromLabels } from './info.js';
import { isAbortError, mapEngineError, statusOf } from './errors.js';
import { Demux, openTty, runExec, simpleExec, streamExec } from './exec.js';
import {
  FILE_EXIT,
  READ_FILE_SCRIPT,
  UNPACK_SCRIPT,
  WRITE_FILE_SCRIPT,
  assertStoppedWriteAllowed,
  assertWritablePath,
  fileScriptError,
  getFile,
  mkdirP,
  putArchiveStream,
  putFile,
  reownDir,
  resolveStoppedReadable,
  sandboxPath,
} from './files.js';
import { buildHostConfig, checkBindSource, checkMountTarget, ttlEntrypoint } from './hostconfig.js';
import {
  CA_BUNDLE_PATH,
  CA_CERT_PATH,
  CA_DIR,
  EGRESS_NETWORK,
  EXPIRY_FILE,
  LABEL,
  OPEN_NETWORK,
  PROXY_ALIAS,
  PROXY_PORT,
  TMP_STASH,
  containerName,
  forwardName,
  imageRepoName,
  internalNetName,
  isValidHost,
  isValidInstanceId,
  isValidShort,
  proxyName,
  snapshotBaseRepo,
  snapshotRepo,
} from './labels.js';
import {
  PROXY_CA_PATH,
  PROXY_CONFIG_DIR,
  PROXY_CONFIG_PATH,
  PROXY_RUN_DIR,
  PROXY_USER,
  PROXY_USER_UID,
  defaultProxyAssets,
  ensureProxyImage,
  parseProxyLine,
  PROXY_CONFIG_READ_MAX,
  proxyConfigKeys,
  proxyConfigJson,
  type ProxyAssets,
} from './proxy.js';
import { limitEngineResponses } from './response-limit.js';
import { usageFromEngineStats } from './stats.js';
import type { EngineStats } from './stats.js';
import { extractArchiveSafe, packHostPath, tarFromEntries, tarEntries } from './tar.js';
import {
  INTERNAL_NETWORK_OPTIONS,
  type NetworkInspectLike,
  dockerDnsLeakVersion,
  internalNetworkProblem,
} from './internal-net.js';

const MiB = 1024 * 1024;
const DEFAULT_MAX_OUTPUT = 16 * MiB;

export interface DockerProviderOptions {
  /** The container engine: `docker` (default) or `podman`. Decides the default socket and the wording. */
  kind?: 'docker' | 'podman';
  /**
   * Backend kind that is reported (`SandboxInfo.backend`), stamped as label `abox.backend` and used to
   * filter `list()` / `inspect()`: a provider only sees the sandboxes of its own backend kind, so the
   * plain docker provider does not list the sandboxes of the python backend (which is built on this
   * provider) and vice versa. Default: the engine `kind`.
   */
  backendKind?: 'docker' | 'podman' | 'python';
  /**
   * Id of the abox installation that uses this provider. It is stamped as label `abox.instance` on
   * every container, network, proxy sidecar, built image and snapshot image, and `list`, `inspect`,
   * `remove`, `gcImages` and the network cleanup only see objects carrying the same id. Two
   * installations (another `ABOX_HOME`, another user in the docker group, CI) on one engine therefore
   * never treat each other's sandboxes as orphans. Objects without the label (older versions, other
   * tools) belong to nobody: they are never listed, removed or garbage-collected, `status()` only
   * reports how many exist. Without an id the provider only sees objects that carry no instance
   * label either. `@abox/runtime` generates and persists one id per data directory.
   */
  instanceId?: string;
  /** Engine socket; overrides `host.engineSocket`. */
  socketPath?: string;
  /** Inject a pre-built client (tests). */
  docker?: Docker;
  /** Name of a stronger OCI runtime (e.g. `runsc`, `kata`); isolation becomes `hardened` only if the engine has it. */
  hardenedRuntime?: string;
  /** Labels added to every engine object abox creates (images, containers, networks). Tests use `abox.test=1`. */
  extraLabels?: Record<string, string>;
  /** Override the proxy assets (`false` disables allowlist mode). */
  proxy?: ProxyAssets | false;
  /** Upper bound for the `/tmp` tmpfs in bytes (default 256 MiB, never above half of the memory limit). */
  tmpfsBytes?: number;
  /** Seconds the engine waits after SIGTERM before SIGKILL on `stop` (default 5). */
  stopTimeoutSec?: number;
}

interface EngineFacts {
  version: string;
  apiVersion: string;
  rootless: boolean;
  storageDriver: string;
  backingFs: string;
  runtimes: string[];
  diskQuota: boolean;
  cgroupVersion: string;
  raw: Record<string, unknown>;
}

export function defaultSocketPath(kind: 'docker' | 'podman'): string {
  if (kind === 'podman') {
    const host = process.env['CONTAINER_HOST'];
    if (host?.startsWith('unix://')) return host.slice('unix://'.length);
    const runtime = process.env['XDG_RUNTIME_DIR'] ?? `/run/user/${process.getuid?.() ?? 1000}`;
    return path.join(runtime, 'podman', 'podman.sock');
  }
  const host = process.env['DOCKER_HOST'];
  if (host?.startsWith('unix://')) return host.slice('unix://'.length);
  return '/var/run/docker.sock';
}

function userIds(c: Docker.ContainerInspectInfo): { uid: number; gid: number } {
  const [u, g] = (c.Config.User ?? '').split(':');
  const uid = Number(u);
  const gid = Number(g ?? u);
  if (!Number.isInteger(uid) || uid <= 0) {
    throw new AboxError('internal', `Sandbox ${c.Name} has no numeric non-root user`);
  }
  return { uid, gid: Number.isInteger(gid) ? gid : uid };
}

/** `uid:gid` to run the read-only file scripts as, the container's own default when it has none. */
function execUser(c: Docker.ContainerInspectInfo): string | undefined {
  try {
    const { uid, gid } = userIds(c);
    return `${uid}:${gid}`;
  } catch {
    return undefined;
  }
}

/**
 * Mount points of the sandbox's tmpfs mounts (always `/tmp`). The archive API cannot see them: it
 * reads and writes the image directory hidden below the mount.
 */
function tmpfsRoots(c: Docker.ContainerInspectInfo): string[] {
  const roots = new Set<string>(['/tmp']);
  for (const t of Object.keys(c.HostConfig?.Tmpfs ?? {})) roots.add(path.posix.normalize(t));
  for (const m of c.Mounts ?? [])
    if (m.Type === 'tmpfs') roots.add(path.posix.normalize(m.Destination));
  return [...roots];
}

/** The tmpfs mount point that contains (or is) `p`, if any. */
function tmpfsRootOf(c: Docker.ContainerInspectInfo, p: string): string | undefined {
  return tmpfsRoots(c).find((r) => p === r || p.startsWith(`${r}/`));
}

/** `sh -c` script: args are <path>; packs it as `./<basename>` (exit 3 when it does not exist). */
const TMPFS_PACK_SCRIPT =
  '[ -e "$1" ] || [ -L "$1" ] || exit 3; d=${1%/*}; [ -n "$d" ] || d=/; exec tar -cf - -C "$d" -- "./${1##*/}"';

function envArray(env: Record<string, string>): string[] {
  return Object.entries(env).map(([k, v]) => `${k}=${v}`);
}

function errText(e: unknown): string {
  const j = (e as { json?: { message?: string } } | undefined)?.json?.message;
  return j ?? (e instanceof Error ? e.message : String(e));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class DockerProvider implements SandboxProvider {
  readonly kind: BackendKind;
  /** The container engine behind this provider (not the reported backend kind). */
  readonly engine: 'docker' | 'podman';
  /** Instance id stamped on and required of every engine object; `undefined` = unlabelled objects only. */
  readonly instanceId: string | undefined;
  readonly host: HostConnection;
  private currentIsolation: IsolationLevel = 'container';
  private readonly docker: Docker;
  private readonly socketPath: string;
  private readonly opts: DockerProviderOptions;
  private readonly proxyAssets: ProxyAssets | undefined;
  private facts: EngineFacts | undefined;
  private readonly inflight = new Map<string, Promise<PreparedImage>>();
  /** Snapshots of one sandbox run one after the other (see `snapshot`). */
  private readonly snapshotQueue = new Map<string, Promise<unknown>>();

  constructor(host: HostConnection, opts: DockerProviderOptions = {}) {
    this.engine = opts.kind ?? 'docker';
    this.kind = opts.backendKind ?? this.engine;
    this.host = host;
    this.opts = opts;
    if (opts.instanceId !== undefined && !isValidInstanceId(opts.instanceId))
      throw new AboxError(
        'invalid_input',
        `Invalid instance id "${opts.instanceId}" (use 1-64 characters of [A-Za-z0-9_.-])`,
      );
    this.instanceId = opts.instanceId;
    this.socketPath = opts.socketPath ?? host.engineSocket ?? defaultSocketPath(this.engine);
    this.docker = opts.docker ?? new Docker({ socketPath: this.socketPath });
    // A remote engine is another machine: what it answers is read into memory only up to a limit.
    if (host.kind === 'ssh' && opts.docker === undefined) limitEngineResponses(this.docker);
    this.proxyAssets = opts.proxy === false ? undefined : (opts.proxy ?? defaultProxyAssets);
    if (!isValidHost(host.host))
      throw new AboxError('invalid_input', `Invalid host id: ${host.host}`);
  }

  get isolation(): IsolationLevel {
    return this.currentIsolation;
  }

  /** The configured stronger OCI runtime (`runsc`, `kata`, ...); isolation is `hardened` only once the engine is known to have it. */
  get hardenedRuntime(): string | undefined {
    return this.opts.hardenedRuntime;
  }

  private get remote(): boolean {
    return this.host.kind === 'ssh';
  }

  /** Labels for every engine object abox creates: the extra labels and the instance id. */
  private get extra(): Record<string, string> {
    return {
      ...(this.opts.extraLabels ?? {}),
      ...(this.instanceId !== undefined ? { [LABEL.instance]: this.instanceId } : {}),
    };
  }

  /**
   * Labels for containers. A container inherits the labels of its image, and the environment image
   * cache is keyed by template hash only: an unscoped provider (no instance id) that reuses an
   * image built by an installation with an instance id would inherit that foreign `abox.instance`
   * and could not find its own sandbox right after `create` ("Unknown sandbox"). Containers
   * therefore always carry the instance label explicitly, with the empty string (read as "no
   * instance" by `ownsInstance`) for an unscoped provider.
   */
  private get containerExtra(): Record<string, string> {
    return { ...this.extra, [LABEL.instance]: this.instanceId ?? '' };
  }

  /** Does an engine object (by its labels) belong to this provider's instance? */
  private ownsInstance(labels: Record<string, string> | null | undefined): boolean {
    const v = labels?.[LABEL.instance];
    return (v === undefined || v === '' ? undefined : v) === this.instanceId;
  }

  /** Does a sandbox (by its labels) belong to this provider: same instance and same backend kind. */
  private ownsSandbox(labels: Record<string, string> | null | undefined): boolean {
    return this.ownsInstance(labels) && (labels?.[LABEL.backend] ?? this.kind) === this.kind;
  }

  // -------------------------------------------------------------------------
  // Infrastructure
  // -------------------------------------------------------------------------

  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      if (isAbortError(e)) throw e;
      throw mapEngineError(e, this.socketPath);
    }
  }

  /**
   * Query the engine once (version, storage driver, runtimes). Called implicitly by `create`,
   * `prepare` and `status`; call it after construction if `capabilities()` must be accurate
   * (disk quota, hardened runtime) before the first of those.
   */
  async init(): Promise<void> {
    await this.guard(async () => {
      await this.engineFacts();
    });
  }

  private async engineFacts(): Promise<EngineFacts> {
    if (this.facts) return this.facts;
    const [info, version] = await Promise.all([this.docker.info(), this.docker.version()]);
    const status = (info.DriverStatus ?? []) as string[][];
    const backingFs = status.find((r) => r[0] === 'Backing Filesystem')?.[1] ?? '';
    const driver = info.Driver ?? '';
    const diskQuota =
      ['zfs', 'btrfs', 'devicemapper'].includes(driver) ||
      (driver === 'overlay2' && backingFs === 'xfs');
    const runtimes = Object.keys(
      (info as unknown as { Runtimes?: Record<string, unknown> }).Runtimes ?? {},
    );
    const secOpts = (info.SecurityOptions ?? []) as string[];
    this.facts = {
      version: String(version.Version ?? ''),
      apiVersion: String((version as unknown as { ApiVersion?: string }).ApiVersion ?? ''),
      rootless: secOpts.some((o) => o.includes('name=rootless')),
      storageDriver: driver,
      backingFs,
      runtimes,
      diskQuota,
      cgroupVersion: String((info as unknown as { CgroupVersion?: string }).CgroupVersion ?? ''),
      raw: info as unknown as Record<string, unknown>,
    };
    const rt = this.opts.hardenedRuntime;
    if (rt && runtimes.includes(rt)) this.currentIsolation = 'hardened';
    return this.facts;
  }

  capabilities(): ProviderCapabilities {
    const allowlist = this.proxyAssets !== undefined;
    return {
      isolation: this.currentIsolation,
      networkModes: allowlist ? ['none', 'allowlist', 'open'] : ['none', 'open'],
      networkFilter: allowlist,
      workspaceDelivery: this.remote ? ['none', 'copy'] : ['none', 'bind', 'copy'],
      mounts: !this.remote,
      snapshots: true,
      // The python backend is built on this provider but prepares its own images and environment.
      snapshotClone: this.kind !== 'python',
      tty: true,
      extendExpiry: true,
      updateResources: true,
      stats: true,
      // `none` has no network interface, so nothing can reach into it; remote engines publish on
      // the remote machine's loopback, which this machine cannot reach without another ssh forward
      portForward: this.remote ? [] : allowlist ? ['allowlist', 'open'] : ['open'],
      limits: { cpus: true, memory: true, pids: true, disk: this.facts?.diskQuota ?? false },
      nonRootUser: true,
      secretInjection: ['proxy', 'env', 'file'],
      osFamilies: ['debian', 'alpine', 'fedora', 'arch'],
      remote: this.remote,
      caches: true,
    };
  }

  async status(): Promise<BackendStatus> {
    const details: string[] = [];
    const warnings: string[] = [];
    // notes about a working engine that need no action: reported by `abox doctor` as info, not warning
    const advisories: string[] = [];
    const advise = (note: string): void => {
      warnings.push(note);
      advisories.push(note);
    };
    try {
      await this.docker.ping();
    } catch (e) {
      const err = mapEngineError(e, this.socketPath);
      return {
        ok: false,
        details: [
          `${this.engine} engine unreachable at ${this.socketPath}: ${err.message}`,
          ...(err.hint ? [err.hint] : []),
        ],
        warnings,
      };
    }
    try {
      this.facts = undefined;
      const f = await this.engineFacts();
      details.push(`${this.engine} ${f.version} (API ${f.apiVersion}) at ${this.socketPath}`);
      details.push(`storage driver: ${f.storageDriver}${f.backingFs ? ` on ${f.backingFs}` : ''}`);
      details.push(`runtimes: ${f.runtimes.join(', ') || 'default'}`);
      if (f.cgroupVersion) details.push(`cgroup v${f.cgroupVersion}`);
      details.push(`disk quota (StorageOpt size): ${f.diskQuota ? 'supported' : 'not supported'}`);
      details.push(`isolation: ${this.currentIsolation}`);
      if (this.opts.hardenedRuntime && !f.runtimes.includes(this.opts.hardenedRuntime)) {
        warnings.push(
          `Configured hardened runtime "${this.opts.hardenedRuntime}" is not installed in the engine`,
        );
      }
      if (!f.rootless) {
        advise(
          `The ${this.engine} daemon is rootful: access to its socket (e.g. membership of the docker group) is root-equivalent on the host. Prefer a rootless engine.`,
        );
      }
      if (this.engine === 'docker' && dockerDnsLeakVersion(f.version)) {
        warnings.push(
          `Docker ${f.version} forwards DNS from internal networks to outside resolvers (CVE-2024-29018): network mode "allowlist" is refused; update to 26.0.0 or later`,
        );
      }
      if (!f.diskQuota) {
        advise(
          `The storage driver (${f.storageDriver}${f.backingFs ? ` on ${f.backingFs}` : ''}) has no disk quota: resources.disk cannot be enforced`,
        );
      }
      if (!this.proxyAssets)
        warnings.push(
          'Egress proxy runtime not available: network mode "allowlist" is unsupported',
        );
      const internalNets = await this.probeInternalNetwork();
      details.push(`internal networks: ${internalNets}`);
      if (internalNets !== 'work' && this.proxyAssets)
        warnings.push(`Internal networks ${internalNets}`);
      const oldNets = await this.runningSandboxesWithHostAddress().catch(() => []);
      if (oldNets.length > 0) {
        warnings.push(
          `${oldNets.length === 1 ? 'A running allowlist sandbox' : `${oldNets.length} running allowlist sandboxes`} created by an older version of abox (${oldNets.join(', ')}) still ${oldNets.length === 1 ? 'has' : 'have'} an address on the host in ${oldNets.length === 1 ? 'its' : 'their'} internal network: services of the host listening on all addresses are reachable from ${oldNets.length === 1 ? 'it' : 'them'}, past the proxy. Export what you need, then remove ${oldNets.length === 1 ? 'it' : 'them'} and create new ones (a stopped one cannot be started again).`,
        );
      }
      details.push(
        this.instanceId !== undefined
          ? `instance: ${this.instanceId}`
          : 'instance: none (only sees objects without an instance label)',
      );
      const foreign = await this.countForeignSandboxes().catch(() => 0);
      if (foreign > 0) {
        advise(
          `${foreign} abox resource${foreign === 1 ? '' : 's'} (sandboxes) of another or unknown instance present on this engine: not listed and never touched by this installation (see "abox gc --orphans")`,
        );
      }
      return { ok: true, version: f.version, rootless: f.rootless, details, warnings, advisories };
    } catch (e) {
      const err = mapEngineError(e, this.socketPath);
      return { ok: false, details: [...details, err.message], warnings };
    }
  }

  /** Running allowlist sandboxes of this installation whose internal network has a host address. */
  private async runningSandboxesWithHostAddress(): Promise<string[]> {
    const items = await this.docker.listContainers({
      filters: {
        label: [`${LABEL.managed}=1`, `${LABEL.role}=sandbox`, `${LABEL.networkMode}=allowlist`],
        status: ['running'],
      },
    });
    const out: string[] = [];
    for (const i of items) {
      const id = i.Labels?.[LABEL.id];
      if (!id || !this.ownsSandbox(i.Labels)) continue;
      const { host, short } = parseSandboxId(id);
      if (host !== this.host.host || !isValidShort(short)) continue;
      if (await this.internalNetworkProblemOf(short).catch(() => undefined)) out.push(id);
    }
    return out;
  }

  /** Sandbox containers of the engine that belong to another or no instance (or another backend kind's instance). */
  private async countForeignSandboxes(): Promise<number> {
    const items = await this.docker.listContainers({
      all: true,
      filters: { label: [`${LABEL.managed}=1`, `${LABEL.role}=sandbox`] },
    });
    return items.filter((i) => !this.ownsInstance(i.Labels)).length;
  }

  private async probeInternalNetwork(): Promise<string> {
    const name = `abox-probe-${randomBytes(4).toString('hex')}`;
    try {
      const n = await this.docker.createNetwork({
        Name: name,
        Driver: 'bridge',
        Internal: true,
        Options: { ...INTERNAL_NETWORK_OPTIONS },
        Labels: { [LABEL.managed]: '1', [LABEL.role]: 'probe', ...this.extra },
      });
      let problem: string | undefined;
      try {
        const f = await this.engineFacts();
        problem = internalNetworkProblem(this.engine, f.rootless, await n.inspect());
      } finally {
        await n.remove();
      }
      return problem ? `work, but allowlist mode is refused: ${problem}` : 'work';
    } catch (e) {
      return `do NOT work (${mapEngineError(e).message}); allowlist mode will fail`;
    }
  }

  // -------------------------------------------------------------------------
  // Images
  // -------------------------------------------------------------------------

  /** Absolute path of the template's own Dockerfile (templates with `base.dockerfile`). */
  private dockerfilePath(t: ResolvedTemplate): string | undefined {
    const rel = t.base.dockerfile;
    if (!rel) return undefined;
    const src = t.source.path;
    if (!src && !path.isAbsolute(rel)) {
      throw new AboxError(
        'invalid_input',
        'base.dockerfile needs template.source.path to resolve the Dockerfile',
      );
    }
    return path.isAbsolute(rel) ? rel : path.resolve(path.dirname(src as string), rel);
  }

  /**
   * Cache key of the environment image: `template.hash`, and for templates with their own
   * Dockerfile also the sha256 of that file's content (the template hash only covers its path).
   */
  private async cacheKey(t: ResolvedTemplate): Promise<string> {
    const df = this.dockerfilePath(t);
    if (!df) return t.hash.slice(0, 16);
    let content: Buffer;
    try {
      content = await fs.readFile(df);
    } catch {
      throw new AboxError('invalid_input', `Dockerfile not found: ${df}`);
    }
    return createHash('sha256')
      .update(t.hash)
      .update('\0')
      .update(content)
      .digest('hex')
      .slice(0, 16);
  }

  private imageTag(t: ResolvedTemplate, key: string): string {
    return `abox/${imageRepoName(t.name)}:${key}`;
  }

  private async imageInspect(ref: string): Promise<Docker.ImageInspectInfo | undefined> {
    try {
      return await this.docker.getImage(ref).inspect();
    } catch (e) {
      if (statusOf(e) === 404) return undefined;
      throw e;
    }
  }

  async prepare(template: ResolvedTemplate, opts: PrepareOptions = {}): Promise<PreparedImage> {
    return this.guard(async () => {
      const cacheKey = await this.cacheKey(template);
      const tag = this.imageTag(template, cacheKey);
      const key = `${tag}|${opts.update ? 'u' : ''}|${opts.pinnedBase ?? ''}`;
      const running = this.inflight.get(key);
      if (running) return running;
      const p = this.prepareImpl(template, tag, cacheKey, opts).finally(() =>
        this.inflight.delete(key),
      );
      this.inflight.set(key, p);
      return p;
    });
  }

  private async resolveDigest(ref: string): Promise<string | undefined> {
    if (ref.includes('@sha256:')) return ref;
    const img = await this.imageInspect(ref);
    const digests = img?.RepoDigests ?? [];
    if (digests.length === 0) return undefined;
    const norm = (n: string): string => n.replace(/^(docker\.io\/)?(library\/)?/, '');
    const repoOf = (r: string): string => {
      const noDigest = r.split('@')[0] ?? r;
      const slash = noDigest.lastIndexOf('/');
      const colon = noDigest.lastIndexOf(':');
      return colon > slash ? noDigest.slice(0, colon) : noDigest;
    };
    const repo = repoOf(ref);
    const match = digests.find((d) => norm(repoOf(d)) === norm(repo)) ?? digests[0];
    if (!match) return undefined;
    const digest = match.split('@')[1];
    return digest ? `${repo}@${digest}` : undefined;
  }

  private async prepareImpl(
    template: ResolvedTemplate,
    tag: string,
    cacheKey: string,
    opts: PrepareOptions,
  ): Promise<PreparedImage> {
    await this.engineFacts();
    const progress = opts.onProgress;
    const existing = await this.imageInspect(tag);
    const existingDigest = existing?.Config?.Labels?.[LABEL.baseDigest] || undefined;
    if (existing && !opts.update) {
      return {
        ref: tag,
        templateHash: template.hash,
        cached: true,
        ...(existingDigest ? { pinnedBase: existingDigest } : {}),
      };
    }

    let baseRef: string;
    let pinnedBase: string | undefined;
    if (template.base.dockerfile) {
      baseRef = await this.buildCustomBase(template, cacheKey, opts);
    } else {
      const os = template.base.os;
      if (!os)
        throw new AboxError('invalid_input', 'Template has neither base.os nor base.dockerfile');
      if (opts.pinnedBase && !opts.update) {
        if (!(await this.imageInspect(opts.pinnedBase)))
          await pullImage(this.docker, opts.pinnedBase, progress, opts.signal);
        pinnedBase = opts.pinnedBase;
        baseRef = opts.pinnedBase;
      } else {
        try {
          await pullImage(this.docker, os, progress, opts.signal);
        } catch (e) {
          if (isAbortError(e) || !(await this.imageInspect(os))) throw e;
          progress?.(`pull of ${os} failed (${mapEngineError(e).message}); using the local copy`);
        }
        pinnedBase = await this.resolveDigest(os);
        baseRef = pinnedBase ?? os;
      }
      if (existing && opts.update && pinnedBase && existingDigest === pinnedBase) {
        return { ref: tag, templateHash: template.hash, cached: true, pinnedBase };
      }
    }

    const dockerfile = renderDockerfile(template, {
      baseRef,
      ...(pinnedBase ? { baseDigest: pinnedBase } : {}),
    });
    const context = await tarFromEntries([
      { name: 'Dockerfile', data: Buffer.from(dockerfile, 'utf8') },
    ]);
    await buildImage(this.docker, ReadableCtor.from([context]), {
      tag,
      labels: { ...this.extra },
      ...(opts.update ? { nocache: true } : {}),
      ...(progress ? { onProgress: progress } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    if (existing && this.ownsInstance(existing.Config?.Labels)) {
      const fresh = await this.imageInspect(tag);
      if (fresh && fresh.Id !== existing.Id)
        await this.docker
          .getImage(existing.Id)
          .remove()
          .catch(() => undefined);
    }
    return {
      ref: tag,
      templateHash: template.hash,
      cached: false,
      ...(pinnedBase ? { pinnedBase } : {}),
    };
  }

  /** Templates with their own Dockerfile: build it first, our additions are layered on top. */
  private async buildCustomBase(
    template: ResolvedTemplate,
    cacheKey: string,
    opts: PrepareOptions,
  ): Promise<string> {
    const dockerfilePath = this.dockerfilePath(template) as string;
    const contextDir = path.dirname(dockerfilePath);
    const baseTag = `abox/${imageRepoName(template.name)}-base:${cacheKey}`;
    // What was reviewed and approved is the context with this digest: build nothing else. Checked
    // right before the pack and again once the engine has the files, so a file swapped in between
    // (the context is the user's or a project's directory) never ends up in an image.
    const approved = template.buildContext?.digest;
    const assertUnchanged = async (): Promise<void> => {
      if (approved === undefined) return;
      const now = await collectBuildContext(dockerfilePath);
      if (now.digest !== approved) {
        throw new AboxError(
          'conflict',
          `The build context of template "${template.name}" changed since it was approved; review again`,
          {
            hint: 'Review the template again (`abox template show` / the approval) and retry.',
            details: { approved, current: now.digest },
          },
        );
      }
    };
    await assertUnchanged();
    await buildImage(this.docker, packHostPath(contextDir, '', { uid: 0, gid: 0 }), {
      tag: baseTag,
      dockerfile: path.basename(dockerfilePath),
      labels: {
        [LABEL.managed]: '1',
        [LABEL.template]: template.name,
        [LABEL.templateHash]: template.hash,
        ...this.extra,
      },
      ...(opts.update ? { nocache: true } : {}),
      ...(opts.onProgress ? { onProgress: opts.onProgress } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
    });
    try {
      await assertUnchanged();
    } catch (e) {
      await this.docker
        .getImage(baseTag)
        .remove()
        .catch(() => undefined);
      throw e;
    }
    return baseTag;
  }

  /** Engine `inspect` of the environment image (and, without it, of the base image); nothing is built or pulled. */
  async imageStatus(template: ResolvedTemplate): Promise<ImageStatus> {
    return this.guard(async () => {
      const ref = this.imageTag(template, await this.cacheKey(template));
      const img = await this.imageInspect(ref);
      if (img) return { ref, present: true, ...(img.Size > 0 ? { sizeBytes: img.Size } : {}) };
      const os = template.base.os;
      if (template.base.dockerfile !== undefined || os === undefined)
        return { ref, present: false };
      return {
        ref,
        present: false,
        base: { ref: os, present: (await this.imageInspect(os)) !== undefined },
      };
    });
  }

  /**
   * Free space of the engine's storage root (`DockerRootDir` of its `info`), measured on this machine. A
   * remote engine, or a root that this machine cannot see, gives `undefined`. `statfs` needs no access to
   * the directory itself, so a rootful engine's `/var/lib/docker` can be measured by an ordinary user.
   */
  async diskSpace(): Promise<DiskSpace | undefined> {
    if (this.remote) return undefined;
    return this.guard(async () => {
      const root = (await this.engineFacts()).raw['DockerRootDir'];
      if (typeof root !== 'string' || !path.isAbsolute(root)) return undefined;
      try {
        const st = await fs.statfs(root);
        return {
          path: root,
          freeBytes: Number(st.bavail) * Number(st.bsize),
          totalBytes: Number(st.blocks) * Number(st.bsize),
        };
      } catch {
        return undefined;
      }
    });
  }

  async gcImages(keep: string[]): Promise<string[]> {
    return this.guard(async () => {
      const keepSet = new Set(keep);
      const images = await this.docker.listImages({ filters: { label: [`${LABEL.managed}=1`] } });
      const containers = await this.docker.listContainers({ all: true });
      const used = new Set(containers.map((c) => c.ImageID));
      const removed: string[] = [];
      for (const img of images) {
        const labels = img.Labels ?? {};
        if (labels[LABEL.role] === 'proxy') continue;
        // Base/environment images are shared caches: only delete what this instance built.
        if (!this.ownsInstance(labels)) continue;
        const hash = labels[LABEL.templateHash];
        if (!hash || keepSet.has(hash)) continue;
        const tags = (img.RepoTags ?? []).filter(
          (t) => t.startsWith('abox/') && t !== '<none>:<none>',
        );
        if (tags.length === 0 || used.has(img.Id)) continue;
        for (const t of tags) {
          try {
            await this.docker.getImage(t).remove();
            removed.push(t);
          } catch (e) {
            if (statusOf(e) !== 404 && statusOf(e) !== 409) throw e;
          }
        }
      }
      return removed;
    });
  }

  // -------------------------------------------------------------------------
  // Lookup
  // -------------------------------------------------------------------------

  private parseId(id: SandboxId): { host: string; short: string } {
    const { host, short } = parseSandboxId(id);
    if (host !== this.host.host || !isValidShort(short)) {
      throw new AboxError('not_found', `Unknown sandbox ${id}`, {
        hint: 'Use `abox list` to see sandboxes.',
      });
    }
    return { host, short };
  }

  /** Tail of the operations per sandbox that must not overlap (see `serial`). */
  private readonly serials = new Map<string, Promise<unknown>>();

  /**
   * Runs `fn` after every earlier `serial` call for the same sandbox has settled. Used so that a
   * sandbox does not start while a file is written into it as root (stopped sandboxes): the path
   * check before such a write only holds while nothing inside can change the tree. Per process.
   */
  private serial<T>(id: SandboxId, fn: () => Promise<T>): Promise<T> {
    const prev = this.serials.get(id) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.serials.set(id, tail);
    void tail.then(() => {
      if (this.serials.get(id) === tail) this.serials.delete(id);
    });
    return run;
  }

  private async load(id: SandboxId): Promise<Docker.ContainerInspectInfo> {
    const { host, short } = this.parseId(id);
    let c: Docker.ContainerInspectInfo;
    try {
      c = await this.docker.getContainer(containerName(host, short)).inspect();
    } catch (e) {
      if (statusOf(e) === 404) {
        throw new AboxError('not_found', `Unknown sandbox ${id}`, {
          hint: 'Use `abox list` to see sandboxes.',
        });
      }
      throw e;
    }
    const l = c.Config.Labels ?? {};
    if (
      l[LABEL.managed] !== '1' ||
      l[LABEL.role] !== 'sandbox' ||
      l[LABEL.id] !== id ||
      !this.ownsSandbox(l)
    ) {
      throw new AboxError('not_found', `Unknown sandbox ${id}`);
    }
    return c;
  }

  private async toInfo(c: Docker.ContainerInspectInfo): Promise<SandboxInfo> {
    const labels = c.Config.Labels ?? {};
    const info = infoFromLabels(
      labels,
      c.State.Status,
      c.Id,
      this.kind,
      Date.now(),
      {
        error: Boolean(c.State.Error),
        oomKilled: Boolean(c.State.OOMKilled),
      },
      await effectiveExpiresAt(this.docker.getContainer(c.Id), labels),
    );
    info.effective = effectiveFromInspect(c);
    return info;
  }

  async createdEnv(id: SandboxId): Promise<Record<string, string>> {
    return this.guard(async () => {
      const c = await this.load(id);
      return Object.fromEntries(
        (c.Config.Env ?? []).map((e) => {
          const eq = e.indexOf('=');
          return eq < 0 ? [e, ''] : [e.slice(0, eq), e.slice(eq + 1)];
        }),
      );
    });
  }

  async inspect(id: SandboxId): Promise<SandboxInfo> {
    return this.guard(async () => await this.toInfo(await this.load(id)));
  }

  async list(filter: SandboxFilter = {}): Promise<SandboxInfo[]> {
    return this.guard(async () => {
      const label = [
        `${LABEL.managed}=1`,
        `${LABEL.role}=sandbox`,
        `${LABEL.host}=${this.host.host}`,
      ];
      if (filter.owner) label.push(`${LABEL.owner}=${filter.owner}`);
      if (filter.template) label.push(`${LABEL.template}=${filter.template}`);
      if (this.instanceId !== undefined) label.push(`${LABEL.instance}=${this.instanceId}`);
      const items = await this.docker.listContainers({ all: true, filters: { label } });
      const now = Date.now();
      // A deadline that was moved after creation lives in the container, not in the labels.
      const infos = await Promise.all(
        items
          .filter((i) => this.ownsSandbox(i.Labels))
          .map(async (i) =>
            infoFromLabels(
              i.Labels ?? {},
              i.State,
              i.Id,
              this.kind,
              now,
              undefined,
              await effectiveExpiresAt(this.docker.getContainer(i.Id), i.Labels),
            ),
          ),
      );
      return infos
        .filter((i) => i.id !== '' && (!filter.state || i.state === filter.state))
        .sort((a, b) => a.createdAt - b.createdAt);
    });
  }

  // -------------------------------------------------------------------------
  // Foreign objects (what a deleted data directory leaves behind)
  // -------------------------------------------------------------------------

  /** The networks every instance on the engine shares: never listed, never removed. */
  private isSharedNetwork(name: string): boolean {
    return name === OPEN_NETWORK || name === EGRESS_NETWORK;
  }

  private foreignBase(
    labels: Record<string, string>,
  ): Pick<ForeignResource, 'instance' | 'engine'> &
    Partial<Pick<ForeignResource, 'aboxName' | 'sandboxId' | 'role'>> {
    return {
      instance: labels[LABEL.instance] ?? '',
      engine: this.engine,
      ...(labels[LABEL.name] ? { aboxName: labels[LABEL.name] as string } : {}),
      ...(labels[LABEL.id] ? { sandboxId: labels[LABEL.id] as string } : {}),
      ...(labels[LABEL.role] ? { role: labels[LABEL.role] as string } : {}),
    };
  }

  /**
   * Containers (sandboxes and proxy sidecars), networks and volumes that carry `abox.managed=1`
   * but not this provider's instance id (another installation, an empty or missing id). Objects
   * without any abox label and the shared `abox-open` / `abox-egress` networks are never listed.
   */
  async listForeign(): Promise<ForeignResource[]> {
    return this.guard(async () => {
      const filters = { label: [`${LABEL.managed}=1`] };
      const out: ForeignResource[] = [];
      const containers = await this.docker.listContainers({ all: true, filters });
      const foreignContainers = containers.filter((c) => !this.ownsInstance(c.Labels ?? {}));
      // The list call has no start time; "was this started a minute ago" decides whether a foreign
      // container is another abox home's live sandbox, so ask for it (a vanished one is skipped).
      const startedAt = await Promise.all(
        foreignContainers.map(async (c) => {
          try {
            const started = Date.parse(
              (await this.docker.getContainer(c.Id).inspect()).State?.StartedAt,
            );
            return started > 0 ? started : undefined; // "0001-01-01..." = never started
          } catch {
            return undefined;
          }
        }),
      );
      foreignContainers.forEach((c, i) => {
        out.push({
          kind: 'container',
          ref: c.Id,
          name: (c.Names?.[0] ?? c.Id.slice(0, 12)).replace(/^\//, ''),
          state: c.State,
          ...(c.Created ? { createdAt: c.Created * 1000 } : {}),
          ...(startedAt[i] !== undefined ? { startedAt: startedAt[i] } : {}),
          ...this.foreignBase(c.Labels ?? {}),
        });
      });
      const networks = await this.docker.listNetworks({ filters });
      for (const n of networks) {
        const labels = n.Labels ?? {};
        if (this.ownsInstance(labels) || this.isSharedNetwork(n.Name)) continue;
        const created = n.Created ? Date.parse(n.Created) : NaN;
        out.push({
          kind: 'network',
          ref: n.Id,
          name: n.Name,
          ...(Number.isFinite(created) ? { createdAt: created } : {}),
          ...this.foreignBase(labels),
        });
      }
      const volumes = await this.docker.listVolumes({ filters });
      for (const v of volumes.Volumes ?? []) {
        const labels = v.Labels ?? {};
        if (this.ownsInstance(labels)) continue;
        const created = Date.parse((v as { CreatedAt?: string }).CreatedAt ?? '');
        out.push({
          kind: 'volume',
          ref: v.Name,
          name: v.Name,
          ...(Number.isFinite(created) ? { createdAt: created } : {}),
          ...this.foreignBase(labels),
        });
      }
      // Snapshot images (and the base references of sandboxes created from one) of another installation:
      // what remains of its snapshots when its data directory is deleted. No other images are listed.
      const images = await this.docker.listImages({
        filters: { label: [`${LABEL.role}=snapshot`] },
      });
      for (const i of images) {
        const labels = i.Labels ?? {};
        if (this.ownsInstance(labels)) continue;
        for (const tag of i.RepoTags ?? []) {
          if (!isSnapshotImageTag(tag)) continue;
          out.push({
            kind: 'image',
            ref: tag,
            name: tag,
            createdAt: i.Created * 1000,
            ...this.foreignBase(labels),
          });
        }
      }
      return out;
    });
  }

  /**
   * Removes one object that `listForeign` returned. The object is inspected again: it must still
   * be abox-managed and must not belong to this instance (nor be a shared network), otherwise
   * nothing happens and the call fails. Containers are removed with their anonymous volumes.
   */
  async removeForeign(resource: ForeignResource): Promise<void> {
    return this.guard(async () => {
      const validRef =
        resource.kind === 'image'
          ? isSnapshotImageTag(resource.ref)
          : /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(resource.ref);
      if (!validRef)
        throw new AboxError('invalid_input', `Invalid backend reference "${resource.ref}"`);
      const refuse = (): never => {
        throw new AboxError(
          'conflict',
          `Refusing to remove ${resource.kind} ${resource.name}: not a foreign abox object`,
        );
      };
      // the shared networks are refused by name before the lookup: a missing one would
      // otherwise end in the 404 branch below and count as removed
      if (
        resource.kind === 'network' &&
        (this.isSharedNetwork(resource.ref) || this.isSharedNetwork(resource.name))
      )
        refuse();
      try {
        if (resource.kind === 'container') {
          const c = await this.docker.getContainer(resource.ref).inspect();
          const l = c.Config.Labels ?? {};
          if (l[LABEL.managed] !== '1' || this.ownsInstance(l)) refuse();
          await this.docker.getContainer(c.Id).remove({ force: true, v: true });
        } else if (resource.kind === 'image') {
          // only a snapshot image of another installation, removed by its tag (the layers stay while another tag refers to them)
          const img = await this.docker.getImage(resource.ref).inspect();
          const l = img.Config.Labels ?? {};
          if (l[LABEL.role] !== 'snapshot' || this.ownsInstance(l)) refuse();
          await this.docker.getImage(resource.ref).remove();
        } else if (resource.kind === 'network') {
          const n = this.docker.getNetwork(resource.ref);
          const info = await n.inspect();
          const l = info.Labels ?? {};
          if (l[LABEL.managed] !== '1' || this.ownsInstance(l) || this.isSharedNetwork(info.Name))
            refuse();
          await n.remove();
        } else {
          const v = this.docker.getVolume(resource.ref);
          const info = await v.inspect();
          const l = info.Labels ?? {};
          if (l[LABEL.managed] !== '1' || this.ownsInstance(l)) refuse();
          await v.remove();
        }
      } catch (e) {
        if (statusOf(e) !== 404) throw e; // already gone
      }
    });
  }

  // -------------------------------------------------------------------------
  // Create
  // -------------------------------------------------------------------------

  private assertSupported(spec: SandboxSpec): void {
    const t = spec.template;
    const caps = this.capabilities();
    if (spec.host !== this.host.host) {
      throw new AboxError(
        'invalid_input',
        `Sandbox host "${spec.host}" does not match provider host "${this.host.host}"`,
      );
    }
    if (!caps.networkModes.includes(spec.network.mode)) {
      throw new AboxError(
        'unsupported',
        `Network mode "${spec.network.mode}" is not supported by this backend`,
        {
          hint:
            spec.network.mode === 'allowlist'
              ? 'The egress proxy runtime (@abox/proxy) is not available.'
              : undefined,
        },
      );
    }
    if (spec.network.injections.length > 0 && spec.network.mode !== 'allowlist') {
      throw new AboxError(
        'unsupported',
        'Proxy secret injection requires network mode "allowlist"',
      );
    }
    if (!caps.workspaceDelivery.includes(spec.workspace.kind)) {
      throw new AboxError(
        'unsupported',
        `Workspace delivery "${spec.workspace.kind}" is not supported on this host`,
        {
          hint: this.remote
            ? 'Remote hosts cannot bind-mount host directories; use copy.'
            : undefined,
        },
      );
    }
    if (this.remote && spec.mounts.length > 0) {
      throw new AboxError('unsupported', 'Additional mounts are not supported on remote hosts');
    }
    if (spec.resources.diskBytes !== undefined && !caps.limits.disk) {
      throw new AboxError(
        'unsupported',
        'Disk quota is not supported by the storage driver of this engine',
        {
          hint: 'Remove resources.disk or use an engine with xfs+pquota / btrfs / zfs.',
        },
      );
    }
    const wantedIso = t.isolation;
    const order: IsolationLevel[] = ['none', 'container', 'hardened', 'vm'];
    if (order.indexOf(this.currentIsolation) < order.indexOf(wantedIso)) {
      throw new AboxError(
        'unsupported',
        `Template requires isolation "${wantedIso}", this backend delivers "${this.currentIsolation}"`,
      );
    }
    if (spec.user.uid <= 0)
      throw new AboxError('invalid_input', 'The sandbox user must not be root');
    this.runAs(spec); // throws when host-user mapping is needed but impossible
    if (!isValidShort(parseSandboxId(spec.id).short))
      throw new AboxError('invalid_input', `Invalid sandbox id: ${spec.id}`);
  }

  /**
   * The numeric identity the sandbox process runs as.
   *
   * Normally that is the template user (`spec.user.uid`, group = uid). A writable host bind mount
   * (`bind` workspace with access rw, or an rw extra mount) is the exception: the files belong to
   * the host user that runs abox, and without a user namespace the engine shows the real numeric
   * owner inside the container. A sandbox user with a different uid could not write them (the
   * typical case: CI runner uid 1001, template user uid 1000). So the process runs as the host
   * user's `uid:gid` instead; it is still an unprivileged user and every hardening option is
   * unchanged. The image's home directory is handed to that uid (see `createInner`), HOME is set
   * explicitly because the uid has no passwd entry in the image.
   *
   * Never root: a host uid or gid of 0 is refused (`unsupported`), the sandbox user must not be
   * root. Not applied (identity stays the template user) when nothing writable is bind-mounted,
   * for remote engines, on non-Linux hosts (Docker Desktop translates ownership itself) and on
   * rootless engines (their user namespace maps the host user to container root; unverified).
   */
  private runAs(spec: SandboxSpec): { uid: number; gid: number; hostMapped: boolean } {
    const own = { uid: spec.user.uid, gid: spec.user.uid, hostMapped: false };
    const writableBind =
      (spec.workspace.kind === 'bind' && spec.workspace.access === 'rw') ||
      spec.mounts.some((m) => m.access === 'rw');
    if (
      !writableBind ||
      this.remote ||
      process.platform !== 'linux' ||
      typeof process.getuid !== 'function' ||
      typeof process.getgid !== 'function' ||
      this.facts?.rootless
    )
      return own;
    const uid = process.getuid();
    const gid = process.getgid();
    if (uid === 0 || gid === 0) {
      throw new AboxError(
        'unsupported',
        'Writable host bind mounts are not supported when abox runs as root (uid or gid 0): the sandbox user is never root and could not write the files',
        { hint: 'Run abox as an unprivileged user, or use workspace delivery "copy".' },
      );
    }
    if (uid === own.uid && gid === own.gid) return own;
    return { uid, gid, hostMapped: true };
  }

  private async ensureNetwork(name: string, role: string): Promise<void> {
    try {
      await this.docker.getNetwork(name).inspect();
      return;
    } catch (e) {
      if (statusOf(e) !== 404) throw e;
    }
    try {
      await this.docker.createNetwork({
        Name: name,
        Driver: 'bridge',
        CheckDuplicate: true,
        Labels: { [LABEL.managed]: '1', [LABEL.role]: role },
      });
    } catch (e) {
      if (statusOf(e) !== 409) throw e; // created concurrently
    }
  }

  async create(spec: SandboxSpec): Promise<SandboxInfo> {
    return this.guard(async () => {
      await this.engineFacts();
      this.assertSupported(spec);
      const { host, short } = parseSandboxId(spec.id);
      // An expiresAt in the past is allowed: the sandbox is created, reported as expired and
      // can not be started (its main process would exit at once anyway).
      if (!(await this.imageInspect(spec.image.ref))) {
        throw new AboxError('not_found', `Environment image ${spec.image.ref} is missing`, {
          hint: 'Run prepare() for the template first.',
        });
      }
      const name = containerName(host, short);
      try {
        await this.docker.getContainer(name).inspect();
        throw new AboxError('conflict', `Sandbox ${spec.id} already exists`);
      } catch (e) {
        if (e instanceof AboxError) throw e;
        if (statusOf(e) !== 404) throw e;
      }

      const cleanup: Array<() => Promise<void>> = [];
      try {
        return await this.createInner(spec, short, name, cleanup);
      } catch (e) {
        for (const undo of cleanup.reverse()) await undo().catch(() => undefined);
        const msg = e instanceof Error ? e.message : '';
        if (spec.resources.diskBytes !== undefined && /storage-opt|quota|pquota/i.test(msg)) {
          throw new AboxError('unsupported', `Disk quota rejected by the engine: ${msg}`, {
            cause: e,
          });
        }
        throw e;
      }
    });
  }

  private readonlyRootfs(spec: SandboxSpec): boolean {
    return (
      (spec.labels[LABEL.readonlyRootfs] ?? spec.template.labels[LABEL.readonlyRootfs]) === 'true'
    );
  }

  private buildMounts(spec: SandboxSpec, ro: boolean): Docker.MountSettings[] {
    const mounts: Docker.MountSettings[] = [];
    const targets = new Set<string>();
    const add = (m: Docker.MountSettings): void => {
      const target = checkMountTarget(m.Target);
      if (targets.has(target))
        throw new AboxError('invalid_input', `Duplicate mount target ${target}`);
      targets.add(target);
      mounts.push({ ...m, Target: target });
    };
    const bind = (source: string, target: string, readOnly: boolean): void => {
      checkBindSource(source);
      add({
        Type: 'bind',
        Source: source,
        Target: target,
        ReadOnly: readOnly,
        BindOptions: { Propagation: 'rprivate', CreateMountpoint: false },
      } as Docker.MountSettings);
    };
    const ws = spec.workspace;
    const wsPath = sandboxPath(ws.sandboxPath, 'workspace path');
    if (ws.kind === 'bind') {
      bind(ws.hostPath, wsPath, ws.access === 'ro');
    } else if (ro) {
      add({ Type: 'volume', Source: '', Target: wsPath } as Docker.MountSettings);
    }
    for (const m of spec.mounts)
      bind(m.hostPath, sandboxPath(m.sandboxPath, 'mount path'), m.access !== 'rw');
    if (ro) {
      add({ Type: 'volume', Source: '', Target: CA_DIR } as Docker.MountSettings);
      add({
        Type: 'volume',
        Source: '',
        Target: `/home/${spec.user.name}`,
      } as Docker.MountSettings);
      // The skills are files of the spec; on a read-only root they need a writable place of their own.
      if (spec.files.some((f) => f.sandboxPath.startsWith(`${SKILLS_DIR}/`)))
        add({ Type: 'volume', Source: '', Target: SKILLS_DIR } as Docker.MountSettings);
    }
    return mounts;
  }

  /**
   * Adds the package cache volumes of the spec to `mounts` (created on first use) and returns their
   * mount paths. A cache is mounted read-write at its own path only; it may not overlap the
   * workspace, another mount, the home of a read-only root filesystem, `/tmp`, the abox directory or
   * a file the spec places (a cache must never hold a secret).
   */
  private async cacheMounts(
    spec: SandboxSpec,
    mounts: Docker.MountSettings[],
    ro: boolean,
    uid: number | undefined,
    cleanup: Array<() => Promise<void>>,
  ): Promise<string[]> {
    const paths: string[] = [];
    const overlaps = (a: string, b: string): boolean =>
      a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
    const reserved = [sandboxPath(spec.workspace.sandboxPath, 'workspace path'), CA_DIR, '/tmp'];
    // The home volume of a read-only root filesystem is the one mount a cache may sit inside.
    const home = ro ? `/home/${spec.user.name}` : undefined;
    for (const m of spec.caches ?? []) {
      assertCacheMount(m);
      const target = checkMountTarget(sandboxPath(m.path, 'cache path'));
      if (target === home)
        throw new AboxError('invalid_input', `Cache path ${target} is the home directory itself`);
      const clash =
        mounts.find((x) => overlaps(x.Target, target) && !(x.Target === home && target !== home))
          ?.Target ??
        reserved.find((r) => overlaps(r, target)) ??
        paths.find((p) => overlaps(p, target));
      if (clash)
        throw new AboxError(
          'invalid_input',
          `Cache path ${target} overlaps ${clash}; a cache needs a directory of its own`,
        );
      for (const f of spec.files) {
        if (overlaps(sandboxPath(f.sandboxPath, 'file path'), target))
          throw new AboxError(
            'invalid_input',
            `${f.sandboxPath} lies in the package cache ${target}; files of the spec never go into a cache`,
          );
      }
      const name = cacheVolumeName(this.instanceId, m.key, uid);
      const { created } = await ensureCacheVolume(
        this.docker,
        name,
        cacheVolumeLabels(m, this.extra, uid, Date.now()),
        (l) => this.ownsInstance(l),
      );
      if (created)
        cleanup.push(() =>
          this.docker
            .getVolume(name)
            .remove()
            .catch(() => undefined),
        );
      mounts.push({
        Type: 'volume',
        Source: name,
        Target: target,
        ReadOnly: false,
      } as Docker.MountSettings);
      paths.push(target);
    }
    return paths;
  }

  async listCaches(opts: { size?: boolean } = {}): Promise<CacheVolume[]> {
    return this.guard(() =>
      listCacheVolumes(this.docker, this.engine, (l) => this.ownsInstance(l), opts),
    );
  }

  async removeCache(key: string): Promise<{ removed: boolean }> {
    return this.guard(() => removeCacheVolumes(this.docker, key, (l) => this.ownsInstance(l)));
  }

  /** `.git`-style paths of a bind workspace that are mounted read-only on top of it. */
  private async readonlySubmounts(spec: SandboxSpec): Promise<Docker.MountSettings[]> {
    const ws = spec.workspace;
    if (ws.kind !== 'bind' || ws.access === 'ro') return [];
    const out: Docker.MountSettings[] = [];
    const rootReal = await fs.realpath(ws.hostPath);
    for (const sub of ws.readonlySubpaths ?? []) {
      const segs = sub.split('/').filter((s) => s !== '' && s !== '.');
      if (segs.length === 0 || segs.includes('..') || path.isAbsolute(sub)) {
        throw new AboxError('invalid_input', `Invalid readonly subpath: ${sub}`);
      }
      const src = path.join(ws.hostPath, ...segs);
      let real: string;
      try {
        real = await fs.realpath(src);
      } catch {
        continue; // does not exist: nothing to protect
      }
      if (!real.startsWith(rootReal + path.sep)) {
        throw new AboxError(
          'policy_denied',
          `Readonly subpath ${sub} resolves outside the workspace`,
        );
      }
      checkBindSource(real);
      const target = checkMountTarget(path.posix.join(sandboxPath(ws.sandboxPath), ...segs));
      out.push({
        Type: 'bind',
        Source: real,
        Target: target,
        ReadOnly: true,
        BindOptions: { Propagation: 'rprivate', CreateMountpoint: false },
      } as Docker.MountSettings);
    }
    return out;
  }

  private async createInner(
    spec: SandboxSpec,
    short: string,
    name: string,
    cleanup: Array<() => Promise<void>>,
  ): Promise<SandboxInfo> {
    const t = spec.template;
    const { uid: templateUid } = spec.user;
    const run = this.runAs(spec);
    const { uid, gid } = run;
    const remapsUid = run.hostMapped && uid !== templateUid;
    const home = `/home/${spec.user.name}`;
    const ro = this.readonlyRootfs(spec);
    const clone = spec.fromSnapshot ? await this.cloneSource(spec, ro) : undefined;
    const mounts = this.buildMounts(spec, ro);
    for (const m of await this.readonlySubmounts(spec)) {
      if (mounts.some((x) => x.Target === m.Target))
        throw new AboxError('invalid_input', `Duplicate mount target ${m.Target}`);
      mounts.push(m);
    }
    const caches = await this.cacheMounts(spec, mounts, ro, remapsUid ? uid : undefined, cleanup);

    // Files that need the container filesystem: reject what a start would hide or the engine refuses.
    const wsPath = sandboxPath(spec.workspace.sandboxPath);
    for (const f of spec.files) {
      const p = sandboxPath(f.sandboxPath, 'file path');
      if (p === '/tmp') throw new AboxError('invalid_input', 'Cannot place a file at /tmp itself');
      // Only `extendExpiry` writes the deadline: a spec file there would be a deadline nobody approved.
      if (p === EXPIRY_FILE) {
        throw new AboxError('invalid_input', `${p} is managed by abox and cannot be a spec file`);
      }
      if (
        ro &&
        !(
          p.startsWith(`${CA_DIR}/`) ||
          p.startsWith('/tmp/') ||
          p.startsWith(`${wsPath}/`) ||
          p.startsWith(`/home/${spec.user.name}/`) ||
          p.startsWith(`${SKILLS_DIR}/`)
        )
      ) {
        throw new AboxError(
          'unsupported',
          `With a read-only root filesystem files can only be placed in ${CA_DIR}, /tmp, the workspace, the home directory or ${SKILLS_DIR} (${p})`,
        );
      }
      if (f.readonly && p.startsWith('/tmp/'))
        throw new AboxError(
          'invalid_input',
          `${p}: a read-only file cannot go to /tmp (every user may write there)`,
        );
    }

    const hasTmpFiles = spec.files.some((f) => sandboxPath(f.sandboxPath).startsWith('/tmp/'));

    // Network wiring
    let networkMode: string;
    const netEnv: Record<string, string> = {};
    let proxyId: string | undefined;
    switch (spec.network.mode) {
      case 'none':
        networkMode = 'none';
        break;
      case 'open':
        await this.ensureNetwork(OPEN_NETWORK, 'network');
        networkMode = OPEN_NETWORK;
        break;
      case 'allowlist': {
        const w = await this.createProxy(spec, short, cleanup);
        networkMode = w.network;
        proxyId = w.proxyId;
        const url = `http://${PROXY_ALIAS}:${PROXY_PORT}`;
        Object.assign(netEnv, {
          HTTP_PROXY: url,
          HTTPS_PROXY: url,
          http_proxy: url,
          https_proxy: url,
          NO_PROXY: 'localhost,127.0.0.1',
          no_proxy: 'localhost,127.0.0.1',
        });
        if (spec.network.injections.length > 0) {
          Object.assign(netEnv, {
            SSL_CERT_FILE: CA_BUNDLE_PATH,
            GIT_SSL_CAINFO: CA_BUNDLE_PATH,
            CURL_CA_BUNDLE: CA_BUNDLE_PATH,
            REQUESTS_CA_BUNDLE: CA_BUNDLE_PATH,
            NODE_EXTRA_CA_CERTS: CA_CERT_PATH,
          });
        }
        break;
      }
    }

    const hostConfig = buildHostConfig({
      spec,
      networkMode,
      mounts,
      readonlyRootfs: ro,
      tmpfsBytes: this.opts.tmpfsBytes ?? 256 * MiB,
      diskSupported: this.facts?.diskQuota ?? false,
      ...(this.opts.hardenedRuntime && this.currentIsolation === 'hardened'
        ? { runtime: this.opts.hardenedRuntime }
        : {}),
    });

    const userLabels: Record<string, string> = {};
    for (const [k, v] of Object.entries(spec.labels))
      if (!k.startsWith('abox.') || k === LABEL.readonlyRootfs) userLabels[k] = v;
    const labels: Record<string, string> = {
      ...userLabels,
      ...this.containerExtra,
      [LABEL.managed]: '1',
      [LABEL.role]: 'sandbox',
      [LABEL.id]: spec.id,
      [LABEL.host]: spec.host,
      [LABEL.name]: spec.name,
      [LABEL.owner]: spec.owner,
      [LABEL.template]: t.name,
      [LABEL.templateHash]: t.hash,
      [LABEL.backend]: this.kind,
      [LABEL.isolation]: this.currentIsolation,
      [LABEL.created]: String(spec.createdAt),
      [LABEL.expires]: String(spec.expiresAt),
      [LABEL.expiryFile]: '1',
      [LABEL.networkMode]: spec.network.mode,
      [LABEL.user]: `${spec.user.name}:${templateUid}`,
      [LABEL.workspacePath]: wsPath,
      [LABEL.workspaceKind]: spec.workspace.kind,
      ...(hasTmpFiles ? { [LABEL.tmpFiles]: '1' } : {}),
      ...(spec.secretMaterial !== undefined
        ? { [LABEL.secretMaterial]: spec.secretMaterial ? '1' : '0' }
        : {}),
      'abox.injections': spec.network.injections.length > 0 ? '1' : '0',
    };
    // A snapshot is the image: its labels and environment come along with the filesystem. Whatever
    // this spec does not set itself is blanked (labels) or emptied (environment) so nothing of the
    // sandbox the snapshot was taken of is inherited (the proxy address, its stash of /tmp files, ...).
    const env: Record<string, string> = {
      // No passwd entry for a host-mapped uid: without this HOME would be "/". On a read-only
      // rootfs the home volume's root can not be re-owned, so /tmp (tmpfs, 1777) is used.
      ...(remapsUid ? { HOME: ro ? '/tmp' : home } : {}),
      ...spec.template.env,
      ...spec.env,
      ...netEnv,
    };
    let imageRef = spec.image.ref;
    let inheritedEnv: string[] = [];
    if (clone) {
      for (const k of Object.keys(clone.img.Config.Labels ?? {})) {
        if (k.startsWith('abox.') && !(k in labels)) labels[k] = '';
      }
      const baseEnv = new Set(
        ((await this.imageInspect(spec.image.ref))?.Config.Env ?? []).map(envName),
      );
      inheritedEnv = (clone.img.Config.Env ?? [])
        .map(envName)
        .filter((n) => !baseEnv.has(n) && !(n in env))
        .map((n) => `${n}=`);
      imageRef = await this.pinSnapshotImage(clone.ref, short);
      cleanup.push(() => this.unpinSnapshotImages(short));
    }

    const createOpts: Record<string, unknown> = {
      name,
      Image: imageRef,
      Labels: labels,
      Env: [...inheritedEnv, ...envArray(env)],
      User: `${uid}:${gid}`,
      WorkingDir: wsPath,
      Entrypoint: ttlEntrypoint(spec.expiresAt, EXPIRY_FILE),
      Cmd: [],
      Tty: false,
      OpenStdin: false,
      AttachStdin: false,
      AttachStdout: false,
      AttachStderr: false,
      StopTimeout: this.opts.stopTimeoutSec ?? 5,
      HostConfig: hostConfig,
    };
    const created = await this.docker.createContainer(
      createOpts as unknown as Docker.ContainerCreateOptions,
    );
    cleanup.push(() => created.remove({ force: true, v: true }));
    const c = this.docker.getContainer(created.id);

    // The deadline file of the snapshot's sandbox (extended by `abox extend`) must not outlive it.
    if (clone) await clearExpiryFile(c);

    // The image's home belongs to the template uid; a host-mapped user needs it (and what build
    // steps put there) to be writable. Done on the created container, before files are placed.
    if (remapsUid) await reownDir(c, home, uid, gid, !ro);

    // Package caches: the mount points belong to the sandbox user (see `ownCachePaths`).
    if (caches.length > 0) await ownCachePaths(c, caches, home, uid, gid);

    // Workspace delivery
    if (spec.workspace.kind === 'copy') {
      await mkdirP(c, path.posix.dirname(wsPath), uid, gid);
      await putArchiveStream(
        c,
        packHostPath(spec.workspace.hostPath, path.posix.basename(wsPath), {
          uid,
          gid,
          ...(spec.workspace.exclude ? { exclude: spec.workspace.exclude } : {}),
        }),
        path.posix.dirname(wsPath),
      );
    } else if (spec.workspace.kind === 'none') {
      // The engine may already have created WORKDIR as root: (re)apply ownership explicitly.
      if (ro) {
        // wsPath is an anonymous volume here; its parent is on the read-only rootfs.
        await c.putArchive(
          await tarFromEntries([{ name: './', type: 'directory', uid, gid, mode: 0o755 }]),
          { path: wsPath },
        );
      } else {
        const parent = path.posix.dirname(wsPath);
        await mkdirP(c, parent, uid, gid);
        await c.putArchive(
          await tarFromEntries([
            { name: path.posix.basename(wsPath), type: 'directory', uid, gid, mode: 0o755 },
          ]),
          { path: parent },
        );
      }
    }

    // Files
    for (const f of spec.files) {
      const p = sandboxPath(f.sandboxPath, 'file path');
      if (p.startsWith('/tmp/')) {
        // /tmp is a tmpfs that only exists once the container runs: keep the file next to the
        // image and let `start` copy it over (so it is also there after a restart).
        await putFile(c, `${TMP_STASH}/${p.slice('/tmp/'.length)}`, f.content, {
          mode: f.mode,
          uid,
          gid,
        });
        continue;
      }
      // Read-only files (skills) and the abox directory belong to root, and so do the directories
      // created for them: the sandbox user can read them but neither change nor add files there.
      const root = f.readonly === true || p.startsWith(`${CA_DIR}/`);
      await putFile(c, p, f.content, { mode: f.mode, uid: root ? 0 : uid, gid: root ? 0 : gid });
    }

    // Proxy CA
    if (proxyId && spec.network.injections.length > 0) await this.installCa(proxyId, created.id);

    return await this.toInfo(await c.inspect());
  }

  // -------------------------------------------------------------------------
  // Proxy sidecar
  // -------------------------------------------------------------------------

  private async createProxy(
    spec: SandboxSpec,
    short: string,
    cleanup: Array<() => Promise<void>>,
  ): Promise<{ network: string; proxyId: string }> {
    const assets = this.proxyAssets;
    if (!assets) throw new AboxError('unsupported', 'Egress proxy runtime is not available');
    // The proxy image and the `abox-open` / `abox-egress` networks are infrastructure that every
    // instance on this engine shares: they carry no instance id (and no extra labels), and are never
    // removed by a provider.
    const image = await ensureProxyImage(this.docker, assets, {});
    await this.ensureNetwork(EGRESS_NETWORK, 'network');

    const intName = internalNetName(short);
    const labels = {
      [LABEL.managed]: '1',
      [LABEL.id]: spec.id,
      [LABEL.host]: spec.host,
      [LABEL.owner]: spec.owner,
      ...this.containerExtra,
    };
    const facts = await this.engineFacts();
    if (this.engine === 'docker' && dockerDnsLeakVersion(facts.version)) {
      throw new AboxError(
        'unsupported',
        `Docker ${facts.version} forwards DNS queries from internal networks to outside resolvers (CVE-2024-29018): network mode "allowlist" needs Docker 26.0.0, 25.0.5 or 23.0.11 or later`,
      );
    }
    const net = await this.docker.createNetwork({
      Name: intName,
      Driver: 'bridge',
      Internal: true,
      CheckDuplicate: true,
      Options: { ...INTERNAL_NETWORK_OPTIONS },
      Labels: { ...labels, [LABEL.role]: 'network' },
    });
    cleanup.push(() => net.remove());
    const problem = internalNetworkProblem(this.engine, facts.rootless, await net.inspect());
    if (problem) throw new AboxError('unsupported', `Network mode "allowlist" refused: ${problem}`);

    const proxyOpts: Record<string, unknown> = {
      name: proxyName(short),
      Image: image,
      Labels: { ...labels, [LABEL.role]: 'proxy', [LABEL.expires]: String(spec.expiresAt) },
      User: PROXY_USER,
      HostConfig: {
        NetworkMode: intName,
        Privileged: false,
        CapDrop: ['ALL'],
        SecurityOpt: ['no-new-privileges:true'],
        ReadonlyRootfs: true,
        Tmpfs: {
          [PROXY_RUN_DIR]: `rw,nosuid,nodev,noexec,size=16m,uid=${PROXY_USER_UID},gid=${PROXY_USER_UID},mode=0700`,
        },
        Mounts: [{ Type: 'volume', Source: '', Target: PROXY_CONFIG_DIR }],
        Memory: 128 * MiB,
        MemorySwap: 128 * MiB,
        PidsLimit: 64,
        NanoCpus: 1e9,
        Init: true,
        IpcMode: 'private',
        RestartPolicy: { Name: 'no' },
        // The proxy logs every request: bounded on disk, and below the read limit of an engine
        // response, so `docker logs` of a busy proxy stays readable.
        ...(this.engine === 'docker'
          ? { LogConfig: { Type: 'json-file', Config: { 'max-size': '8m', 'max-file': '3' } } }
          : {}),
      },
      NetworkingConfig: { EndpointsConfig: { [intName]: { Aliases: [PROXY_ALIAS] } } },
    };
    const created = await this.docker.createContainer(
      proxyOpts as unknown as Docker.ContainerCreateOptions,
    );
    cleanup.push(() => created.remove({ force: true, v: true }));
    await this.docker.getNetwork(EGRESS_NETWORK).connect({ Container: created.id });

    // Config contains secret header values: placed as a file before start, never env/labels.
    await this.writeProxyConfig(
      created.id,
      Buffer.from(
        proxyConfigJson(spec.network, {
          clients: await this.proxyClients(intName),
          hostNetworks: this.proxyHostNetworks(),
        }),
      ),
    );
    await this.startProxy(created.id);
    return { network: intName, proxyId: created.id };
  }

  /**
   * Addresses and on-link prefixes of the machine the proxy's traffic leaves through,
   * blocked by the proxy like private ranges. Only known for a local engine: a remote
   * engine's interfaces are not visible from here.
   */
  private proxyHostNetworks(): string[] {
    if (this.remote) return [];
    return this.proxyAssets?.hostNetworks?.() ?? [];
  }

  /** The subnets of a sandbox's internal network: the only clients its proxy serves. */
  private async proxyClients(network: string): Promise<string[]> {
    const info = (await this.docker.getNetwork(network).inspect()) as {
      IPAM?: { Config?: Array<{ Subnet?: string }> | null };
    };
    return (info.IPAM?.Config ?? []).map((c) => c.Subnet ?? '').filter((x) => x !== '');
  }

  /** Does the proxy's current config contain header injections (i.e. does it generate a CA)? */
  private async proxyInjects(proxyId: string): Promise<boolean> {
    const cfg = JSON.parse(
      (await getFile(this.docker.getContainer(proxyId), PROXY_CONFIG_PATH, MiB)).data.toString(
        'utf8',
      ),
    ) as { injections?: unknown[] };
    return (cfg.injections?.length ?? 0) > 0;
  }

  /** Put `config.json` into the proxy's config volume (owned by the proxy user, mode 0600). */
  private async writeProxyConfig(proxyId: string, json: Buffer): Promise<void> {
    await this.docker.getContainer(proxyId).putArchive(
      await tarFromEntries([
        {
          name: 'config.json',
          data: json,
          mode: 0o600,
          uid: PROXY_USER_UID,
          gid: PROXY_USER_UID,
        },
      ]),
      { path: PROXY_CONFIG_DIR },
    );
  }

  private async stopContainer(containerId: string, t: number): Promise<void> {
    try {
      await this.docker.getContainer(containerId).stop({ t });
    } catch (e) {
      if (statusOf(e) !== 304) throw e;
    }
  }

  /**
   * Replace the egress rules (allowlist, private exceptions, header injections) of an allowlist
   * sandbox. The proxy reads its config at startup, so the new `config.json` is written into the
   * sidecar and the sidecar is restarted; the sandbox container and its networks stay as they are
   * (open connections through the proxy are cut). When the proxy comes up with a new CA
   * (injections), the CA and the CA bundle of a running sandbox are replaced; a stopped sandbox gets
   * them on its next `start`. If the new config does not start, the old one is restored.
   * Other modes have no rules: `none`/`open` sandboxes answer `unsupported`.
   */
  async updateNetwork(id: SandboxId, network: NetworkSpec): Promise<void> {
    return this.guard(async () => {
      const c = await this.load(id);
      const labels = c.Config.Labels ?? {};
      const current = labels[LABEL.networkMode] ?? 'none';
      if (current !== 'allowlist') {
        throw new AboxError(
          'unsupported',
          `Sandbox ${id} has network mode "${current}": only the rules of an allowlist sandbox can be changed`,
          { hint: 'Create a new sandbox with the network mode you need.' },
        );
      }
      if (network.mode !== 'allowlist') {
        throw new AboxError(
          'invalid_input',
          `The network mode of a sandbox cannot change (allowlist -> ${network.mode})`,
        );
      }
      const hadInjections = labels['abox.injections'] === '1';
      if (network.injections.length > 0 && !hadInjections) {
        throw new AboxError(
          'unsupported',
          'Header injections cannot be added to a sandbox that was created without them',
          {
            hint: 'The CA environment of the sandbox is fixed at creation. Create a new sandbox with the injection.',
          },
        );
      }
      const { short } = this.parseId(id);
      const pid = await this.proxyContainerId(short);
      if (!pid) {
        throw new AboxError('backend_error', `Egress proxy of ${id} is missing`, {
          hint: 'Remove and recreate the sandbox.',
        });
      }
      const pc = this.docker.getContainer(pid);
      const read = await getFile(pc, PROXY_CONFIG_PATH, PROXY_CONFIG_READ_MAX);
      const old = read.data;
      // A proxy of an older abox may lack `clients` or `hostNetworks` in its config, and its runtime
      // rejects keys it does not know: each is only written for a proxy that already has it. A
      // config that cannot be read says nothing about its age: change nothing rather than write
      // one without those checks.
      const keys = read.truncated ? undefined : proxyConfigKeys(old);
      if (!keys) {
        throw new AboxError(
          'backend_error',
          `The configuration of the egress proxy of ${id} cannot be read; the network rules were not changed`,
          { hint: 'Remove and recreate the sandbox with the new rules.' },
        );
      }
      const legacyClients = !keys.has('clients');
      const legacyHosts = !keys.has('hostNetworks');
      const next = Buffer.from(
        proxyConfigJson(network, {
          clients: legacyClients ? null : await this.proxyClients(internalNetName(short)),
          hostNetworks: legacyHosts ? null : this.proxyHostNetworks(),
        }),
      );
      await this.writeProxyConfig(pid, next);
      if (!(await pc.inspect()).State.Running) return; // `start` brings it up with the new config
      try {
        await this.stopContainer(pid, 2);
        await this.startProxy(pid);
      } catch (e) {
        // The new config did not start (invalid rules): put the old one back and bring the proxy up again.
        await this.stopContainer(pid, 1).catch(() => undefined);
        await this.writeProxyConfig(pid, old).catch(() => undefined);
        await this.startProxy(pid).catch(() => undefined);
        if (e instanceof AboxError && e.code === 'backend_error') {
          throw new AboxError(
            'invalid_input',
            'The egress proxy rejected the new network rules; the previous rules are active again',
            { ...(e.details ? { details: e.details } : {}), cause: e },
          );
        }
        throw e;
      }
      // A restarted proxy generated a new CA.
      if (network.injections.length > 0 && c.State.Running) await this.installCa(pid, c.Id);
    });
  }

  /** Start the proxy container (if needed) and wait for its ready line. */
  private async startProxy(proxyId: string, timeoutMs = 30_000): Promise<boolean> {
    const pc = this.docker.getContainer(proxyId);
    const info = await pc.inspect();
    if (info.State.Running) return false;
    // Logs survive restarts: only a ready line of this start counts. Only the log since this start
    // is read, so a long log (the proxy logs every request) is never read whole.
    await pc.start();
    const startedMs = Date.parse((await pc.inspect()).State.StartedAt ?? '');
    const known = Number.isFinite(startedMs);
    const readyNow = (log: string): boolean =>
      log.split('\n').some((l) => {
        const o = parseProxyLine(l);
        return o?.event === 'ready' && (!known || (typeof o.ts === 'number' && o.ts >= startedMs));
      });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const logs = await this.readLogs(
        proxyId,
        known ? { since: Math.floor(startedMs / 1000) } : { tail: 200 },
      );
      if (readyNow(logs)) return true;
      const st = (await pc.inspect()).State;
      if (!st.Running) {
        throw new AboxError(
          'backend_error',
          `Egress proxy exited during startup (code ${st.ExitCode})`,
          {
            details: { log: logs.slice(-2000) },
          },
        );
      }
      if (Date.now() > deadline) {
        throw new AboxError('timeout', 'Egress proxy did not become ready in time', {
          details: { log: logs.slice(-2000) },
        });
      }
      await sleep(150);
    }
  }

  private async readLogs(
    containerId: string,
    o: { tail?: number; since?: number } = {},
  ): Promise<string> {
    const buf = (await this.docker.getContainer(containerId).logs({
      stdout: true,
      stderr: true,
      follow: false,
      ...(o.tail !== undefined ? { tail: o.tail } : {}),
      ...(o.since !== undefined ? { since: o.since } : {}),
    })) as unknown as Buffer;
    const out: Buffer[] = [];
    const demux = new Demux((_k, d) => out.push(d));
    await new Promise<void>((res, rej) => {
      demux.once('finish', res);
      demux.once('error', rej);
      demux.end(buf);
    });
    return Buffer.concat(out).toString('utf8');
  }

  /** Copy the proxy CA into the sandbox and rebuild the CA bundle (system bundle + abox CA). */
  private async installCa(proxyId: string, sandboxId: string): Promise<void> {
    // docker cp cannot read tmpfs mounts: fetch the CA with exec (it exists once `ready` was logged).
    const caRes = await simpleExec(this.docker, proxyId, ['cat', PROXY_CA_PATH]);
    if (caRes.exitCode !== 0 || !caRes.stdout.toString('utf8').includes('BEGIN CERTIFICATE')) {
      throw new AboxError(
        'backend_error',
        `Proxy did not provide a CA certificate: ${caRes.stderr.toString('utf8').trim()}`,
      );
    }
    const ca = { data: caRes.stdout };
    const sb = this.docker.getContainer(sandboxId);
    const candidates = [
      '/etc/ssl/certs/ca-certificates.crt',
      '/etc/pki/tls/certs/ca-bundle.crt',
      '/etc/ca-certificates/extracted/tls-ca-bundle.pem',
      '/etc/ssl/cert.pem',
    ];
    let system: Buffer = Buffer.alloc(0);
    for (const cand of candidates) {
      try {
        system = (await getFile(sb, cand, 8 * MiB)).data;
        if (system.length > 0) break;
      } catch (e) {
        if (!(e instanceof AboxError) || (e.code !== 'not_found' && e.code !== 'invalid_input'))
          throw e;
      }
    }
    const nl = Buffer.from('\n');
    await putFile(sb, CA_CERT_PATH, ca.data, { mode: 0o644, uid: 0, gid: 0 });
    await putFile(
      sb,
      CA_BUNDLE_PATH,
      Buffer.concat([system, system.length ? nl : Buffer.alloc(0), ca.data, nl]),
      {
        mode: 0o644,
        uid: 0,
        gid: 0,
      },
    );
  }

  // -------------------------------------------------------------------------
  // Lifecycle
  // -------------------------------------------------------------------------

  private async proxyContainerId(short: string): Promise<string | undefined> {
    try {
      const p = await this.docker.getContainer(proxyName(short)).inspect();
      const l = p.Config.Labels ?? {};
      return l[LABEL.managed] === '1' && this.ownsInstance(l) ? p.Id : undefined;
    } catch (e) {
      if (statusOf(e) === 404) return undefined;
      throw e;
    }
  }

  async start(id: SandboxId): Promise<void> {
    return this.guard(() => this.serial(id, () => this.startNow(id)));
  }

  private async startNow(id: SandboxId): Promise<void> {
    const c = await this.load(id);
    const labels = c.Config.Labels ?? {};
    // The deadline may have been moved after creation (`extendExpiry`): labels cannot say.
    const expires = await effectiveExpiresAt(this.docker.getContainer(c.Id), labels);
    if (expires > 0 && expires <= Date.now()) {
      // (no sidecar and secrets for a sandbox that will never run again)
      if (labels[LABEL.networkMode] === 'allowlist')
        await this.removeProxyInfrastructure(id, this.parseId(id).short).catch(() => undefined);
      throw new AboxError('conflict', `Sandbox ${id} has expired and cannot be started`, {
        hint: 'Remove it (`abox gc` / `abox rm`) and create a new one.',
      });
    }
    const { short } = this.parseId(id);
    if (labels[LABEL.networkMode] === 'allowlist' && !c.State.Running) {
      // A sandbox created before the internal network lost its host address keeps the old network.
      const problem = await this.internalNetworkProblemOf(short);
      if (problem) {
        throw new AboxError(
          'unsupported',
          `Sandbox ${id} was created by an older version of abox and its internal network still has an address on the host (${problem})`,
          {
            hint: 'Export what you need (`abox export`), remove the sandbox and create a new one: a new sandbox gets a network without host address.',
          },
        );
      }
    }
    if (labels[LABEL.networkMode] === 'allowlist') {
      const pid = await this.proxyContainerId(short);
      if (!pid)
        throw new AboxError('backend_error', `Egress proxy of ${id} is missing`, {
          hint: 'Remove and recreate the sandbox.',
        });
      const restarted = await this.startProxy(pid);
      // A restarted proxy generates a new CA.
      // (`updateNetwork` may have removed the injections: then there is no CA to install.)
      if (restarted && labels['abox.injections'] === '1' && (await this.proxyInjects(pid)))
        await this.installCa(pid, c.Id);
    }
    if (c.State.Running) return;
    try {
      await this.docker.getContainer(c.Id).start();
    } catch (e) {
      if (statusOf(e) !== 304) throw e;
    }
    if (labels[LABEL.tmpFiles] === '1') await this.restoreTmpFiles(c.Id);
  }

  /** Why the internal network of an allowlist sandbox is not acceptable, if it is not. */
  private async internalNetworkProblemOf(short: string): Promise<string | undefined> {
    let info: unknown;
    try {
      info = await this.docker.getNetwork(internalNetName(short)).inspect();
    } catch (e) {
      if (statusOf(e) === 404) return undefined; // the proxy check below reports a broken sandbox
      throw e;
    }
    const facts = await this.engineFacts();
    return internalNetworkProblem(this.engine, facts.rootless, info as NetworkInspectLike);
  }

  /**
   * Move the deadline of the container: the entrypoint re-reads `EXPIRY_FILE` when its sleep ends,
   * and `start` / `inspect` / `list` take the later of that and `abox.expires`. The file is
   * written as root (the sandbox user can not touch it) and works on running and stopped
   * containers. The egress proxy sidecar has no deadline of its own: it is started and stopped
   * together with the sandbox, so there is nothing to move there.
   */
  async extendExpiry(id: SandboxId, expiresAt: number): Promise<void> {
    return this.guard(async () => {
      if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) {
        throw new AboxError('invalid_input', `Invalid expiry ${expiresAt}`);
      }
      const c = await this.load(id);
      const labels = c.Config.Labels ?? {};
      if (!hasMovableExpiry(labels)) {
        throw new AboxError(
          'unsupported',
          `Sandbox ${id} was created by an older version of abox: its lifetime is fixed in the container and cannot be extended`,
          { hint: 'Create a new sandbox with a longer ttl (overrides.ttl).' },
        );
      }
      const container = this.docker.getContainer(c.Id);
      const current = await effectiveExpiresAt(container, labels);
      if (current <= Date.now()) {
        throw new AboxError('conflict', `Sandbox ${id} has expired and cannot be extended`);
      }
      if (toEpochSeconds(expiresAt) < toEpochSeconds(current)) {
        throw new AboxError(
          'invalid_input',
          `The new expiry must not be earlier than the current one (${new Date(current).toISOString()})`,
        );
      }
      if (toEpochSeconds(expiresAt) === toEpochSeconds(current)) return;
      await writeExpiryFile(container, expiresAt);
      // The forwarders end themselves at the sandbox's deadline: move theirs as well.
      for (const f of await this.forwarderContainers(id)) {
        if (f.State !== 'running') continue;
        await putFile(
          this.docker.getContainer(f.Id),
          FORWARD_EXPIRES_PATH,
          Buffer.from(`${toEpochSeconds(expiresAt)}\n`),
          {
            mode: 0o644,
            uid: 0,
            gid: 0,
          },
        ).catch(() => undefined);
      }
    });
  }

  /**
   * Change the cpu and/or memory limit of the container with the engine's live update, running or
   * stopped. The limits stay across restarts, and `inspect` reports them. Memory and swap move
   * together (the sandbox has no swap, `MemorySwap` equals `Memory`), because the engine refuses a
   * memory limit above the swap limit that is still set. The engine rejects a new memory limit
   * below what the container uses right now; that error is passed on and the old limits stay.
   * Only the sandbox container is touched: the egress proxy sidecar keeps its own limits.
   */
  async updateResources(
    id: SandboxId,
    limits: { cpus?: number; memoryBytes?: number },
  ): Promise<void> {
    return this.guard(async () => {
      const { cpus, memoryBytes } = limits;
      if (cpus === undefined && memoryBytes === undefined)
        throw new AboxError('invalid_input', 'Nothing to change: name cpus and/or memory');
      if (cpus !== undefined && !(Number.isFinite(cpus) && cpus > 0))
        throw new AboxError('invalid_input', `Invalid cpus ${String(cpus)}`);
      if (memoryBytes !== undefined && !(Number.isSafeInteger(memoryBytes) && memoryBytes > 0))
        throw new AboxError('invalid_input', `Invalid memory ${String(memoryBytes)}`);
      const c = await this.load(id);
      const update: Record<string, number> = {};
      if (cpus !== undefined) update['NanoCpus'] = Math.round(cpus * 1e9);
      if (memoryBytes !== undefined) {
        update['Memory'] = memoryBytes;
        update['MemorySwap'] = memoryBytes;
      }
      try {
        await this.docker.getContainer(c.Id).update(update);
      } catch (e) {
        // An engine without the update endpoint (older Podman) answers 404 / 405 / 501 for a container that exists.
        if ([404, 405, 501].includes(statusOf(e) ?? 0)) {
          throw new AboxError(
            'unsupported',
            'The container engine cannot change the limits of an existing sandbox',
            { hint: 'Create a new sandbox with overrides.cpus / overrides.memory.', cause: e },
          );
        }
        throw e;
      }
    });
  }

  /** Copy the spec files destined for the /tmp tmpfs into it (it is empty after every start). */
  private async restoreTmpFiles(containerId: string): Promise<void> {
    // Entry by entry: `cp -pR dir/. /tmp/` also tries to set the times of /tmp itself, which GNU cp
    // (Debian-based images) reports as an error because /tmp is not owned by the sandbox user.
    const res = await simpleExec(this.docker, containerId, [
      '/bin/sh',
      '-c',
      'cd -- "$1" && find . -mindepth 1 -maxdepth 1 -exec cp -pR {} /tmp/ \\;',
      'abox-restore-tmp',
      TMP_STASH,
    ]);
    if (res.exitCode !== 0) {
      await this.docker
        .getContainer(containerId)
        .stop({ t: 1 })
        .catch(() => undefined);
      throw new AboxError('backend_error', 'Could not place the spec files under /tmp', {
        details: { stderr: res.stderr.toString('utf8').slice(0, 500) },
      });
    }
  }

  async stop(id: SandboxId): Promise<void> {
    return this.guard(async () => {
      const c = await this.load(id);
      const { short } = this.parseId(id);
      // Port forwards end with the running sandbox (they point at its address, which changes).
      await this.removeForwarders(id);
      try {
        await this.docker.getContainer(c.Id).stop({ t: this.opts.stopTimeoutSec ?? 5 });
      } catch (e) {
        if (statusOf(e) !== 304) throw e;
      }
      if (c.Config.Labels?.[LABEL.networkMode] === 'allowlist') {
        // An expired sandbox is only kept (stopped) so that its workspace can be exported. Its egress
        // proxy and internal network have no use any more, and the proxy holds the injected secrets:
        // they go now, not with `gc`.
        if (await this.hasExpired(c)) {
          await this.removeProxyInfrastructure(id, short);
          return;
        }
        const pid = await this.proxyContainerId(short);
        if (pid) {
          try {
            await this.docker.getContainer(pid).stop({ t: 2 });
          } catch (e) {
            if (statusOf(e) !== 304) throw e;
          }
        }
      }
    });
  }

  /**
   * Is the sandbox past its deadline? A moved deadline is stored in whole seconds (rounded up), so
   * the registry's millisecond deadline can be up to a second earlier than the stored one: that
   * second counts as expired, otherwise a sweep right at the deadline would miss the cleanup.
   */
  private async hasExpired(c: Docker.ContainerInspectInfo): Promise<boolean> {
    const labels = c.Config.Labels ?? {};
    const expires = await effectiveExpiresAt(this.docker.getContainer(c.Id), labels);
    return expires > 0 && expires - EXPIRY_STORAGE_RESOLUTION_MS <= Date.now();
  }

  /**
   * Remove the egress proxy sidecar (with its config volume, which holds the injected header values)
   * and the internal network of a sandbox, only if they are this instance's. Missing or busy
   * objects are not an error: this is also the cleanup step of `remove`.
   */
  private async removeProxyInfrastructure(id: SandboxId, short: string): Promise<void> {
    const ignore = (e: unknown): void => {
      const s = statusOf(e);
      if (s !== 404 && s !== 409) throw e;
    };
    try {
      const p = await this.docker.getContainer(proxyName(short)).inspect();
      const l = p.Config.Labels ?? {};
      if (l[LABEL.managed] === '1' && l[LABEL.id] === id && this.ownsInstance(l)) {
        await this.docker.getContainer(p.Id).remove({ force: true, v: true });
      }
    } catch (e) {
      ignore(e);
    }
    try {
      const n = this.docker.getNetwork(internalNetName(short));
      const info = await n.inspect();
      const l = info.Labels ?? {};
      if (l[LABEL.managed] === '1' && l[LABEL.id] === id && this.ownsInstance(l)) await n.remove();
    } catch (e) {
      ignore(e);
    }
  }

  async remove(id: SandboxId): Promise<void> {
    return this.guard(async () => {
      const { host, short } = parseSandboxId(id);
      if (host !== this.host.host || !isValidShort(short)) return;
      const ignore = (e: unknown): void => {
        const s = statusOf(e);
        if (s !== 404 && s !== 409) throw e;
      };
      // Sandbox container (only if it really is one of ours: same instance, same backend kind).
      // A sandbox of another instance is refused, nothing of it is touched.
      try {
        const c = await this.docker.getContainer(containerName(host, short)).inspect();
        const l = c.Config.Labels ?? {};
        if (l[LABEL.managed] === '1' && l[LABEL.id] === id) {
          if (!this.ownsSandbox(l)) throw new AboxError('not_found', `Unknown sandbox ${id}`);
          await this.docker.getContainer(c.Id).remove({ force: true, v: true });
        }
      } catch (e) {
        if (e instanceof AboxError) throw e;
        ignore(e);
      }
      // Port forwarders (they are attached to the internal network), then proxy sidecar and network.
      await this.removeForwarders(id);
      await this.removeProxyInfrastructure(id, short);
      // Snapshot images.
      try {
        const imgs = await this.docker.listImages({
          filters: { reference: [`${snapshotRepo(short)}:*`] },
        });
        let snapshots = 0;
        for (const i of imgs) {
          const l = i.Labels ?? {};
          if (l[LABEL.snapshotOf] !== id || !this.ownsInstance(l)) continue;
          snapshots++;
          for (const t of i.RepoTags ?? []) await this.docker.getImage(t).remove().catch(ignore);
        }
        // Only a snapshot can have cost another one its tag; the search is slow on a big store.
        if (snapshots > 0) await this.removeUntaggedSnapshots(id);
      } catch (e) {
        ignore(e);
      }
      await this.unpinSnapshotImages(short).catch(ignore);
    });
  }

  // -------------------------------------------------------------------------
  // Port forwards
  // -------------------------------------------------------------------------

  /**
   * How a port of the sandbox reaches the host: a sidecar container (`runtime/forward.mjs`) on the
   * sandbox's network that listens on `FORWARD_PORT` and pipes to `<sandbox ip>:<port>`, with that
   * port published by the engine on `127.0.0.1` only. Why not publish the sandbox's own port: the
   * ports of a container are fixed when it is created, and one that sits on an `internal` network
   * (allowlist mode) cannot publish at all. Why not connect from this process to the container's
   * address: the address of an internal network is not routable from the host, and it would tie the
   * forward to the (short-lived) process.
   *
   * The sandbox gains nothing: it stays on its network with no route out. The sidecar is attached
   * to that network (allowlist: the sandbox's internal network plus the shared `abox-egress`
   * network for the published side; open: the shared `abox-open` network) and only ever connects
   * to the one address it was started with. A sandbox with network mode `none` has no interface a
   * container could reach; that is refused instead of weakening it.
   */
  private async forwarderContainers(id: SandboxId): Promise<Docker.ContainerInfo[]> {
    const items = await this.docker.listContainers({
      all: true,
      filters: { label: [`${LABEL.managed}=1`, `${LABEL.role}=forward`, `${LABEL.id}=${id}`] },
    });
    return items.filter((i) => this.ownsInstance(i.Labels));
  }

  private async removeForwarders(id: SandboxId): Promise<void> {
    const items = await this.forwarderContainers(id);
    await Promise.all(
      items.map((i) =>
        this.docker
          .getContainer(i.Id)
          .remove({ force: true, v: true })
          .catch((e: unknown) => {
            if (statusOf(e) !== 404 && statusOf(e) !== 409) throw e;
          }),
      ),
    );
  }

  private forwardFromContainer(
    labels: Record<string, string>,
    hostPort: number,
    log: string,
  ): SandboxPortForward {
    const st = parseForwardLog(log);
    const sandboxPort = Number(labels[LABEL.fwdPort]);
    return {
      sandboxPort,
      hostAddress: '127.0.0.1',
      hostPort,
      url: `http://127.0.0.1:${hostPort}/`,
      createdAt: Number(labels[LABEL.fwdCreated]) || 0,
      target: st.target,
      connections: st.connections,
      rejected: st.rejected,
      failed: st.failed,
    };
  }

  async addPortForward(id: SandboxId, req: PortForwardRequest): Promise<SandboxPortForward> {
    return this.guard(async () => {
      if (this.remote) {
        throw new AboxError('unsupported', 'Port forwards are not available on remote hosts', {
          hint: 'The forward would be published on the remote machine, not on this one.',
        });
      }
      const { sandboxPort, hostPort } = req;
      if (!Number.isInteger(sandboxPort) || sandboxPort < 1 || sandboxPort > 65535)
        throw new AboxError('invalid_input', `Invalid sandbox port ${String(sandboxPort)}`);
      if (
        hostPort !== undefined &&
        (!Number.isInteger(hostPort) || hostPort < 1024 || hostPort > 65535)
      )
        throw new AboxError(
          'invalid_input',
          `Invalid host port ${String(hostPort)} (use 1024..65535; privileged ports are never bound)`,
        );
      const c = await this.running(id);
      const labels = c.Config.Labels ?? {};
      const mode = labels[LABEL.networkMode] ?? 'none';
      if (mode !== 'allowlist' && mode !== 'open') {
        throw new AboxError(
          'unsupported',
          `Sandbox ${id} has network mode "${mode}": it has no network interface that a forward could reach`,
          {
            hint: 'Create the sandbox with network mode allowlist (with at least one destination) or open to preview servers.',
          },
        );
      }
      const { short } = this.parseId(id);
      const sandboxNet = mode === 'allowlist' ? internalNetName(short) : OPEN_NETWORK;
      const address = c.NetworkSettings?.Networks?.[sandboxNet]?.IPAddress;
      if (!address) {
        throw new AboxError(
          'backend_error',
          `Sandbox ${id} has no address on network ${sandboxNet}`,
          {
            hint: 'Restart the sandbox.',
          },
        );
      }

      const name = forwardName(short, sandboxPort);
      try {
        const old = await this.docker.getContainer(name).inspect();
        const ol = old.Config.Labels ?? {};
        if (ol[LABEL.managed] === '1' && ol[LABEL.id] === id && this.ownsInstance(ol)) {
          if (old.State.Running)
            throw new AboxError('conflict', `Port ${sandboxPort} of ${id} is already forwarded`);
          await this.docker.getContainer(old.Id).remove({ force: true, v: true });
        } else {
          throw new AboxError(
            'conflict',
            `A container named ${name} exists that is not a port forward of ${id}`,
          );
        }
      } catch (e) {
        if (e instanceof AboxError) throw e;
        if (statusOf(e) !== 404) throw e;
      }

      const image = await ensureForwardImage(this.docker);
      const publishedOn = mode === 'allowlist' ? EGRESS_NETWORK : OPEN_NETWORK;
      await this.ensureNetwork(publishedOn, 'network');
      const created = Date.now();
      const forwarder = await this.docker.createContainer({
        name,
        Image: image,
        Labels: {
          ...this.containerExtra,
          [LABEL.managed]: '1',
          [LABEL.role]: 'forward',
          [LABEL.id]: id,
          [LABEL.host]: this.host.host,
          [LABEL.owner]: labels[LABEL.owner] ?? '',
          [LABEL.backend]: this.kind,
          [LABEL.fwdPort]: String(sandboxPort),
          [LABEL.fwdCreated]: String(created),
          [LABEL.expires]: String(req.expiresAt),
        },
        User: `${FORWARD_UID}:${FORWARD_UID}`,
        Env: envArray({
          FWD_TARGET_HOST: address,
          FWD_TARGET_PORT: String(sandboxPort),
          FWD_LISTEN_PORT: String(FORWARD_PORT),
          FWD_EXPIRES: String(toEpochSeconds(req.expiresAt)),
        }),
        ExposedPorts: { [`${FORWARD_PORT}/tcp`]: {} },
        HostConfig: {
          NetworkMode: publishedOn,
          // The one published port, on the loopback of this machine only.
          PortBindings: {
            [`${FORWARD_PORT}/tcp`]: [
              { HostIp: '127.0.0.1', HostPort: hostPort !== undefined ? String(hostPort) : '' },
            ],
          },
          PublishAllPorts: false,
          Privileged: false,
          CapDrop: ['ALL'],
          SecurityOpt: ['no-new-privileges:true'],
          ReadonlyRootfs: true,
          Mounts: [{ Type: 'volume', Source: '', Target: FORWARD_CONFIG_DIR }],
          Memory: 64 * MiB,
          MemorySwap: 64 * MiB,
          PidsLimit: 32,
          NanoCpus: 0.25e9,
          Init: true,
          IpcMode: 'private',
          RestartPolicy: { Name: 'no' },
          ...(this.engine === 'docker'
            ? { LogConfig: { Type: 'json-file', Config: { 'max-size': '64k', 'max-file': '1' } } }
            : {}),
        },
      } as unknown as Docker.ContainerCreateOptions);
      const fc = this.docker.getContainer(forwarder.id);
      const undo = async (): Promise<void> => {
        await fc.remove({ force: true, v: true }).catch(() => undefined);
      };
      try {
        // Allowlist: also onto the sandbox's internal network (that is where the sandbox is).
        if (mode === 'allowlist')
          await this.docker.getNetwork(sandboxNet).connect({ Container: forwarder.id });
        try {
          await fc.start();
        } catch (e) {
          if (/already allocated|address already in use|Bind for/i.test(errText(e))) {
            throw new AboxError(
              'conflict',
              `Host port ${hostPort ?? '(auto)'} on 127.0.0.1 is already in use`,
              { hint: 'Pick another --host-port, or leave it out to get a free one.', cause: e },
            );
          }
          throw e;
        }
        // wait for the forwarder to listen and probe its target
        const deadline = Date.now() + 20_000;
        let log = '';
        for (;;) {
          log = await this.readLogs(forwarder.id);
          if (parseForwardLog(log).ready) break;
          const st = await fc.inspect();
          if (!st.State.Running)
            throw new AboxError(
              'backend_error',
              'The port forwarder stopped right after it started',
              {
                details: { log: log.slice(-500) },
              },
            );
          if (Date.now() > deadline)
            throw new AboxError('timeout', 'The port forwarder did not become ready in time');
          await sleep(100);
        }
        const inspected = await fc.inspect();
        const bound = (inspected.NetworkSettings?.Ports?.[`${FORWARD_PORT}/tcp`] ?? []).filter(
          (b) => b.HostPort,
        );
        const publishedOk =
          bound.length === 1 && bound[0]?.HostIp === '127.0.0.1' && Number(bound[0]?.HostPort) > 0;
        if (!publishedOk) {
          // Defence in depth: never leave a forward that is bound anywhere but the loopback.
          throw new AboxError(
            'backend_error',
            `The engine did not publish the forward on 127.0.0.1 only (${JSON.stringify(bound)})`,
          );
        }
        return this.forwardFromContainer(
          inspected.Config.Labels ?? {},
          Number(bound[0]?.HostPort),
          log,
        );
      } catch (e) {
        await undo();
        throw e;
      }
    });
  }

  async listPortForwards(id: SandboxId): Promise<SandboxPortForward[]> {
    return this.guard(async () => {
      await this.load(id);
      const items = (await this.forwarderContainers(id)).filter((i) => i.State === 'running');
      const out: SandboxPortForward[] = [];
      for (const i of items) {
        const bound = (i.Ports ?? []).find((p) => p.PrivatePort === FORWARD_PORT && p.PublicPort);
        if (!bound?.PublicPort) continue;
        const log = await this.readLogs(i.Id, { tail: 40 }).catch(() => '');
        out.push(this.forwardFromContainer(i.Labels ?? {}, bound.PublicPort, log));
      }
      return out.sort((a, b) => a.sandboxPort - b.sandboxPort);
    });
  }

  async removePortForward(
    id: SandboxId,
    sandboxPort: number,
  ): Promise<SandboxPortForward | undefined> {
    return this.guard(async () => {
      await this.load(id);
      const item = (await this.forwarderContainers(id)).find(
        (i) => i.Labels?.[LABEL.fwdPort] === String(sandboxPort),
      );
      if (!item) return undefined;
      const bound = (item.Ports ?? []).find((p) => p.PrivatePort === FORWARD_PORT && p.PublicPort);
      // SIGTERM first: the forwarder prints its final counts before it ends
      await this.stopContainer(item.Id, 2).catch(() => undefined);
      const log = await this.readLogs(item.Id, { tail: 40 }).catch(() => '');
      await this.docker
        .getContainer(item.Id)
        .remove({ force: true, v: true })
        .catch((e: unknown) => {
          if (statusOf(e) !== 404) throw e;
        });
      return this.forwardFromContainer(item.Labels ?? {}, bound?.PublicPort ?? 0, log);
    });
  }

  // -------------------------------------------------------------------------
  // Exec
  // -------------------------------------------------------------------------

  private async running(id: SandboxId): Promise<Docker.ContainerInspectInfo> {
    const c = await this.load(id);
    if (!c.State.Running) {
      throw new AboxError('conflict', `Sandbox ${id} is not running`, { hint: 'Start it first.' });
    }
    return c;
  }

  async exec(id: SandboxId, req: ExecRequest): Promise<ExecResult> {
    return this.guard(async () => {
      const c = await this.running(id);
      const cap = req.maxOutputBytes ?? DEFAULT_MAX_OUTPUT;
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let outLen = 0;
      let errLen = 0;
      let truncated = false;
      const take = (chunks: Buffer[], len: number, d: Buffer): number => {
        if (len >= cap) {
          truncated = true;
          return len;
        }
        const piece = d.length + len > cap ? d.subarray(0, cap - len) : d;
        if (piece.length < d.length) truncated = true;
        chunks.push(piece);
        return len + piece.length;
      };
      const t0 = Date.now();
      const r = await runExec(this.docker, c.Id, req, {
        onStdout: (d) => (outLen = take(out, outLen, d)),
        onStderr: (d) => (errLen = take(err, errLen, d)),
      });
      return {
        exitCode: r.exitCode,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
        truncated,
        timedOut: r.timedOut,
        durationMs: Date.now() - t0,
      };
    });
  }

  async *spawn(id: SandboxId, req: ExecRequest): AsyncIterable<ExecEvent> {
    const c = await this.guard(() => this.running(id));
    const queue: ExecEvent[] = [];
    let wake: (() => void) | undefined;
    let finished = false;
    let failure: unknown;
    const push = (e: ExecEvent): void => {
      queue.push(e);
      wake?.();
    };
    const run = runExec(this.docker, c.Id, req, {
      onStdout: (data) => push({ type: 'stdout', data }),
      onStderr: (data) => push({ type: 'stderr', data }),
    })
      .then((r) => push({ type: 'exit', exitCode: r.exitCode, timedOut: r.timedOut }))
      .catch((e: unknown) => {
        failure = e;
      })
      .finally(() => {
        finished = true;
        wake?.();
      });
    try {
      for (;;) {
        const ev = queue.shift();
        if (ev) {
          yield ev;
          if (ev.type === 'exit') return;
          continue;
        }
        if (finished) break;
        await new Promise<void>((r) => (wake = r));
        wake = undefined;
      }
      if (failure !== undefined)
        throw isAbortError(failure) ? failure : mapEngineError(failure, this.socketPath);
    } finally {
      await run;
    }
  }

  async attach(id: SandboxId, tty: TtyOptions): Promise<TtySession> {
    return this.guard(async () => {
      const c = await this.running(id);
      return openTty(this.docker, c.Id, tty);
    });
  }

  // -------------------------------------------------------------------------
  // Files
  // -------------------------------------------------------------------------

  async copyIn(id: SandboxId, hostPath: string, sandboxDest: string): Promise<void> {
    return this.guard(async () => {
      const c = await this.load(id);
      const dest = sandboxPath(sandboxDest, 'destination');
      if (dest === '/') throw new AboxError('invalid_input', 'Cannot copy onto /');
      assertWritablePath(dest, 'Destination');
      const { uid, gid } = userIds(c);
      const dir = path.posix.dirname(dest);
      const tmpfs = tmpfsRootOf(c, dest);
      // A running sandbox unpacks as its own user: the kernel decides what may be replaced, so root-owned
      // files (the proxy CA, the deadline) and symlinks planted by the sandbox are safe. The archive API
      // would write as root.
      if (c.State.Running || tmpfs !== undefined) {
        await this.copyInExec(c, tmpfs, hostPath, dest, { uid, gid });
        return;
      }
      // Stopped: the engine writes as root. No start may come between the path check and the write.
      await this.serial(id, async () => {
        const now = await this.load(id);
        if (now.State.Running) {
          await this.copyInExec(now, tmpfs, hostPath, dest, { uid, gid });
          return;
        }
        const ct = this.docker.getContainer(now.Id);
        await assertStoppedWriteAllowed(ct, dest, uid);
        await mkdirP(ct, dir, uid, gid);
        await putArchiveStream(
          ct,
          packHostPath(path.resolve(hostPath), path.posix.basename(dest), { uid, gid }),
          dir,
        );
      });
    });
  }

  async copyOut(
    id: SandboxId,
    sandboxSrc: string,
    hostPath: string,
    opts?: CopyOutOptions,
  ): Promise<void> {
    return this.guard(async () => {
      const c = await this.load(id);
      const src = sandboxPath(sandboxSrc, 'source');
      if (src === '/') throw new AboxError('invalid_input', 'Cannot copy out /');
      const tmpfs = tmpfsRootOf(c, src);
      if (tmpfs !== undefined) {
        await this.copyOutTmpfs(c, tmpfs, src, hostPath, opts);
        return;
      }
      const stream = (await this.docker
        .getContainer(c.Id)
        .getArchive({ path: src })) as unknown as Readable;
      await extractArchiveSafe(stream, hostPath, {
        symlinks: opts?.symlinks ?? 'refuse',
        ...(opts?.onSkip ? { onSkip: opts.onSkip } : {}),
      });
    });
  }

  /** A tmpfs only exists while the container runs: there is nothing to copy to or from otherwise. */
  private requireRunningForTmpfs(c: Docker.ContainerInspectInfo, root: string, p: string): void {
    if (c.State.Running) return;
    throw new AboxError('conflict', `Sandbox ${c.Config.Labels?.[LABEL.id] ?? ''} is not running`, {
      hint: `${p} is below the tmpfs ${root}, which only exists while the sandbox runs. Start the sandbox first, or use a path outside ${root} (e.g. the workspace).`,
    });
  }

  private tmpfsExecError(what: string, r: { exitCode: number; stderr: Buffer }): AboxError {
    const stderr = r.stderr.toString('utf8').trim().slice(0, 500);
    if (r.exitCode === 127)
      return new AboxError('unsupported', `${what}: tar is not installed in the sandbox image`, {
        hint: 'Use a path outside /tmp (the workspace), or add tar to the template.',
      });
    return new AboxError('backend_error', `${what} failed (exit ${r.exitCode})`, {
      ...(/no space left/i.test(stderr)
        ? { hint: 'The /tmp tmpfs is full (its size is limited).' }
        : {}),
      details: { stderr },
    });
  }

  /** Copies into a running sandbox as its user (`root`: the tmpfs mount point `dest` is below, if any). */
  private async copyInExec(
    c: Docker.ContainerInspectInfo,
    root: string | undefined,
    hostPath: string,
    dest: string,
    ids: { uid: number; gid: number },
  ): Promise<void> {
    if (root !== undefined) {
      this.requireRunningForTmpfs(c, root, dest);
      if (dest === root)
        throw new AboxError('invalid_input', `Cannot copy onto the tmpfs mount point ${root}`, {
          hint: `Copy to a path below it, e.g. ${root}/${path.basename(hostPath) || 'name'}.`,
        });
    }
    const source = path.resolve(hostPath);
    await fs.lstat(source); // a missing source is not_found, before anything runs in the sandbox
    // Archived exactly like for the archive API: host symlinks stay symlinks and are never
    // followed, special files are skipped, setuid/setgid are dropped, one top-level entry.
    // Consumed from the first moment (as `putArchiveStream` does): a failure of the host side
    // (a symlink as source, an unreadable directory) must never become an unhandled error.
    let sourceError: Error | undefined;
    const archive = new PassThrough();
    pipeline(packHostPath(source, path.posix.basename(dest), ids), archive, (err) => {
      if (err) sourceError = err;
    });
    let r: { exitCode: number; stderr: Buffer };
    try {
      // The archive API cannot see a tmpfs, so the archive is unpacked by tar inside the sandbox
      // (as the sandbox user: owner and permissions of a normal user, nothing it could not do anyway).
      const ex = await streamExec(
        this.docker,
        c.Id,
        ['/bin/sh', '-c', UNPACK_SCRIPT, 'abox-copy-in', path.posix.dirname(dest)],
        { stdin: archive, user: `${ids.uid}:${ids.gid}` },
      );
      ex.stdout.resume();
      r = await ex.result;
    } finally {
      archive.destroy();
    }
    if (sourceError) throw sourceError; // the host side failed (e.g. a symlink as source): the real reason
    if (r.exitCode !== 0) throw fileScriptError('Copying into', dest, r);
  }

  private async copyOutTmpfs(
    c: Docker.ContainerInspectInfo,
    root: string,
    src: string,
    hostPath: string,
    opts?: CopyOutOptions,
  ): Promise<void> {
    this.requireRunningForTmpfs(c, root, src);
    const ex = await streamExec(this.docker, c.Id, [
      '/bin/sh',
      '-c',
      TMPFS_PACK_SCRIPT,
      'abox-copy-out',
      src,
    ]);
    try {
      // Same host-side rules as for the archive API: nothing is written or linked outside the destination.
      await extractArchiveSafe(ex.stdout, hostPath, {
        symlinks: opts?.symlinks ?? 'refuse',
        ...(opts?.onSkip ? { onSkip: opts.onSkip } : {}),
      });
    } catch (e) {
      ex.stdout.destroy();
      const r = await ex.result.catch(() => undefined);
      if (r?.exitCode === 3) throw new AboxError('not_found', `No such file or directory: ${src}`);
      throw e;
    }
    const r = await ex.result;
    if (r.exitCode === 3) throw new AboxError('not_found', `No such file or directory: ${src}`);
    if (r.exitCode !== 0) throw this.tmpfsExecError(`Copying out ${src}`, r);
  }

  async readFile(
    id: SandboxId,
    sandboxFile: string,
    maxBytes: number,
  ): Promise<{ data: Buffer; truncated: boolean; size: number }> {
    return this.guard(async () => {
      const c = await this.load(id);
      const p = sandboxPath(sandboxFile, 'file');
      // A running sandbox reads as its own user (it also sees the /tmp tmpfs, which the archive API
      // does not): root-only files stay unreadable and special files get an accurate error.
      if (c.State.Running) return this.readFileAsUser(c, p, maxBytes);
      // A stopped one has no process to ask, and the archive API reads as root: the sandbox user's
      // permissions are applied to the path first (symlinks resolved here, never by the engine).
      const container = this.docker.getContainer(c.Id);
      const real = await resolveStoppedReadable(container, p, userIds(c), 'file');
      const { data, truncated, size } = await getFile(container, real, maxBytes);
      return { data, truncated, size };
    });
  }

  async writeFile(id: SandboxId, sandboxFile: string, data: Buffer, mode = 0o644): Promise<void> {
    return this.guard(async () => {
      const c = await this.load(id);
      const p = sandboxPath(sandboxFile, 'file');
      if (p === '/') throw new AboxError('invalid_input', 'Invalid file path');
      // Abox-internal files (the deadline, the CA) are root's: never through this API, whatever the mode.
      assertWritablePath(p, 'File');
      const { uid, gid } = userIds(c);
      // A running sandbox is written as its own user (see copyIn). The engine's archive API, used for a
      // stopped one, writes as root, so the path is checked first (no symlinks, a directory the user owns).
      if (c.State.Running) {
        await this.writeFileAsUser(c, p, data, mode & 0o777, { uid, gid });
        return;
      }
      // Stopped: the engine writes as root. No start may come between the path check and the write.
      await this.serial(id, async () => {
        const now = await this.load(id);
        if (now.State.Running) {
          await this.writeFileAsUser(now, p, data, mode & 0o777, { uid, gid });
          return;
        }
        const ct = this.docker.getContainer(now.Id);
        await assertStoppedWriteAllowed(ct, p, uid);
        await putFile(ct, p, data, { mode: mode & 0o777, uid, gid });
      });
    });
  }

  /** Read a regular file of a running sandbox through the container, as its user. */
  private async readFileAsUser(
    c: Docker.ContainerInspectInfo,
    file: string,
    maxBytes: number,
  ): Promise<{ data: Buffer; truncated: boolean; size: number }> {
    const r = await simpleExec(
      this.docker,
      c.Id,
      [
        '/bin/sh',
        '-c',
        READ_FILE_SCRIPT,
        'abox-read',
        file,
        String(Math.max(0, Math.floor(maxBytes))),
      ],
      { user: execUser(c) },
    );
    if (r.exitCode !== 0) throw fileScriptError('Reading', file, r);
    const nl = r.stdout.indexOf(0x0a);
    const stated = Number(r.stdout.subarray(0, nl).toString('utf8'));
    const body = r.stdout.subarray(nl + 1);
    if (stated === 0 && body.length > 0) {
      // A procfs-like file: it says it is empty but has content, so the size is what was returned
      // (at least that much when more than `maxBytes` came back).
      const data = Buffer.from(body.subarray(0, Math.max(0, Math.floor(maxBytes))));
      return { data, truncated: body.length > data.length, size: body.length };
    }
    return { data: Buffer.from(body), truncated: stated > body.length, size: stated };
  }

  /** Write a file into a running sandbox as its user (content on stdin, never in argv). */
  private async writeFileAsUser(
    c: Docker.ContainerInspectInfo,
    file: string,
    data: Buffer,
    mode: number,
    ids: { uid: number; gid: number },
  ): Promise<void> {
    const r = await simpleExec(
      this.docker,
      c.Id,
      ['/bin/sh', '-c', WRITE_FILE_SCRIPT, 'abox-write', file, mode.toString(8)],
      { stdin: data, user: `${ids.uid}:${ids.gid}` },
    );
    if (r.exitCode !== 0) throw fileScriptError('Writing', file, r);
  }

  async listDir(id: SandboxId, dir: string): Promise<DirEntry[]> {
    return this.guard(async () => {
      const c = await this.load(id);
      const p = sandboxPath(dir, 'directory');
      if (!c.State.Running) {
        const real = await resolveStoppedReadable(
          this.docker.getContainer(c.Id),
          p,
          userIds(c),
          'dir',
        );
        return this.listDirArchive(c.Id, real);
      }
      const script = `[ -e "$1" ] || exit ${FILE_EXIT.missing}; [ -d "$1" ] || exit ${FILE_EXIT.notDir}; cd -- "$1" || exit ${FILE_EXIT.resolve}; find . -mindepth 1 -maxdepth 1 -exec stat -c "%Y %a %s %F %n" {} +`;
      const r = await simpleExec(this.docker, c.Id, ['/bin/sh', '-c', script, 'abox-ls', p], {
        user: execUser(c),
      });
      if (r.exitCode === FILE_EXIT.missing)
        throw new AboxError('not_found', `No such directory: ${p}`);
      if (r.exitCode === FILE_EXIT.notDir)
        throw new AboxError('invalid_input', `Not a directory: ${p}`);
      // Entries that vanish between the readdir and the stat (/proc/self/fd, a busy /tmp) are not an
      // error of the listing: they are simply gone. Any other complaint still is one.
      const complaints = r.stderr
        .toString('utf8')
        .split('\n')
        .filter((l) => l.trim() !== '' && !/no such file or directory/i.test(l));
      const onlyVanished = r.exitCode === 1 && r.stderr.length > 0 && complaints.length === 0;
      if (r.exitCode !== 0 && !onlyVanished) {
        const msg =
          complaints.join('\n').trim() || r.stderr.toString('utf8').trim() || `cannot list ${p}`;
        throw new AboxError(
          /permission denied/i.test(msg) || r.exitCode === FILE_EXIT.resolve
            ? 'policy_denied'
            : 'backend_error',
          msg,
        );
      }
      const entries: DirEntry[] = [];
      for (const line of r.stdout.toString('utf8').split('\n')) {
        const m = /^(\d+) ([0-7]+) (\d+) (.+?) \.\/(.+)$/.exec(line);
        if (!m) continue;
        const kind = m[4] as string;
        entries.push({
          name: m[5] as string,
          type: kind.includes('regular')
            ? 'file'
            : kind === 'directory'
              ? 'dir'
              : kind.includes('symbolic')
                ? 'symlink'
                : 'other',
          size: Number(m[3]),
          mode: parseInt(m[2] as string, 8),
          mtimeMs: Number(m[1]) * 1000,
        });
      }
      return entries.sort((a, b) => a.name.localeCompare(b.name));
    });
  }

  private async listDirArchive(containerId: string, dir: string): Promise<DirEntry[]> {
    const stream = (await this.docker
      .getContainer(containerId)
      .getArchive({ path: dir })) as unknown as Readable;
    const out: DirEntry[] = [];
    for await (const entry of tarEntries(stream)) {
      const segs = entry.header.name.split('/').filter((s) => s !== '' && s !== '.');
      if (segs.length === 2) {
        const h = entry.header;
        out.push({
          name: segs[1] as string,
          type:
            h.type === 'directory'
              ? 'dir'
              : h.type === 'symlink'
                ? 'symlink'
                : h.type === 'file'
                  ? 'file'
                  : 'other',
          size: h.size ?? 0,
          mode: (h.mode ?? 0) & 0o7777,
          mtimeMs: (h.mtime ?? new Date(0)).getTime(),
        });
      }
      entry.resume();
    }
    return out.sort((a, b) => a.name.localeCompare(b.name));
  }

  // -------------------------------------------------------------------------
  // Snapshots
  //
  // Decision: implemented with `commit` (see README of the decision in the package docs):
  // the container filesystem layer is committed to `abox-snap/<short>:<name>`; restore recreates
  // the container from that image with the *engine-reported* config of the current container
  // (HostConfig, env, labels, entrypoint), so hardening and TTL are identical and no spec/secret
  // has to be persisted in a label. Volumes, tmpfs and bind mounts are not part of a snapshot,
  // therefore snapshots are refused for read-only-rootfs sandboxes (their workspace is a volume).
  // -------------------------------------------------------------------------

  async snapshot(id: SandboxId, name: string): Promise<string> {
    // One after the other per sandbox: two commits under the same name would both read the same
    // previous image, and the image of the first would be left without a tag.
    const before = this.snapshotQueue.get(id) ?? Promise.resolve();
    const run = before.then(
      () => this.snapshotNow(id, name),
      () => this.snapshotNow(id, name),
    );
    const tail = run.catch(() => undefined);
    this.snapshotQueue.set(id, tail);
    void tail.then(() => {
      if (this.snapshotQueue.get(id) === tail) this.snapshotQueue.delete(id);
    });
    return run;
  }

  /**
   * Removes snapshot images of sandbox `id` that lost their tag (a snapshot under the same name
   * taken by another process at the same time), optionally only those older than `minAgeMs`, so
   * that an image another process is committing right now is left alone. `replaced` names a
   * snapshot just taken: an untagged image under its name created in an earlier second lost the
   * tag to it and goes at once. An image a container still uses cannot be removed and stays.
   *
   * Images that a human built on a snapshot inherit its labels. What they do not inherit is the
   * comment of the commit that made the snapshot, so only images with that comment are removed.
   */
  private async removeUntaggedSnapshots(
    id: SandboxId,
    minAgeMs = 0,
    replaced?: { name: string; created: number },
  ): Promise<void> {
    // (without `all`: with it the engine looks at every layer of every image, seconds on a big store)
    const imgs = await this.docker.listImages({
      filters: { label: [`${LABEL.snapshotOf}=${id}`] },
    });
    const now = Date.now() / 1000;
    for (const i of imgs) {
      const tags = (i.RepoTags ?? []).filter((t) => t !== '<none>:<none>');
      if (tags.length > 0 || !this.ownsInstance(i.Labels)) continue;
      const created = i.Created ?? now;
      const lostTag =
        replaced !== undefined &&
        i.Labels?.[LABEL.snapshotName] === replaced.name &&
        created < replaced.created;
      if (!lostTag && minAgeMs > 0 && now - created < minAgeMs / 1000) continue;
      const img = await this.imageInspect(i.Id);
      if (img?.Comment !== snapshotComment(i.Labels?.[LABEL.snapshotName] ?? '')) continue;
      await this.docker
        .getImage(i.Id)
        .remove()
        .catch(() => undefined);
    }
  }

  private async snapshotNow(id: SandboxId, name: string): Promise<string> {
    return this.guard(async () => {
      const c = await this.load(id);
      const { short } = this.parseId(id);
      if (!/^[a-z0-9][a-z0-9_.-]{0,63}$/.test(name)) {
        throw new AboxError('invalid_input', `Invalid snapshot name "${name}" (use [a-z0-9_.-])`);
      }
      if (c.Config.Labels?.[LABEL.readonlyRootfs] === 'true') {
        throw new AboxError(
          'unsupported',
          'Snapshots are not supported for sandboxes with a read-only root filesystem',
        );
      }
      const extraChanges = Object.entries(this.extra).map(
        ([k, v]) => `LABEL ${k}=${JSON.stringify(v)}`,
      );
      // A snapshot under a name that exists replaces it: the old image would be left untagged.
      const previous = (await this.imageInspect(`${snapshotRepo(short)}:${name}`))?.Id;
      await this.docker.getContainer(c.Id).commit({
        repo: snapshotRepo(short),
        tag: name,
        comment: snapshotComment(name),
        pause: true,
        changes: [
          `LABEL ${LABEL.managed}=0`,
          `LABEL ${LABEL.role}=snapshot`,
          `LABEL ${LABEL.snapshotOf}=${JSON.stringify(id)}`,
          `LABEL ${LABEL.snapshotName}=${JSON.stringify(name)}`,
          ...extraChanges,
        ].join('\n'),
      } as unknown as unknown as { repo: string });
      const taken = await this.imageInspect(`${snapshotRepo(short)}:${name}`);
      if (previous !== undefined && taken?.Id !== previous) {
        // still in use (the sandbox was restored from it): it goes with the sandbox
        await this.docker
          .getImage(previous)
          .remove()
          .catch(() => undefined);
      }
      // left over from a snapshot under the same name that another process took at the same time
      const replaced = taken
        ? { name, created: Math.floor(Date.parse(taken.Created) / 1000) }
        : undefined;
      await this.removeUntaggedSnapshots(id, 10 * 60 * 1000, replaced).catch(() => undefined);
      return `${snapshotRepo(short)}:${name}`;
    });
  }

  async restore(id: SandboxId, snapshotId: string): Promise<void> {
    return this.guard(async () => {
      const c = await this.load(id);
      const { short } = this.parseId(id);
      if (!snapshotId.startsWith(`${snapshotRepo(short)}:`)) {
        throw new AboxError('not_found', `Snapshot ${snapshotId} does not belong to ${id}`);
      }
      const img = await this.imageInspect(snapshotId);
      if (
        !img ||
        img.Config.Labels?.[LABEL.snapshotOf] !== id ||
        !this.ownsInstance(img.Config.Labels)
      ) {
        throw new AboxError('not_found', `Unknown snapshot ${snapshotId}`);
      }
      const wasRunning = c.State.Running;
      // The snapshot holds the deadline of its time: carry the current one over.
      const deadline = await effectiveExpiresAt(this.docker.getContainer(c.Id), c.Config.Labels);
      const oldName = c.Name.replace(/^\//, '');
      const old = this.docker.getContainer(c.Id);
      // The container stands on a second reference, so the snapshot itself can be deleted later.
      const baseRef = await this.pinSnapshotImage(snapshotId, short);
      if (wasRunning)
        await old.stop({ t: this.opts.stopTimeoutSec ?? 5 }).catch((e: unknown) => {
          if (statusOf(e) !== 304) throw e;
        });
      const tmpName = `${oldName}-old-${randomBytes(3).toString('hex')}`;
      await old.rename({ name: tmpName });
      const networks = c.NetworkSettings.Networks ?? {};
      const endpoints: Record<string, { Aliases?: string[] }> = {};
      for (const [n, ep] of Object.entries(networks)) {
        if (['none', 'bridge', 'host'].includes(n)) continue;
        endpoints[n] = { Aliases: (ep.Aliases ?? []).filter((a: string) => !c.Id.startsWith(a)) };
      }
      let created: Docker.Container;
      try {
        created = await this.docker.createContainer({
          name: oldName,
          Image: baseRef,
          Labels: c.Config.Labels,
          Env: c.Config.Env,
          User: c.Config.User,
          WorkingDir: c.Config.WorkingDir,
          Entrypoint: c.Config.Entrypoint,
          Cmd: c.Config.Cmd,
          Tty: false,
          StopTimeout: (c.Config as unknown as { StopTimeout?: number }).StopTimeout,
          HostConfig: c.HostConfig,
          ...(Object.keys(endpoints).length
            ? { NetworkingConfig: { EndpointsConfig: endpoints } }
            : {}),
        } as unknown as Docker.ContainerCreateOptions);
      } catch (e) {
        await old.rename({ name: oldName }).catch(() => undefined);
        throw e;
      }
      try {
        if (hasMovableExpiry(c.Config.Labels)) await writeExpiryFile(created, deadline);
      } catch (e) {
        await created.remove({ force: true, v: true }).catch(() => undefined);
        await old.rename({ name: oldName }).catch(() => undefined);
        throw e;
      }
      await old.remove({ force: true, v: true });
      if (wasRunning) await this.start(id);
    });
  }

  /** Memoised layer sizes by image id: an image never changes. */
  private readonly snapshotSizes = new Map<string, number | undefined>();

  private async snapshotSize(imageId: string): Promise<number | undefined> {
    if (this.snapshotSizes.has(imageId)) return this.snapshotSizes.get(imageId);
    let size: number | undefined;
    try {
      size = snapshotLayerSize(
        (await this.docker.getImage(imageId).history()) as unknown as Parameters<
          typeof snapshotLayerSize
        >[0],
      );
    } catch (e) {
      if (statusOf(e) !== 404) throw e;
    }
    this.snapshotSizes.set(imageId, size);
    return size;
  }

  /**
   * Every snapshot image of this installation (and backend kind), whether its sandbox still exists
   * or not: the engine keeps them, the registry only knows the ones of live sandboxes. `sizeBytes`
   * is the layer the commit added; images that share layers are not double counted by summing it.
   */
  async listSnapshots(opts: { sandboxId?: SandboxId } = {}): Promise<ProviderSnapshot[]> {
    return this.guard(async () => {
      const imgs = await this.docker.listImages({ filters: { label: [`${LABEL.role}=snapshot`] } });
      const out: ProviderSnapshot[] = [];
      for (const i of imgs) {
        const l = i.Labels ?? {};
        const sandboxId = l[LABEL.snapshotOf];
        if (!sandboxId || !this.ownsSandbox(l)) continue;
        if (opts.sandboxId !== undefined && sandboxId !== opts.sandboxId) continue;
        const secrets = l[LABEL.secretMaterial];
        for (const tag of i.RepoTags ?? []) {
          const ref = parseSnapshotRef(tag);
          // Only the snapshot's own tag; the base reference of a clone is not a second snapshot.
          if (!ref || ref.short !== parseSandboxId(sandboxId).short) continue;
          const sizeBytes = await this.snapshotSize(i.Id);
          out.push({
            snapshotId: tag,
            sandboxId,
            name: l[LABEL.snapshotName] ?? ref.name,
            createdAt: i.Created * 1000,
            ...(sizeBytes !== undefined ? { sizeBytes } : {}),
            ...(l[LABEL.template] ? { template: l[LABEL.template] as string } : {}),
            ...(secrets === '1'
              ? { carriesSecrets: true }
              : secrets === '0'
                ? { carriesSecrets: false }
                : {}),
          });
        }
      }
      return out.sort(
        (a, b) => a.createdAt - b.createdAt || (a.snapshotId < b.snapshotId ? -1 : 1),
      );
    });
  }

  /**
   * Deletes the image of one snapshot (its tag; the layers go with the last reference). A container
   * that stands on it from before this version (restore used the snapshot tag itself) is given the
   * base reference first, so the snapshot can go without touching that sandbox.
   */
  async deleteSnapshot(sandboxId: SandboxId, snapshotId: string): Promise<void> {
    return this.guard(async () => {
      const { short } = this.parseId(sandboxId);
      const ref = parseSnapshotRef(snapshotId);
      if (!ref || ref.short !== short) {
        throw new AboxError('not_found', `Snapshot ${snapshotId} does not belong to ${sandboxId}`);
      }
      const img = await this.imageInspect(snapshotId);
      if (!img) return;
      if (
        img.Config.Labels?.[LABEL.role] !== 'snapshot' ||
        img.Config.Labels[LABEL.snapshotOf] !== sandboxId ||
        !this.ownsSandbox(img.Config.Labels)
      ) {
        throw new AboxError('not_found', `Unknown snapshot ${snapshotId}`);
      }
      const remove = (): Promise<unknown> => this.docker.getImage(snapshotId).remove();
      try {
        await remove();
      } catch (e) {
        const s = statusOf(e);
        if (s === 404) return;
        if (s !== 409) throw e;
        // In use by a container: pin the image for each of its sandboxes, then untag again.
        const users = await this.docker.listContainers({
          all: true,
          filters: { ancestor: [img.Id] },
        });
        for (const u of users) {
          const l = u.Labels ?? {};
          if (l[LABEL.managed] !== '1' || !this.ownsInstance(l) || !l[LABEL.id]) continue;
          await this.pinSnapshotImage(img.Id, this.parseId(l[LABEL.id] as string).short);
        }
        try {
          await remove();
        } catch (e2) {
          if (statusOf(e2) === 404) return;
          if (statusOf(e2) === 409) {
            throw new AboxError(
              'conflict',
              `Snapshot ${snapshotId} is still in use by a container`,
              {
                cause: e2,
              },
            );
          }
          throw e2;
        }
      }
      this.snapshotSizes.delete(img.Id);
    });
  }

  /** Gives the image a reference of the sandbox's own; returns it. See `snapshotBaseRepo`. */
  private async pinSnapshotImage(imageRef: string, short: string): Promise<string> {
    await this.docker.getImage(imageRef).tag({ repo: snapshotBaseRepo(short), tag: 'base' });
    return `${snapshotBaseRepo(short)}:base`;
  }

  /** Drops the base reference(s) of a sandbox (its snapshots and the image's layers stay as long as something else refers to them). */
  private async unpinSnapshotImages(short: string): Promise<void> {
    const imgs = await this.docker.listImages({
      filters: { reference: [`${snapshotBaseRepo(short)}:*`] },
    });
    for (const i of imgs) {
      if (i.Labels?.[LABEL.role] !== 'snapshot' || !this.ownsInstance(i.Labels)) continue;
      for (const t of i.RepoTags ?? []) {
        if (!t.startsWith(`${snapshotBaseRepo(short)}:`)) continue;
        await this.docker
          .getImage(t)
          .remove()
          .catch((e: unknown) => {
            if (statusOf(e) !== 404 && statusOf(e) !== 409) throw e;
          });
      }
    }
  }

  /**
   * Checks that `spec.fromSnapshot` is a snapshot of this installation that fits the sandbox about
   * to be created, and returns its image. The filesystem of a snapshot only works with the user,
   * the workspace path and the (writable) root of the sandbox it came from, so those are compared
   * with the labels the snapshot inherited from its container. The manager has already decided
   * about secrets that are not recorded (older sandboxes); one recorded as present is refused here.
   */
  private async cloneSource(
    spec: SandboxSpec,
    readonlyRoot: boolean,
  ): Promise<{ ref: string; img: Docker.ImageInspectInfo }> {
    const ref = spec.fromSnapshot ?? '';
    if (!parseSnapshotRef(ref)) {
      throw new AboxError('invalid_input', `Not a snapshot reference: ${ref}`);
    }
    const img = await this.imageInspect(ref);
    const l = img?.Config.Labels ?? {};
    if (!img || l[LABEL.role] !== 'snapshot' || !this.ownsSandbox(l)) {
      throw new AboxError('not_found', `Unknown snapshot ${ref}`);
    }
    const wsPath = sandboxPath(spec.workspace.sandboxPath);
    const mismatch = (what: string, was: string | undefined, now: string): AboxError =>
      new AboxError(
        'invalid_input',
        `The snapshot was taken of a sandbox with ${what} "${was ?? 'unknown'}"; this template has "${now}"`,
        { hint: 'Create the sandbox from the template the snapshot was taken with.' },
      );
    if (l[LABEL.template] !== spec.template.name) {
      throw mismatch('template', l[LABEL.template], spec.template.name);
    }
    if (l[LABEL.user] !== `${spec.user.name}:${spec.user.uid}`) {
      throw mismatch('user', l[LABEL.user], `${spec.user.name}:${spec.user.uid}`);
    }
    if (l[LABEL.workspacePath] !== wsPath) {
      throw mismatch('workspace path', l[LABEL.workspacePath], wsPath);
    }
    if (readonlyRoot || l[LABEL.readonlyRootfs] === 'true') {
      throw new AboxError(
        'unsupported',
        'A read-only root filesystem keeps its home and workspace in volumes that a snapshot does not hold',
      );
    }
    if (l[LABEL.secretMaterial] === '1') {
      throw new AboxError(
        'policy_denied',
        'The snapshot contains secrets of the sandbox it was taken of',
        {
          hint: 'Secrets never travel with a snapshot into a new sandbox; the new sandbox gets its own from its template.',
        },
      );
    }
    return { ref, img };
  }

  /**
   * One live reading of cpu, memory and pids of the sandbox container (not the egress proxy sidecar).
   * The engine takes two readings about a second apart for the cpu rate, so a call lasts ~1 s.
   */
  async stats(id: SandboxId): Promise<ResourceUsage> {
    return this.guard(async () => {
      const c = await this.running(id);
      const raw = (await this.docker
        .getContainer(c.Id)
        .stats({ stream: false })) as unknown as EngineStats;
      return usageFromEngineStats(raw, Date.now());
    });
  }

  /** `NCPU` and `MemTotal` of the engine's `info`: the capacity of the machine the sandboxes share. */
  async hostResources(): Promise<{ cpus: number; memoryBytes: number } | undefined> {
    return this.guard(async () => {
      const raw = (await this.engineFacts()).raw as { NCPU?: unknown; MemTotal?: unknown };
      const cpus = Number(raw.NCPU);
      const memoryBytes = Number(raw.MemTotal);
      return Number.isFinite(cpus) && cpus > 0 && Number.isFinite(memoryBytes) && memoryBytes > 0
        ? { cpus, memoryBytes }
        : undefined;
    });
  }

  // -------------------------------------------------------------------------
  // Logs / events
  // -------------------------------------------------------------------------

  async logs(id: SandboxId, opts: { tail?: number; sinceTs?: number } = {}): Promise<string> {
    return this.guard(async () => {
      const c = await this.load(id);
      return this.readLogs(c.Id, {
        ...(opts.tail !== undefined ? { tail: opts.tail } : {}),
        ...(opts.sinceTs !== undefined ? { since: Math.floor(opts.sinceTs / 1000) } : {}),
      });
    });
  }

  async networkEvents(id: SandboxId, sinceTs = 0): Promise<NetworkEvent[]> {
    return this.guard(async () => {
      const c = await this.load(id);
      if (c.Config.Labels?.[LABEL.networkMode] !== 'allowlist') return [];
      const { short } = this.parseId(id);
      const pid = await this.proxyContainerId(short);
      if (!pid) return [];
      const text = await this.readLogs(pid, { since: Math.floor(sinceTs / 1000) });
      const events: NetworkEvent[] = [];
      for (const line of text.split('\n')) {
        const o = parseProxyLine(line);
        if (!o || o.event !== 'request' || typeof o.ts !== 'number' || o.ts < sinceTs) continue;
        if (
          typeof o.host !== 'string' ||
          typeof o.port !== 'number' ||
          (o.decision !== 'allow' && o.decision !== 'deny')
        )
          continue;
        events.push({
          ts: o.ts,
          host: o.host,
          port: o.port,
          method: o.method ?? '',
          decision: o.decision,
          ...(o.ip ? { ip: o.ip } : {}),
          ...(o.reason ? { reason: o.reason } : {}),
        });
      }
      return events;
    });
  }
}

export function createDockerProvider(
  host: HostConnection,
  opts: DockerProviderOptions = {},
): DockerProvider {
  return new DockerProvider(host, { ...opts, kind: 'docker' });
}

export function createPodmanProvider(
  host: HostConnection,
  opts: DockerProviderOptions = {},
): DockerProvider {
  return new DockerProvider(host, { ...opts, kind: 'podman' });
}
