import { describe, expect, it } from 'vitest';
import type Docker from 'dockerode';
import { DockerProvider } from './index.js';
import {
  INTERNAL_NETWORK_OPTIONS,
  dockerDnsLeakVersion,
  internalNetworkProblem,
  networkGateways,
} from './internal-net.js';

describe('internal network of allowlist sandboxes', () => {
  it('asks for a bridge without host address', () => {
    expect(INTERNAL_NETWORK_OPTIONS).toEqual({ 'com.docker.network.bridge.inhibit_ipv4': 'true' });
  });

  it('reads the gateways of a network', () => {
    expect(networkGateways({ IPAM: { Config: [{ Subnet: '172.27.0.0/16' }] } })).toEqual([]);
    expect(
      networkGateways({ IPAM: { Config: [{ Gateway: '10.89.0.1' }, { Gateway: '' }] } }),
    ).toEqual(['10.89.0.1']);
    expect(networkGateways({ IPAM: { Config: null } })).toEqual([]);
    expect(networkGateways({})).toEqual([]);
  });

  it('refuses a host gateway on a rootful engine, accepts none or a rootless one', () => {
    const withGw = { IPAM: { Config: [{ Subnet: '10.89.0.0/24', Gateway: '10.89.0.1' }] } };
    expect(internalNetworkProblem('podman', false, withGw)).toMatch(/gateway address on the host/);
    expect(internalNetworkProblem('docker', false, withGw)).toMatch(/10\.89\.0\.1/);
    expect(internalNetworkProblem('podman', true, withGw)).toBeUndefined();
    expect(
      internalNetworkProblem('docker', false, { IPAM: { Config: [{ Subnet: '172.27.0.0/16' }] } }),
    ).toBeUndefined();
  });

  it('knows the Docker versions with the internal DNS leak (CVE-2024-29018)', () => {
    for (const v of ['20.10.24', '23.0.10', '24.0.9', '25.0.4', '25.0.0']) {
      expect(dockerDnsLeakVersion(v), v).toBe(true);
    }
    for (const v of ['23.0.11', '25.0.5', '26.0.0', '28.1.1', '29.10.1', 'v27.0.0', 'dev', '']) {
      expect(dockerDnsLeakVersion(v), v).toBe(false);
    }
  });
});

/** A fake engine for `status()`: rootful, and its internal networks get a gateway (like rootful Podman). */
function fakeEngine(opts: { rootless: boolean; gateway: boolean; version?: string }): Docker {
  return {
    ping: async () => 'OK',
    info: async () => ({
      Driver: 'overlay2',
      DriverStatus: [['Backing Filesystem', 'extfs']],
      Runtimes: { runc: { path: 'runc' } },
      SecurityOptions: [
        'name=seccomp,profile=default',
        ...(opts.rootless ? ['name=rootless'] : []),
      ],
      CgroupVersion: '2',
    }),
    version: async () => ({ Version: opts.version ?? '6.2.1', ApiVersion: '1.41' }),
    createNetwork: async () => ({
      inspect: async () => ({
        IPAM: {
          Config: [{ Subnet: '10.89.0.0/24', ...(opts.gateway ? { Gateway: '10.89.0.1' } : {}) }],
        },
      }),
      remove: async () => undefined,
    }),
    listContainers: async () => [],
  } as unknown as Docker;
}

const host = { host: 'local', kind: 'local' } as const;
const assets = { runtimeDir: '/nonexistent', dockerfile: 'FROM scratch' } as never;

