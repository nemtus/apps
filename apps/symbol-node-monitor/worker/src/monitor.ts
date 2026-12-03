// Stateless health check of a fixed set of Symbol nodes against the network view published by
// NodeWatch (https://nodewatch.symbol.tools). Everything here takes an injected `fetch` so the
// logic is unit-testable without the Workers runtime.

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

export type Severity = 'critical' | 'warning';

export interface Finding {
  severity: Severity;
  /** Target endpoint, or "network" for problems with the reference data itself. */
  node: string;
  message: string;
}

export interface NodeStatus {
  node: string;
  height?: number;
  finalizedHeight?: number;
}

export interface MonitorConfig {
  targets: string[];
  nodewatchUrl: string;
  heightLagThreshold: number;
  finalizationLagThreshold: number;
  /** Per-request timeout. */
  timeoutMs?: number;
}

export interface MonitorResult {
  networkHeight?: number;
  networkFinalizedHeight?: number;
  statuses: NodeStatus[];
  findings: Finding[];
}

/** Subset of a NodeWatch `/nodes/peer` entry that the monitor relies on. */
export interface PeerNode {
  endpoint: string;
  height: number;
  finalizedHeight: number;
  finalizedHash: string;
  isHealthy: boolean;
  balance: number;
}

/** Minimum number of agreeing peers before a hash is trusted as the main chain's. */
export const FINALIZED_QUORUM = 3;
/** Tip check: stop after this many reference nodes answered … */
export const TIP_REFERENCE_SUCCESSES = 3;
/** … and require at least this many to agree … */
export const TIP_REFERENCE_QUORUM = 2;
/** … giving up after this many attempts (unreachable nodes are skipped). */
export const TIP_REFERENCE_MAX_ATTEMPTS = 8;
/** Compare this many blocks below the tip, where short-lived forks have mostly resolved. */
export const TIP_DEPTH = 2;

const DEFAULT_TIMEOUT_MS = 5000;

async function getJson(fetcher: Fetcher, url: string, timeoutMs: number): Promise<unknown> {
  const res = await fetcher(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).hostname.toLowerCase();
  } catch {
    return endpoint.toLowerCase();
  }
}

async function getBlockHash(fetcher: Fetcher, endpoint: string, height: number, timeoutMs: number) {
  const body = (await getJson(fetcher, `${endpoint}/blocks/${height}`, timeoutMs)) as {
    meta?: { hash?: unknown };
  };
  const hash = body.meta?.hash;
  if (typeof hash !== 'string') throw new Error('response has no meta.hash');
  return hash.toUpperCase();
}

/** Most common value and how often it occurs; ties resolve to the first seen. */
export function majority(values: string[]): { value: string; count: number } | undefined {
  const counts = new Map<string, number>();
  for (const v of values) counts.set(v, (counts.get(v) ?? 0) + 1);
  let best: { value: string; count: number } | undefined;
  for (const [value, count] of counts) if (!best || count > best.count) best = { value, count };
  return best;
}

/**
 * Orders reference candidates by stake (better-maintained nodes first) with a light shuffle so
 * the same node is not hit on every run. `random` is injectable for deterministic tests.
 */
export function orderReferenceCandidates(peers: PeerNode[], random: () => number = Math.random) {
  return peers
    .map((p) => ({ p, key: p.balance * (0.5 + random()) }))
    .sort((a, b) => b.key - a.key)
    .map(({ p }) => p);
}

function parsePeers(raw: unknown): PeerNode[] {
  if (!Array.isArray(raw)) throw new Error('peer list is not an array');
  return raw.filter(
    (p): p is PeerNode =>
      typeof p === 'object' &&
      p !== null &&
      typeof p.endpoint === 'string' &&
      p.endpoint !== '' &&
      typeof p.height === 'number' &&
      typeof p.finalizedHeight === 'number' &&
      typeof p.finalizedHash === 'string',
  );
}

