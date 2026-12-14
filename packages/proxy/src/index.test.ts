import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { NetworkInterfaceInfo } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  MAX_HOST_NETWORKS,
  hostNetworks,
  parseProxyLogLine,
  proxyImageDockerfile,
  proxyImageFiles,
  proxyImageTag,
  proxyRuntimeDir,
  validateProxyConfig,
} from './index.js';

describe('image + runtime exports', () => {
  it('proxyRuntimeDir is absolute and holds the image build context', () => {
    expect(isAbsolute(proxyRuntimeDir)).toBe(true);
    for (const f of proxyImageFiles) expect(existsSync(join(proxyRuntimeDir, f)), f).toBe(true);
  });

  it('runtime/Dockerfile is identical to proxyImageDockerfile', () => {
    expect(readFileSync(join(proxyRuntimeDir, 'Dockerfile'), 'utf8')).toBe(proxyImageDockerfile);
  });

  it('Dockerfile follows the contract', () => {
    expect(proxyImageDockerfile).toContain('FROM node:24-alpine');
    expect(proxyImageDockerfile).toContain('apk add --no-cache openssl');
    expect(proxyImageDockerfile).toContain('-u 10001');
    expect(proxyImageDockerfile).toContain('COPY proxy.mjs lib.mjs /opt/abox-proxy/');
    expect(proxyImageDockerfile).toContain('USER 10001');
    expect(proxyImageDockerfile).toContain('ENTRYPOINT ["node","/opt/abox-proxy/proxy.mjs"]');
  });

  it('proxyImageTag hashes proxy.mjs + lib.mjs + Dockerfile', () => {
    const h = createHash('sha256');
    h.update(readFileSync(join(proxyRuntimeDir, 'proxy.mjs')));
    h.update(readFileSync(join(proxyRuntimeDir, 'lib.mjs')));
    h.update(readFileSync(join(proxyRuntimeDir, 'Dockerfile')));
    expect(proxyImageTag()).toBe(`abox/proxy:${h.digest('hex').slice(0, 12)}`);
    expect(proxyImageTag()).toMatch(/^abox\/proxy:[0-9a-f]{12}$/);
  });
});

describe('hostNetworks', () => {
  const info = (
    address: string,
    family: 'IPv4' | 'IPv6',
    cidr: string | null,
    internal = false,
  ): NetworkInterfaceInfo =>
    ({ address, family, cidr, internal, netmask: '', mac: '', scopeid: 0 }) as NetworkInterfaceInfo;

  it('lists public interface addresses and their prefixes, skipping loopback and private', () => {
    expect(
      hostNetworks({
        lo: [info('127.0.0.1', 'IPv4', '127.0.0.1/8', true), info('::1', 'IPv6', '::1/128', true)],
        eth0: [
          info('203.0.113.7', 'IPv4', '203.0.113.7/24'),
          info('2001:db8:1::5', 'IPv6', '2001:db8:1::5/64'),
          info('fe80::1', 'IPv6', 'fe80::1/64'),
        ],
        wlan0: [info('192.168.1.20', 'IPv4', '192.168.1.20/24')],
        docker0: [info('172.17.0.1', 'IPv4', '172.17.0.1/16')],
      }),
    ).toEqual(['203.0.113.7/32', '2001:db8:1::5/128', '203.0.113.7/24', '2001:db8:1::5/64']);
  });

  it('puts the addresses before the prefixes, so a cap never drops an address for a prefix', () => {
    const many = Array.from({ length: 900 }, (_, i) =>
      info(`198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`, 'IPv4', `198.51.${i}.0/24`),
    );
    const list = hostNetworks({ eth0: many });
    expect(list).toHaveLength(1024);
    expect(list.slice(0, 900).every((c) => c.endsWith('/32'))).toBe(true);
  });

  it('keeps the address when the prefix is unknown and caps the list', () => {
    expect(hostNetworks({ eth0: [info('203.0.113.7', 'IPv4', null)] })).toEqual(['203.0.113.7/32']);
    const many = Array.from({ length: 600 }, (_, i) =>
      info(`198.51.${Math.floor(i / 250)}.${(i % 250) + 1}`, 'IPv4', null),
    );
    expect(
      hostNetworks({
        eth0: many,
        eth1: many.map((m) => ({ ...m, address: m.address.replace('198.51', '203.0') })),
      }),
    ).toHaveLength(MAX_HOST_NETWORKS);
  });

  it('every entry passes the proxy config validation', () => {
    const r = validateProxyConfig({ allow: [], hostNetworks: hostNetworks() });
    expect(r.ok).toBe(true);
  });
});

describe('parseProxyLogLine', () => {
  it('parses allow and deny request lines', () => {
    expect(
      parseProxyLogLine(
        '{"ts":1760000000000,"event":"request","method":"CONNECT","host":"github.com","port":443,"ip":"140.82.121.4","decision":"allow"}',
      ),
    ).toEqual({
      ts: 1760000000000,
      method: 'CONNECT',
      host: 'github.com',
      port: 443,
      ip: '140.82.121.4',
      decision: 'allow',
    });
    expect(
      parseProxyLogLine(
        '{"ts":1760000000001,"event":"request","method":"CONNECT","host":"evil.example","port":443,"decision":"deny","reason":"not in allowlist"}',
      ),
    ).toEqual({
      ts: 1760000000001,
      method: 'CONNECT',
      host: 'evil.example',
      port: 443,
      decision: 'deny',
      reason: 'not in allowlist',
    });
  });

  it('drops extra fields (mitm/injected flags)', () => {
    const e = parseProxyLogLine(
      '{"ts":1,"event":"request","method":"GET","host":"a.com","port":443,"ip":"1.2.3.4","decision":"allow","mitm":true,"injected":true}',
    );
    expect(e).toEqual({
      ts: 1,
      method: 'GET',
      host: 'a.com',
      port: 443,
      ip: '1.2.3.4',
      decision: 'allow',
    });
  });

  it('parses ready', () => {
    expect(parseProxyLogLine('{"ts":1,"event":"ready"}')).toEqual({ event: 'ready' });
    expect(parseProxyLogLine('{"ts":1,"event":"ready","port":3128}')).toEqual({
      event: 'ready',
      port: 3128,
    });
  });

  it('ignores everything else', () => {
    for (const line of [
      '',
      'hello',
      '{',
      '[]',
      'null',
      '{"event":"warn"}',
      '{"event":"shutdown"}',
      '{"event":"request"}',
      '{"event":"request","ts":1,"method":"GET","host":"a","port":"443","decision":"allow"}',
      '{"event":"request","ts":1,"method":"GET","host":"a","port":443,"decision":"maybe"}',
    ]) {
      expect(parseProxyLogLine(line), line).toBeUndefined();
    }
  });
});
