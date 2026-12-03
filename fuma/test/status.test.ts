import { expect, test } from 'vitest';
import { averageUptime, headline, normalizeState, parseStatusPayload } from '../src/lib/status.ts';

test('unknown states fall back to unknown', () => {
  expect(normalizeState('up')).toBe('up');
  expect(normalizeState('down')).toBe('down');
  expect(normalizeState('degraded')).toBe('unknown');
  expect(normalizeState(undefined)).toBe('unknown');
});

test('headline covers every state', () => {
  for (const state of ['up', 'issue', 'down', 'maintenance', 'unknown'] as const) {
    expect(headline(state).length).toBeGreaterThan(0);
  }
});

test('average uptime prefers the reported value and ignores open days', () => {
  expect(averageUptime({ uptime_90d: 99.5, days: [{ uptime: null }, { uptime: 100 }, { uptime: 98 }] })).toBe(99.5);
  expect(averageUptime({ uptime_90d: null, days: [{ uptime: null }, { uptime: 100 }, { uptime: 98 }] })).toBe(99);
  expect(averageUptime({ uptime_90d: null, days: [{ uptime: null }] })).toBe(null);
});

test('parse payload maps monitors and tolerates missing data', () => {
  const summary = parseStatusPayload({
    data: {
      overall: 'up',
      items: [{ name: 'website', state: 'up', uptime_90d: 100, days: [{ uptime: 100 }, { uptime: 100 }] }],
    },
  });
  expect(summary).toEqual({ overall: 'up', monitors: [{ name: 'website', state: 'up', uptime90d: 100 }] });
  expect(parseStatusPayload(null)).toEqual({ overall: 'unknown', monitors: [] });
});
