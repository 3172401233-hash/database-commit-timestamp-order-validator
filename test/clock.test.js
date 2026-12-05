import test from 'node:test';
import assert from 'node:assert/strict';
import { buildClockModels, correctTimestamp, leastSquaresLine } from '../src/clock.js';
import { clockSample } from './helpers.js';

test('leastSquaresLine recovers identity and constant offset', () => {
  const identity = leastSquaresLine([{ x: 1000, y: 1000 }, { x: 1010, y: 1010 }]);
  assert.equal(identity.slope, 1);
  assert.equal(identity.intercept, 0);
  assert.equal(identity.residualMax, 0);

  const offset = leastSquaresLine([{ x: 800, y: 900 }, { x: 900, y: 1000 }]);
  assert.equal(offset.slope, 1);
  assert.equal(offset.intercept, 100);
});

test('rollback splits clock segments and records backward step', () => {
  const models = buildClockModels(
    [
      clockSample('node-b', 1000, 1000),
      clockSample('node-b', 1010, 1010),
      clockSample('node-b', 800, 1020),
      clockSample('node-b', 810, 1030),
    ],
    [{ id: 'node-b', clockBoundMs: 1 }],
  );
  assert.equal(models.length, 1);
  const model = models[0];
  assert.equal(model.segments.length, 2);
  assert.equal(model.rollbacks.length, 1);
  assert.equal(model.rollbacks[0].previousLocal, 1010);
  assert.equal(model.rollbacks[0].rolledBackToLocal, 800);
  assert.equal(model.rollbacks[0].backwardsBy, 210);
  assert.deepEqual([model.segments[0].localMin, model.segments[0].localMax], [1000, 1010]);
  assert.deepEqual([model.segments[1].localMin, model.segments[1].localMax], [800, 810]);
});

test('correction maps a slow clock and applies configured bound', () => {
  const model = buildClockModels(
    [clockSample('node-b', 800, 900), clockSample('node-b', 900, 1000), clockSample('node-b', 1000, 1100)],
    [{ id: 'node-b', clockBoundMs: 2 }],
  )[0];
  const corrected = correctTimestamp(model, 'node-b', 950);
  assert.equal(corrected.corrected, true);
  assert.equal(corrected.center, 1050);
  assert.equal(corrected.lower, 1048);
  assert.equal(corrected.upper, 1052);
  assert.equal(corrected.ambiguous, false);
  assert.deepEqual(corrected.reasons, []);
});

test('timestamp reused across rollback segments yields ambiguous spanning interval', () => {
  const model = buildClockModels(
    [
      clockSample('node-b', 1000, 1000),
      clockSample('node-b', 1010, 1010),
      clockSample('node-b', 800, 1020),
      clockSample('node-b', 1005, 1225),
    ],
    [{ id: 'node-b', clockBoundMs: 1 }],
  )[0];
  const corrected = correctTimestamp(model, 'node-b', 1000);
  assert.equal(corrected.ambiguous, true);
  assert.deepEqual(corrected.reasons, ['clock-rollback-reuse']);
  assert.ok(corrected.lower <= 999);
  assert.ok(corrected.upper >= 1220);
  assert.equal(corrected.candidates.length, 2);
});

test('unknown clock node returns zero-width identity interval', () => {
  const corrected = correctTimestamp(null, 'ghost-node', 42);
  assert.equal(corrected.corrected, false);
  assert.equal(corrected.lower, 42);
  assert.equal(corrected.upper, 42);
  assert.deepEqual(corrected.reasons, ['no-clock-samples']);
});

test('sample uncertainty widens correction interval', () => {
  const model = buildClockModels([clockSample('node-a', 1000, 1000, 5)], [{ id: 'node-a' }])[0];
  const corrected = correctTimestamp(model, 'node-a', 1000);
  assert.equal(corrected.lower, 995);
  assert.equal(corrected.upper, 1005);
});
