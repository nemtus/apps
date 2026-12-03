import { describe, expect, it } from 'vitest';
import type { MonitorResult } from './monitor';
import { formatMessage, planNotification } from './notify';

const base: MonitorResult = {
  networkHeight: 1000,
  networkFinalizedHeight: 970,
  statuses: [{ node: 'https://a.example:3001', height: 1000, finalizedHeight: 970 }],
  findings: [],
};
const critical = {
  severity: 'critical' as const,
  node: 'https://a.example:3001',
  message: 'FORK: …',
};
const warning = {
  severity: 'warning' as const,
  node: 'https://a.example:3001',
  message: 'finalization stalled',
};

const at = (iso: string) => new Date(iso);

describe('planNotification', () => {
  it('posts critical findings on every run', () => {
    const plan = planNotification(
      { ...base, findings: [critical, warning] },
      at('2026-12-03T03:25:00Z'),
    );
    expect(plan).toEqual({ findings: [critical], heartbeat: false });
  });

  it('holds warnings outside the 6-hour window', () => {
    expect(
      planNotification({ ...base, findings: [warning] }, at('2026-12-03T03:00:00Z')),
    ).toBeUndefined();
    expect(
      planNotification({ ...base, findings: [warning] }, at('2026-12-03T06:05:00Z')),
    ).toBeUndefined();
  });

  it('posts warnings in the first run of hours 00/06/12/18 UTC', () => {
    for (const h of ['00', '06', '12', '18']) {
      const plan = planNotification({ ...base, findings: [warning] }, at(`2026-12-03T${h}:00:00Z`));
      expect(plan).toEqual({ findings: [warning], heartbeat: false });
    }
  });

  it('adds warnings to a critical post inside the window', () => {
    const plan = planNotification(
      { ...base, findings: [critical, warning] },
      at('2026-12-03T12:00:00Z'),
    );
    expect(plan?.findings).toEqual([critical, warning]);
  });

  it('sends the heartbeat at 09:00 JST only when healthy', () => {
    expect(planNotification(base, at('2026-12-03T00:00:00Z'))).toEqual({
      findings: [],
      heartbeat: true,
    });
    expect(planNotification(base, at('2026-12-03T00:05:00Z'))).toBeUndefined();
    expect(planNotification(base, at('2026-12-03T06:00:00Z'))).toBeUndefined();
  });
});

describe('formatMessage', () => {
  it('prefixes the mention only on critical alerts', () => {
    expect(formatMessage({ findings: [critical], heartbeat: false }, base, '@here')).toMatch(
      /^@here 🔴/,
    );
    expect(formatMessage({ findings: [warning], heartbeat: false }, base, '@here')).toMatch(/^🟠/);
    expect(formatMessage({ findings: [], heartbeat: true }, base, '@here')).toMatch(/^✅/);
  });

  it("stays within Discord's 2000-character limit", () => {
    const many = Array.from({ length: 100 }, () => critical);
    expect(
      formatMessage({ findings: many, heartbeat: false }, base, '').length,
    ).toBeLessThanOrEqual(2000);
  });
});
