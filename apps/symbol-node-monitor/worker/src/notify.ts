import type { Finding, MonitorResult } from './monitor';

/** Warnings are posted only in the first run of every 6th UTC hour (00, 06, 12, 18). */
export const WARNING_INTERVAL_HOURS = 6;
/** Daily heartbeat at 00:00 UTC = 09:00 JST, so a silent monitor is itself noticeable. */
export const HEARTBEAT_UTC_HOUR = 0;
/** Width of the scheduling window; matches the 5-minute cron. */
const WINDOW_MINUTES = 5;

const DISCORD_CONTENT_LIMIT = 2000;

function inWindow(at: Date, hourMatches: (hour: number) => boolean): boolean {
  return hourMatches(at.getUTCHours()) && at.getUTCMinutes() < WINDOW_MINUTES;
}

export interface NotifyPlan {
  /** Findings to include in the message (empty = heartbeat). */
  findings: Finding[];
  heartbeat: boolean;
}

/**
 * Decides what (if anything) to post for this run. Critical findings always go out; warnings
 * and the heartbeat only inside their time windows — the throttling is derived from the
 * scheduled time alone, so the Worker stays stateless.
 */
export function planNotification(result: MonitorResult, scheduledAt: Date): NotifyPlan | undefined {
  const critical = result.findings.filter((f) => f.severity === 'critical');
  const warningWindow = inWindow(scheduledAt, (h) => h % WARNING_INTERVAL_HOURS === 0);
  const heartbeat = inWindow(scheduledAt, (h) => h === HEARTBEAT_UTC_HOUR);
  const findings = warningWindow ? result.findings : critical;

  if (findings.length > 0) return { findings, heartbeat: false };
  if (heartbeat) return { findings: [], heartbeat: true };
  return undefined;
}

function formatStatus(result: MonitorResult): string {
  const network =
    result.networkHeight !== undefined
      ? `network: height ${result.networkHeight} / finalized ${result.networkFinalizedHeight}`
      : 'network: unknown (NodeWatch unavailable)';
  const nodes = result.statuses.map((s) =>
    s.height !== undefined
      ? `${s.node}: height ${s.height} / finalized ${s.finalizedHeight}`
      : `${s.node}: no response`,
  );
  return ['```', network, ...nodes, '```'].join('\n');
}

export function formatMessage(plan: NotifyPlan, result: MonitorResult, mention: string): string {
  const status = formatStatus(result);
  if (plan.heartbeat) {
    return `✅ Symbol node monitor: all ${result.statuses.length} nodes healthy (daily heartbeat)\n${status}`;
  }
  const hasCritical = plan.findings.some((f) => f.severity === 'critical');
  const header = hasCritical
    ? '🔴 Symbol node alert'
    : '🟠 Symbol node warning (repeats every 6 h while it persists)';
  const lines = plan.findings.map(
    (f) => `${f.severity === 'critical' ? '🔴' : '🟠'} **${f.node}** — ${f.message}`,
  );
  const prefix = hasCritical && mention ? `${mention} ` : '';
  const text = `${prefix}${header}\n${lines.join('\n')}\n${status}`;
  return text.length > DISCORD_CONTENT_LIMIT
    ? `${text.slice(0, DISCORD_CONTENT_LIMIT - 1)}…`
    : text;
}

export async function postToDiscord(
  webhookUrl: string,
  content: string,
  fetcher: typeof fetch = fetch,
) {
  const res = await fetcher(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    // Allow the configured mention (@here / role / user) to actually ping.
    body: JSON.stringify({ content, allowed_mentions: { parse: ['everyone', 'roles', 'users'] } }),
  });
  if (!res.ok) throw new Error(`Discord webhook failed: HTTP ${res.status} ${await res.text()}`);
}
