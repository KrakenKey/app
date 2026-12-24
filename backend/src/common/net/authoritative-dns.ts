import { Resolver, resolve4, resolveNs } from 'dns/promises';
import { isPrivateIP } from './ssrf';

/** Nameservers asked for one lookup, and the time each one gets to answer. */
const MAX_SERVERS = 3;
const TIMEOUT_MS = 2000;

/**
 * Addresses of the nameservers of the zone that holds `hostname`: the
 * closest name at or above it that has NS records.
 */
async function nameserversFor(hostname: string): Promise<string[]> {
  const labels = hostname.split('.');
  for (let i = 0; i < labels.length - 1; i++) {
    const names = await resolveNs(labels.slice(i).join('.')).catch(
      () => [] as string[],
    );
    if (names.length === 0) continue;

    const addresses = await Promise.all(
      names
        .slice(0, MAX_SERVERS)
        .map((name) => resolve4(name).catch(() => [] as string[])),
    );
    // Whoever owns the zone chooses these names, so never follow them into
    // a private network.
    return addresses
      .map((list) => list.find((address) => !isPrivateIP(address)))
      .filter((address) => address !== undefined);
  }
  return [];
}

/**
 * TXT records of `hostname` straight from the zone's own nameservers. A
 * resolver may keep an older answer, including "no such record", until it
 * expires; the nameservers always have the current one.
 *
 * Returns null when they can't be found, don't answer or have no TXT record.
 */
export async function resolveTxtAuthoritative(
  hostname: string,
): Promise<string[][] | null> {
  const servers = await nameserversFor(hostname);
  if (servers.length === 0) return null;

  const resolver = new Resolver({ timeout: TIMEOUT_MS, tries: 1 });
  resolver.setServers(servers);
  return resolver.resolveTxt(hostname).catch(() => null);
}
