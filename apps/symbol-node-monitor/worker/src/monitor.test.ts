import { describe, expect, it } from 'vitest';
import { type Fetcher, type MonitorConfig, type PeerNode, majority, runMonitor } from './monitor';

const NW = 'https://nodewatch.test/api/symbol';
const A = 'https://a.example:3001';
const B = 'https://b.example:3001';
const MAIN_F = 'F'.repeat(64);
const FORK_F = 'E'.repeat(64);
const MAIN_TIP = 'A'.repeat(64);
const FORK_TIP = 'B'.repeat(64);

const H = 1000;
const F = 970;

const config: MonitorConfig = {
  targets: [A, B],
  nodewatchUrl: NW,
  heightLagThreshold: 10,
  finalizationLagThreshold: 120,
  timeoutMs: 50,
};

function peer(endpoint: string, over: Partial<PeerNode> = {}): PeerNode {
  return {
    endpoint,
    height: H,
    finalizedHeight: F,
    finalizedHash: MAIN_F,
    isHealthy: true,
    balance: 100,
    ...over,
  };
}

const referencePeers = ['r1', 'r2', 'r3', 'r4'].map((n) => peer(`http://${n}.example:3000`));

interface NodeState {
  height: number;
  finalizedHeight: number;
  blocks: Record<number, string>;
}

/** Fake network: NodeWatch + nodes keyed by origin. Missing origin = unreachable. */
function fakeFetch(opts: {
  nodes: Record<string, NodeState>;
  peers?: PeerNode[];
  nodewatchDown?: boolean;
}): Fetcher & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (input: string) => {
    calls.push(input);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    if (input.startsWith(NW)) {
      if (opts.nodewatchDown) throw new Error('connect timeout');
      if (input === `${NW}/height`) return json({ height: H, finalizedHeight: F });
      if (input === `${NW}/nodes/peer`)
        return json(opts.peers ?? [peer(A), peer(B), ...referencePeers]);
    }
    const url = new URL(input);
    const node = opts.nodes[url.origin];
    if (!node) throw new Error('connect timeout');
    if (url.pathname === '/chain/info') {
      return json({
        height: String(node.height),
        latestFinalizedBlock: { height: String(node.finalizedHeight), hash: 'x' },
      });
    }
    const m = url.pathname.match(/^\/blocks\/(\d+)$/);
    if (m) {
      const hash = node.blocks[Number(m[1])];
      return hash
        ? json({ meta: { hash }, block: { height: m[1] } })
        : new Response('{}', { status: 404 });
    }
    return new Response('not found', { status: 404 });
  }) as Fetcher & { calls: string[] };
  fn.calls = calls;
  return fn;
}

const healthy = (over: Partial<NodeState> = {}): NodeState => ({
  height: H,
  finalizedHeight: F,
  blocks: { [F]: MAIN_F, [H - 2]: MAIN_TIP },
  ...over,
});

const refs = Object.fromEntries(referencePeers.map((p) => [new URL(p.endpoint).origin, healthy()]));
const noRandom = () => 0.5;

describe('majority', () => {
  it('returns the most common value', () => {
    expect(majority(['x', 'y', 'x'])).toEqual({ value: 'x', count: 2 });
    expect(majority([])).toBeUndefined();
  });
});

