import assert from 'node:assert/strict';
import { test } from 'node:test';
import { averageUptime, headline, normalizeState, parseStatusPayload } from '../src/lib/status.ts';

test('unknown states fall back to unknown', () => {
  assert.equal(normalizeState('up'), 'up');
  assert.equal(normalizeState('down'), 'down');
  assert.equal(normalizeState('degraded'), 'unknown');
  assert.equal(normalizeState(undefined), 'unknown');
});

test('headline covers every state', () => {
  for (const state of ['up', 'issue', 'down', 'maintenance', 'unknown'] as const) {
    assert.ok(headline(state).length > 0);
  }
});

test('average uptime prefers the reported value and ignores open days', () => {
  assert.equal(averageUptime({ uptime_90d: 99.5, days: [{ uptime: null }, { uptime: 100 }, { uptime: 98 }] }), 99.5);
  assert.equal(averageUptime({ uptime_90d: null, days: [{ uptime: null }, { uptime: 100 }, { uptime: 98 }] }), 99);
  assert.equal(averageUptime({ uptime_90d: null, days: [{ uptime: null }] }), null);
});

test('parse payload maps monitors and tolerates missing data', () => {
  const summary = parseStatusPayload({
    data: {
      overall: 'up',
      items: [{ name: 'website', state: 'up', uptime_90d: 100, days: [{ uptime: 100 }, { uptime: 100 }] }],
    },
  });
  assert.deepEqual(summary, { overall: 'up', monitors: [{ name: 'website', state: 'up', uptime90d: 100 }] });
  assert.deepEqual(parseStatusPayload(null), { overall: 'unknown', monitors: [] });
});
