/**
 * The internal network of an `allowlist` sandbox: no route out, and no address of the host on it.
 *
 * `Internal: true` only stops forwarding. Docker still gives the bridge a gateway address on the host,
 * and packets to that address are delivered to the host itself (INPUT, not FORWARD): every host service
 * listening on all addresses would be reachable from the sandbox, past the egress proxy. The bridge
 * therefore gets no IPv4 address at all (`inhibit_ipv4`); the sandbox and its proxy share one subnet
 * and need no gateway. Engines that ignore the option (Podman) are checked after creation.
 */

/** Options for the internal bridge network of a sandbox. */
export const INTERNAL_NETWORK_OPTIONS: Readonly<Record<string, string>> = Object.freeze({
  'com.docker.network.bridge.inhibit_ipv4': 'true',
});

export interface NetworkInspectLike {
  IPAM?: { Config?: Array<{ Gateway?: string }> | null } | null;
}

/** Gateway addresses the engine reports for a network (an address of the host on that bridge). */
export function networkGateways(info: NetworkInspectLike): string[] {
  return (info.IPAM?.Config ?? []).map((c) => c.Gateway ?? '').filter((g) => g !== '');
}

/**
 * Why the internal network of an allowlist sandbox is not safe on this engine, or `undefined` when it is.
 *
 * A gateway on a rootless engine lives in the engine's own network namespace, not in the host's: host
 * services are not on it. On a rootful engine it is an address of the host.
 */
export function internalNetworkProblem(
  engine: 'docker' | 'podman',
  rootless: boolean,
  info: NetworkInspectLike,
): string | undefined {
  const gws = networkGateways(info);
  if (gws.length === 0 || rootless) return undefined;
  return `the internal network has a gateway address on the host (${gws.join(', ')}); the rootful ${engine} engine does not support a bridge without host address, so services of the host would be reachable from the sandbox past the egress proxy. Use a rootless engine for network mode "allowlist"`;
}

/**
 * Docker versions that forward DNS queries from internal networks to external resolvers
 * (CVE-2024-29018: a DNS channel out of an allowlist sandbox). Fixed in 26.0.0, 25.0.5 and 23.0.11.
 * Podman is not affected. Unparsable versions are not judged (development builds).
 */
export function dockerDnsLeakVersion(version: string): boolean {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!m) return false;
  const [maj, min, pat] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (maj >= 26) return false;
  if (maj === 25) return min === 0 && pat < 5;
  if (maj === 23) return min === 0 && pat < 11;
  return true;
}
