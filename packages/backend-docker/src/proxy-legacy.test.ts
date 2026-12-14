import { Readable } from 'node:stream';
import type Docker from 'dockerode';
import { extract } from 'tar-stream';
import { describe, expect, it } from 'vitest';
import type { NetworkSpec } from '@abox/core';
import { DockerProvider } from './index.js';
import { proxyConfigJson } from './proxy.js';
import { tarFromEntries } from './tar.js';

const host = { host: 'local', kind: 'local' } as const;
const assets = { runtimeDir: '/nonexistent', dockerfile: 'FROM scratch' } as never;

/** A stopped allowlist sandbox whose proxy container holds `config`; collects what is written. */
function engine(config: Buffer): { docker: Docker; written: Buffer[] } {
  const written: Buffer[] = [];
  const labels = {
    'abox.managed': '1',
    'abox.role': 'sandbox',
    'abox.id': 'local/aaaaaaaa',
    'abox.backend': 'docker',
    'abox.network-mode': 'allowlist',
    'abox.expires': '0',
    'abox.injections': '1',
  };
  const docker = {
    getContainer: (name: string) => ({
      inspect: async () => ({
        Id: name,
        Name: `/${name}`,
        Config: { Labels: name.startsWith('abox-proxy-') ? { 'abox.managed': '1' } : labels },
        State: { Running: false },
      }),
      getArchive: async () =>
        Readable.from([await tarFromEntries([{ name: 'config.json', data: config, mode: 0o600 }])]),
      putArchive: async (tar: Buffer) => {
        const ex = extract();
        await new Promise<void>((res, rej) => {
          ex.on('entry', (_h, st, next) => {
            const ch: Buffer[] = [];
            st.on('data', (d: Buffer) => ch.push(d));
            st.on('end', () => {
              written.push(Buffer.concat(ch));
              next();
            });
          });
          ex.on('finish', () => res());
          ex.on('error', rej);
          ex.end(tar);
        });
      },
    }),
    getNetwork: () => ({
      inspect: async () => ({ IPAM: { Config: [{ Subnet: '172.30.0.0/16' }] } }),
    }),
    listContainers: async () => [],
  } as unknown as Docker;
  return { docker, written };
}

const net = (injections: NetworkSpec['injections']): NetworkSpec => ({
  mode: 'allowlist',
  allow: ['example.org'],
  blockPrivate: true,
  privateExceptions: [],
  injections,
});

describe('updateNetwork tells an older proxy only from a config it can read', () => {
  it('a large config of a new proxy (over 1 MiB) keeps its client check', async () => {
    const inj = Array.from({ length: 160 }, (_, i) => ({
      host: `h${i}.example.org`,
      header: 'Authorization',
      value: 'x'.repeat(8000),
    }));
    const cfg = Buffer.from(
      proxyConfigJson(net(inj), { clients: ['172.30.0.0/16'], hostNetworks: [] }),
    );
    expect(cfg.length).toBeGreaterThan(1024 * 1024);
    const { docker, written } = engine(cfg);
    await new DockerProvider(host, { docker, proxy: assets }).updateNetwork(
      'local/aaaaaaaa',
      net(inj),
    );
    const next = JSON.parse(written.at(-1)!.toString()) as Record<string, unknown>;
    expect(next).toHaveProperty('clients');
    expect(next).toHaveProperty('hostNetworks');
  });

  it('a config that is no JSON object changes nothing and is reported', async () => {
    for (const bad of ['{"clients": [', 'null', '[]']) {
      const { docker, written } = engine(Buffer.from(bad));
      await expect(
        new DockerProvider(host, { docker, proxy: assets }).updateNetwork(
          'local/aaaaaaaa',
          net([]),
        ),
        bad,
      ).rejects.toMatchObject({
        code: 'backend_error',
        message: expect.stringContaining('cannot be read'),
      });
      expect(written, bad).toEqual([]);
    }
  });

  it('a config without the keys is still treated as one of an older proxy', async () => {
    const old = JSON.parse(
      proxyConfigJson(net([]), { clients: null, hostNetworks: null }),
    ) as object;
    const { docker, written } = engine(Buffer.from(JSON.stringify(old)));
    await new DockerProvider(host, { docker, proxy: assets }).updateNetwork(
      'local/aaaaaaaa',
      net([]),
    );
    const next = JSON.parse(written.at(-1)!.toString()) as Record<string, unknown>;
    expect(next).not.toHaveProperty('clients');
    expect(next).not.toHaveProperty('hostNetworks');
  });
});
