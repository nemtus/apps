# symbol-node-monitor (Worker)

A stateless Cloudflare cron Worker that watches the NEMTUS-operated Symbol mainnet nodes and
posts to Discord when one of them drops off the main chain.

Every 5 minutes it takes the network view from [NodeWatch](https://nodewatch.symbol.tools)
(`/api/symbol/height`, `/api/symbol/nodes/peer`) and compares each node in `TARGET_NODES`:

| Severity    | Condition                                                                                         | Meaning                                               |
| ----------- | ------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| 🔴 critical | `/chain/info` fails                                                                               | node down / unreachable                               |
| 🔴 critical | network height − node height ≥ `HEIGHT_LAG_THRESHOLD` (10)                                        | stalled or syncing                                    |
| 🔴 critical | hash of block _F_ ≠ main-chain finalized hash (peer majority at the network finalized height _F_) | forked below finalization — cannot recover on its own |
| 🔴 critical | hash of block _h_ = min(in-sync heights, network height) − 2 ≠ majority of 3 reference peers      | fork near the tip, before finalization exposes it     |
| 🟠 warning  | network finalized height − node finalized height > `FINALIZATION_LAG_THRESHOLD` (120)             | voting / finalization stalled                         |
| 🟠 warning  | NodeWatch unavailable, no hash quorum, or a block read failed                                     | the check itself could not run                        |

Reference peers for the tip check are NodeWatch peers that are healthy, on the finalized main
chain, at or above _h_, and not one of the targets. Their `endpoint` is used exactly as NodeWatch
lists it (whatever the scheme/port); an unresponsive one is skipped and the next is tried (up to
8 attempts, stop at 3 answers, 2 must agree). Without a quorum no fork is claimed.

## Notifications (stateless throttling)

- 🔴 critical: posted on every run (every 5 min) while the condition persists, prefixed with
  `ALERT_MENTION` if set.
- 🟠 warning: posted only in the first run of 00/06/12/18 UTC — i.e. every 6 hours.
- ✅ heartbeat: 09:00 JST (00:00 UTC) when nothing is wrong, so a silent monitor is noticeable.

Both windows are derived from the cron's scheduled time, so no storage is needed.

## Configuration

`wrangler.toml` `[vars]`: `TARGET_NODES` (comma-separated), `NODEWATCH_URL`,
`HEIGHT_LAG_THRESHOLD`, `FINALIZATION_LAG_THRESHOLD`, `ALERT_MENTION`.

Secret: `DISCORD_WEBHOOK_URL` (`npx wrangler secret put DISCORD_WEBHOOK_URL`). When it is unset
the Worker only logs the message it would have posted.

Deploy: Cloudflare Workers Builds — Root directory `apps/symbol-node-monitor/worker`, no build
command, Deploy command `npx wrangler deploy`, watch path `apps/symbol-node-monitor/*`.

## Logs

Workers Logs is enabled (`[observability]` in `wrangler.toml`): every run logs its result as
one JSON line, queryable in the dashboard (Workers & Pages → `nemtus-symbol-node-monitor` →
Logs) for the plan's retention period. For a live view, run
`npx wrangler tail nemtus-symbol-node-monitor`.

## Local run

```sh
npm ci                       # repo root (npm workspace)
cd apps/symbol-node-monitor/worker
npm run dev                  # wrangler dev --test-scheduled
curl "http://localhost:8787/__scheduled?cron=*/5+*+*+*+*"   # runs one check against mainnet
```

Tests (`src/*.test.ts`) run with the repo-root `npm test`.