describe('status reports an internal network with host gateway', () => {
  it('warns on a rootful engine whose internal networks keep a host gateway', async () => {
    const p = new DockerProvider(host, {
      docker: fakeEngine({ rootless: false, gateway: true }),
      kind: 'podman',
      proxy: assets,
    });
    const st = await p.status();
    expect(st.details.join('\n')).toMatch(/internal networks: work, but allowlist mode is refused/);
    expect(st.warnings.join('\n')).toMatch(/gateway address on the host \(10\.89\.0\.1\)/);
  });

  it('is quiet for a rootless engine and for a bridge without host address', async () => {
    for (const e of [
      fakeEngine({ rootless: true, gateway: true }),
      fakeEngine({ rootless: false, gateway: false, version: '29.0.0' }),
    ]) {
      const st = await new DockerProvider(host, { docker: e, proxy: assets }).status();
      expect(st.details.join('\n')).toMatch(/internal networks: work$/m);
      expect(st.warnings.join('\n')).not.toMatch(/gateway address/);
    }
  });

  it('warns about a Docker version with the internal DNS leak', async () => {
    const st = await new DockerProvider(host, {
      docker: fakeEngine({ rootless: false, gateway: false, version: '24.0.9' }),
      proxy: assets,
    }).status();
    expect(st.warnings.join('\n')).toMatch(/CVE-2024-29018/);
  });
});

describe('status reports running allowlist sandboxes with a host address', () => {
  function engine(gateway: boolean): Docker {
    return {
      ...fakeEngine({ rootless: false, gateway: false, version: '29.1.0' }),
      listContainers: async (o: { filters?: { status?: string[] } }) =>
        o.filters?.status?.includes('running')
          ? [
              {
                Id: 'c1',
                Labels: {
                  'abox.managed': '1',
                  'abox.role': 'sandbox',
                  'abox.id': 'local/aaaaaaaa',
                  'abox.backend': 'docker',
                  'abox.network-mode': 'allowlist',
                },
              },
            ]
          : [],
      getNetwork: () => ({
        inspect: async () => ({
          IPAM: {
            Config: [{ Subnet: '172.30.0.0/16', ...(gateway ? { Gateway: '172.30.0.1' } : {}) }],
          },
        }),
      }),
    } as unknown as Docker;
  }

  it('warns about a running one whose internal network keeps a host gateway', async () => {
    const st = await new DockerProvider(host, { docker: engine(true), proxy: assets }).status();
    expect(st.warnings.join('\n')).toMatch(
      /running allowlist sandbox created by an older version of abox \(local\/aaaaaaaa\)/,
    );
  });

  it('is quiet when its network has no host address', async () => {
    const st = await new DockerProvider(host, { docker: engine(false), proxy: assets }).status();
    expect(st.warnings.join('\n')).not.toMatch(/older version of abox/);
  });
});

describe('start of an allowlist sandbox created before the network change', () => {
  /** A stopped allowlist sandbox whose internal network has (or has not) a host gateway. */
  function engineWithSandbox(gateway: boolean): { docker: Docker; started: string[] } {
    const started: string[] = [];
    const labels = {
      'abox.managed': '1',
      'abox.role': 'sandbox',
      'abox.id': 'local/aaaaaaaa',
      'abox.backend': 'docker',
      'abox.network-mode': 'allowlist',
      'abox.expires': '0',
    };
    const docker = {
      info: async () => ({ SecurityOptions: ['name=seccomp,profile=default'] }),
      version: async () => ({ Version: '29.1.0', ApiVersion: '1.41' }),
      getContainer: (name: string) => ({
        inspect: async () => ({
          Id: name,
          Name: `/${name}`,
          Config: { Labels: labels },
          State: { Running: false },
        }),
        start: async () => {
          started.push(name);
        },
      }),
      getNetwork: () => ({
        inspect: async () => ({
          IPAM: {
            Config: [{ Subnet: '172.30.0.0/16', ...(gateway ? { Gateway: '172.30.0.1' } : {}) }],
          },
          Options: gateway ? {} : { 'com.docker.network.bridge.inhibit_ipv4': 'true' },
        }),
      }),
      listContainers: async () => [],
    } as unknown as Docker;
    return { docker, started };
  }

  it('is refused while the internal network has a host gateway, with a hint to recreate', async () => {
    const { docker, started } = engineWithSandbox(true);
    const p = new DockerProvider(host, { docker, proxy: assets });
    await expect(p.start('local/aaaaaaaa')).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringContaining('older version of abox'),
      hint: expect.stringContaining('create a new one'),
    });
    expect(started).toEqual([]);
  });
});
