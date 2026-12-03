import { runMonitor } from './monitor';
import { formatMessage, planNotification, postToDiscord } from './notify';

export interface Env {
  TARGET_NODES: string;
  NODEWATCH_URL: string;
  HEIGHT_LAG_THRESHOLD: string;
  FINALIZATION_LAG_THRESHOLD: string;
  ALERT_MENTION?: string;
  /** Secret. When unset the Worker only logs (useful with `wrangler dev --test-scheduled`). */
  DISCORD_WEBHOOK_URL?: string;
}

function positiveInt(value: string, name: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n <= 0)
    throw new Error(`${name} must be a positive integer, got "${value}"`);
  return n;
}

export default {
  async scheduled(controller, env, _ctx): Promise<void> {
    const result = await runMonitor(
      {
        targets: env.TARGET_NODES.split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        nodewatchUrl: env.NODEWATCH_URL.replace(/\/+$/, ''),
        heightLagThreshold: positiveInt(env.HEIGHT_LAG_THRESHOLD, 'HEIGHT_LAG_THRESHOLD'),
        finalizationLagThreshold: positiveInt(
          env.FINALIZATION_LAG_THRESHOLD,
          'FINALIZATION_LAG_THRESHOLD',
        ),
      },
      (input, init) => fetch(input, init),
    );
    console.log(JSON.stringify(result));

    const plan = planNotification(result, new Date(controller.scheduledTime));
    if (!plan) return;
    const content = formatMessage(plan, result, env.ALERT_MENTION?.trim() ?? '');
    if (!env.DISCORD_WEBHOOK_URL) {
      console.log(`DISCORD_WEBHOOK_URL not set; would have posted:\n${content}`);
      return;
    }
    await postToDiscord(env.DISCORD_WEBHOOK_URL, content);
  },
} satisfies ExportedHandler<Env>;
