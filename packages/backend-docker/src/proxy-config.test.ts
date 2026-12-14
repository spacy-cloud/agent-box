import { describe, expect, it } from 'vitest';
import type { NetworkSpec } from '@abox/core';
import { proxyConfigHas, proxyConfigJson } from './proxy.js';

const net: NetworkSpec = {
  mode: 'allowlist',
  allow: ['example.org'],
  blockPrivate: true,
  privateExceptions: [],
  injections: [],
};

describe('proxyConfigJson: hostNetworks', () => {
  it('names the host networks, an empty list by default', () => {
    expect(
      JSON.parse(
        proxyConfigJson(net, { clients: ['172.30.0.0/16'], hostNetworks: ['203.0.113.7/32'] }),
      ),
    ).toMatchObject({
      hostNetworks: ['203.0.113.7/32'],
    });
    expect(JSON.parse(proxyConfigJson(net, { clients: ['172.30.0.0/16'] }))).toMatchObject({
      hostNetworks: [],
    });
  });

  it('leaves the key out for the proxy of an older abox (its runtime rejects unknown keys)', () => {
    const cfg = JSON.parse(
      proxyConfigJson(net, { clients: ['172.30.0.0/16'], hostNetworks: null }),
    ) as Record<string, unknown>;
    expect(Object.hasOwn(cfg, 'hostNetworks')).toBe(false);
    expect(cfg['allow']).toEqual(['example.org']);
  });
});

describe('proxyConfigJson', () => {
  it('names the clients the proxy serves', () => {
    expect(JSON.parse(proxyConfigJson(net, { clients: ['172.30.0.0/16'] }))).toMatchObject({
      clients: ['172.30.0.0/16'],
    });
  });

  it('refuses an empty client list', () => {
    expect(() => proxyConfigJson(net, { clients: [] })).toThrow(/subnet/);
  });

  it('leaves the key out for the proxy of an older abox (its runtime rejects unknown keys)', () => {
    const cfg = JSON.parse(proxyConfigJson(net, { clients: null })) as Record<string, unknown>;
    expect(Object.hasOwn(cfg, 'clients')).toBe(false);
    expect(cfg['allow']).toEqual(['example.org']);
  });
});

describe('proxyConfigHas', () => {
  it('tells a config with the key from one without it (and from garbage)', () => {
    expect(
      proxyConfigHas(
        Buffer.from(proxyConfigJson(net, { clients: ['172.30.0.0/16'] })),
        'hostNetworks',
      ),
    ).toBe(true);
    expect(
      proxyConfigHas(
        proxyConfigJson(net, { clients: ['172.30.0.0/16'], hostNetworks: null }),
        'hostNetworks',
      ),
    ).toBe(false);
    expect(proxyConfigHas('not json', 'hostNetworks')).toBe(false);
    expect(
      proxyConfigHas(Buffer.from(proxyConfigJson(net, { clients: ['10.0.0.0/8'] })), 'clients'),
    ).toBe(true);
    expect(proxyConfigHas(Buffer.from(proxyConfigJson(net, { clients: null })), 'clients')).toBe(
      false,
    );
    expect(proxyConfigHas('not json', 'clients')).toBe(false);
  });
});