interface ChainInfo {
  height: number;
  finalizedHeight: number;
}

async function getChainInfo(
  fetcher: Fetcher,
  endpoint: string,
  timeoutMs: number,
): Promise<ChainInfo> {
  const body = (await getJson(fetcher, `${endpoint}/chain/info`, timeoutMs)) as {
    height?: unknown;
    latestFinalizedBlock?: { height?: unknown };
  };
  const height = Number(body.height);
  const finalizedHeight = Number(body.latestFinalizedBlock?.height);
  if (!Number.isSafeInteger(height) || !Number.isSafeInteger(finalizedHeight)) {
    throw new Error('unexpected /chain/info response');
  }
  return { height, finalizedHeight };
}

export async function runMonitor(
  config: MonitorConfig,
  fetcher: Fetcher,
  random: () => number = Math.random,
): Promise<MonitorResult> {
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const targets = config.targets.map((t) => t.replace(/\/+$/, ''));
  const findings: Finding[] = [];

  // 1. Network reference from NodeWatch, fetched alongside every target's /chain/info.
  const [heightRes, peersRes, ...chainRes] = await Promise.allSettled([
    getJson(fetcher, `${config.nodewatchUrl}/height`, timeoutMs * 2),
    getJson(fetcher, `${config.nodewatchUrl}/nodes/peer`, timeoutMs * 2).then(parsePeers),
    ...targets.map((t) => getChainInfo(fetcher, t, timeoutMs)),
  ]);

  let networkHeight: number | undefined;
  let networkFinalizedHeight: number | undefined;
  if (heightRes.status === 'fulfilled') {
    const h = heightRes.value as { height?: unknown; finalizedHeight?: unknown };
    if (Number.isSafeInteger(h.height) && Number.isSafeInteger(h.finalizedHeight)) {
      networkHeight = h.height as number;
      networkFinalizedHeight = h.finalizedHeight as number;
    }
  }
  if (networkHeight === undefined || networkFinalizedHeight === undefined) {
    const reason =
      heightRes.status === 'rejected' ? errorMessage(heightRes.reason) : 'unexpected response';
    findings.push({
      severity: 'warning',
      node: 'network',
      message: `NodeWatch /height unavailable (${reason})`,
    });
  }

  const peers = peersRes.status === 'fulfilled' ? peersRes.value : [];
  if (peersRes.status === 'rejected') {
    findings.push({
      severity: 'warning',
      node: 'network',
      message: `NodeWatch /nodes/peer unavailable (${errorMessage(peersRes.reason)})`,
    });
  }

  // Main-chain hash at the network finalized height: majority vote among peers at that height.
  let finalizedHash: string | undefined;
  if (networkFinalizedHeight !== undefined && peers.length > 0) {
    const vote = majority(
      peers
        .filter((p) => p.finalizedHeight === networkFinalizedHeight)
        .map((p) => p.finalizedHash.toUpperCase()),
    );
    if (vote && vote.count >= FINALIZED_QUORUM) finalizedHash = vote.value;
    else
      findings.push({
        severity: 'warning',
        node: 'network',
        message: `no quorum on the finalized hash at height ${networkFinalizedHeight} (best: ${vote?.count ?? 0} peers)`,
      });
  }

  // 2. Per-target checks: reachability, height lag, finalization lag, finalized-hash fork.
  // A failed block read right after a successful /chain/info is treated as transient (warning);
  // a node that is really down fails /chain/info and is reported as critical.
  const statuses: NodeStatus[] = [];
  const inSync: { node: string; height: number }[] = [];
  await Promise.all(
    targets.map(async (node, i) => {
      const res = chainRes[i]!;
      if (res.status === 'rejected') {
        statuses[i] = { node };
        findings.push({
          severity: 'critical',
          node,
          message: `unreachable (${errorMessage(res.reason)})`,
        });
        return;
      }
      const info = res.value as ChainInfo;
      statuses[i] = { node, height: info.height, finalizedHeight: info.finalizedHeight };

      if (networkHeight !== undefined) {
        const lag = networkHeight - info.height;
        if (lag >= config.heightLagThreshold) {
          findings.push({
            severity: 'critical',
            node,
            message: `height ${info.height} is ${lag} blocks behind the network (${networkHeight})`,
          });
        } else {
          inSync.push({ node, height: info.height });
        }
      }

      if (networkFinalizedHeight !== undefined) {
        const finLag = networkFinalizedHeight - info.finalizedHeight;
        if (finLag > config.finalizationLagThreshold) {
          findings.push({
            severity: 'warning',
            node,
            message: `finalization stalled: finalized height ${info.finalizedHeight} is ${finLag} blocks behind the network (${networkFinalizedHeight})`,
          });
        }
      }

      // A node below the network finalized height is already reported as lagging.
      if (
        finalizedHash !== undefined &&
        networkFinalizedHeight !== undefined &&
        info.height >= networkFinalizedHeight
      ) {
        try {
          const hash = await getBlockHash(fetcher, node, networkFinalizedHeight, timeoutMs);
          if (hash !== finalizedHash) {
            findings.push({
              severity: 'critical',
              node,
              message: `FORK: block ${networkFinalizedHeight} hash ${hash} differs from the finalized main chain (${finalizedHash})`,
            });
          }
        } catch (err) {
          findings.push({
            severity: 'warning',
            node,
            message: `could not read block ${networkFinalizedHeight} for the fork check (${errorMessage(err)})`,
          });
        }
      }
    }),
  );

  // 3. Tip check: catches a fork within the last few blocks, before finalization exposes it.
  // Reference hashes come from healthy NodeWatch peers on the finalized main chain; endpoints are
  // used exactly as NodeWatch lists them, and an unresponsive one is simply skipped.
  if (inSync.length > 0 && networkHeight !== undefined && finalizedHash !== undefined) {
    const h = Math.min(networkHeight, ...inSync.map((s) => s.height)) - TIP_DEPTH;
    const targetHosts = new Set(targets.map(hostOf));
    const candidates = orderReferenceCandidates(
      peers.filter(
        (p) =>
          p.isHealthy &&
          p.height >= h &&
          p.finalizedHeight === networkFinalizedHeight &&
          p.finalizedHash.toUpperCase() === finalizedHash &&
          !targetHosts.has(hostOf(p.endpoint)),
      ),
      random,
    );

    const referenceHashes: string[] = [];
    for (const peer of candidates.slice(0, TIP_REFERENCE_MAX_ATTEMPTS)) {
      if (referenceHashes.length >= TIP_REFERENCE_SUCCESSES) break;
      try {
        referenceHashes.push(
          await getBlockHash(fetcher, peer.endpoint.replace(/\/+$/, ''), h, timeoutMs),
        );
      } catch {
        // Try the next candidate.
      }
    }

    const vote = majority(referenceHashes);
    if (!vote || vote.count < TIP_REFERENCE_QUORUM) {
      findings.push({
        severity: 'warning',
        node: 'network',
        message: `tip reference unavailable: ${referenceHashes.length} reference node(s) answered for block ${h}, no quorum`,
      });
    } else {
      await Promise.all(
        inSync.map(async ({ node }) => {
          try {
            const hash = await getBlockHash(fetcher, node, h, timeoutMs);
            if (hash !== vote.value) {
              findings.push({
                severity: 'critical',
                node,
                message: `FORK: block ${h} hash ${hash} differs from the main chain (${vote.value})`,
              });
            }
          } catch (err) {
            findings.push({
              severity: 'warning',
              node,
              message: `could not read block ${h} for the tip fork check (${errorMessage(err)})`,
            });
          }
        }),
      );
    }
  }

  return { networkHeight, networkFinalizedHeight, statuses, findings };
}