describe('runMonitor', () => {
  it('reports nothing when every node follows the main chain', async () => {
    const f = fakeFetch({ nodes: { [A]: healthy(), [B]: healthy(), ...refs } });
    const r = await runMonitor(config, f, noRandom);
    expect(r.findings).toEqual([]);
    expect(r.statuses).toEqual([
      { node: A, height: H, finalizedHeight: F },
      { node: B, height: H, finalizedHeight: F },
    ]);
  });

  it('flags a node 10+ blocks behind as critical', async () => {
    const f = fakeFetch({ nodes: { [A]: healthy({ height: H - 10 }), [B]: healthy(), ...refs } });
    const r = await runMonitor(config, f, noRandom);
    expect(r.findings).toEqual([expect.objectContaining({ severity: 'critical', node: A })]);
    expect(r.findings[0]!.message).toContain('10 blocks behind');
  });

  it('tolerates a lag below the threshold', async () => {
    // The tip check compares at min(in-sync heights) - 2 = H - 11, so every node serves that block.
    const blocks = { [F]: MAIN_F, [H - 11]: MAIN_TIP };
    const nodes: Record<string, NodeState> = {
      [A]: healthy({ height: H - 9, blocks }),
      [B]: healthy({ blocks }),
    };
    for (const origin of Object.keys(refs)) nodes[origin] = healthy({ blocks });
    const r = await runMonitor(config, fakeFetch({ nodes }), noRandom);
    expect(r.findings).toEqual([]);
  });

  it('flags a fork below the finalized height even when the height is current', async () => {
    const f = fakeFetch({
      nodes: {
        [A]: healthy(),
        [B]: healthy({ blocks: { [F]: FORK_F, [H - 2]: FORK_TIP } }),
        ...refs,
      },
    });
    const r = await runMonitor(config, f, noRandom);
    const forks = r.findings.filter((x) => x.message.startsWith('FORK'));
    expect(forks.map((x) => [x.severity, x.node])).toEqual([
      ['critical', B],
      ['critical', B],
    ]);
  });

  it('flags a fork near the tip that finalization has not reached yet', async () => {
    const f = fakeFetch({
      nodes: {
        [A]: healthy(),
        [B]: healthy({ blocks: { [F]: MAIN_F, [H - 2]: FORK_TIP } }),
        ...refs,
      },
    });
    const r = await runMonitor(config, f, noRandom);
    expect(r.findings).toEqual([expect.objectContaining({ severity: 'critical', node: B })]);
    expect(r.findings[0]!.message).toContain(`FORK: block ${H - 2}`);
  });

  it('warns when finalization has stalled', async () => {
    const f = fakeFetch({
      nodes: { [A]: healthy({ finalizedHeight: F - 121 }), [B]: healthy(), ...refs },
    });
    const r = await runMonitor(config, f, noRandom);
    expect(r.findings).toEqual([expect.objectContaining({ severity: 'warning', node: A })]);
    expect(r.findings[0]!.message).toContain('finalization stalled');
  });

  it('flags an unreachable node as critical', async () => {
    const f = fakeFetch({ nodes: { [A]: healthy(), ...refs } });
    const r = await runMonitor(config, f, noRandom);
    expect(r.findings).toEqual([expect.objectContaining({ severity: 'critical', node: B })]);
    expect(r.statuses[1]).toEqual({ node: B });
  });

  it('skips unreachable reference nodes and uses the next candidates', async () => {
    // r1 is unreachable; r2..r4 still give a quorum.
    const { [new URL(referencePeers[0]!.endpoint).origin]: _down, ...rest } = refs;
    const f = fakeFetch({ nodes: { [A]: healthy(), [B]: healthy(), ...rest } });
    const r = await runMonitor(config, f, noRandom);
    expect(r.findings).toEqual([]);
  });

  it('never uses a target node as its own reference', async () => {
    const f = fakeFetch({ nodes: { [A]: healthy(), [B]: healthy(), ...refs } });
    await runMonitor(config, f, noRandom);
    const tipCalls = f.calls.filter((c) => c.endsWith(`/blocks/${H - 2}`));
    expect(tipCalls.filter((c) => c.startsWith(A) || c.startsWith(B))).toHaveLength(2); // only the target checks
  });

  it('warns (no false fork) when no reference node answers', async () => {
    const f = fakeFetch({ nodes: { [A]: healthy(), [B]: healthy() } });
    const r = await runMonitor(config, f, noRandom);
    expect(r.findings).toEqual([expect.objectContaining({ severity: 'warning', node: 'network' })]);
    expect(r.findings[0]!.message).toContain('tip reference unavailable');
  });

  it('warns when NodeWatch is down but still reports unreachable targets', async () => {
    const f = fakeFetch({ nodes: { [A]: healthy() }, nodewatchDown: true });
    const r = await runMonitor(config, f, noRandom);
    expect(
      r.findings.filter((x) => x.node === 'network').every((x) => x.severity === 'warning'),
    ).toBe(true);
    expect(r.findings).toContainEqual(expect.objectContaining({ severity: 'critical', node: B }));
  });

  it('warns instead of guessing when peers disagree on the finalized hash', async () => {
    const peers = [
      peer(A),
      peer(B, { finalizedHash: FORK_F }),
      peer('http://r1.example:3000', { finalizedHash: FORK_F }),
    ];
    const f = fakeFetch({ nodes: { [A]: healthy(), [B]: healthy(), ...refs }, peers });
    const r = await runMonitor(config, f, noRandom);
    expect(r.findings).toEqual([expect.objectContaining({ severity: 'warning', node: 'network' })]);
    expect(r.findings[0]!.message).toContain('no quorum on the finalized hash');
  });
});
