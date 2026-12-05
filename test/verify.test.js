import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyDataset } from '../src/verify.js';
import { ValidationError } from '../src/errors.js';
import { loadExample, makeDataset, clockSample } from './helpers.js';

test('concurrent commits with skew: raw descending is inverted and time snapshot is unsafe', async () => {
  const report = verifyDataset(await loadExample('concurrent-skew.json'));

  assert.equal(report.dataSource, 'offline-clock-samples');
  assert.deepEqual(report.timestampDescending.map((entry) => entry.commitId), ['c1', 'c2']);
  assert.deepEqual(report.verifiedOrder.map((entry) => entry.commitId), ['c1', 'c2']);

  assert.equal(report.inversions.length, 1);
  assert.equal(report.inversions[0].earlierCommitId, 'c1');
  assert.equal(report.inversions[0].laterCommitId, 'c2');
  assert.equal(report.inversions[0].earlierRawTimestamp, 1000);
  assert.equal(report.inversions[0].laterRawTimestamp, 950);

  const timeSnapshot = report.snapshots.find((snapshot) => snapshot.id === 's-time-975');
  assert.equal(timeSnapshot.verdict, 'unsafe');
  assert.deepEqual(timeSnapshot.naive.visibleCommitIds, ['c2']);
  assert.deepEqual(timeSnapshot.safe.visibleCommitIds, []);
  assert.equal(timeSnapshot.incorrectVisibleRows.length, 1);
  const wrongRow = timeSnapshot.incorrectVisibleRows[0];
  assert.equal(wrongRow.rowId, 'orders:o-2');
  assert.equal(wrongRow.commitId, 'c2');
  assert.equal(wrongRow.value, 'bob-second');
  assert.ok(wrongRow.reasons.includes('corrected-after-snapshot'));
  assert.ok(
    timeSnapshot.orderViolations.some(
      (violation) => violation.type === 'visibility-order-violation' && violation.laterCommitId === 'c2',
    ),
  );
  assert.ok(timeSnapshot.recoveryActions.some((action) => action.code === 'INVALID_SNAPSHOT_RESULT'));
  assert.ok(report.recoveryActions.some((action) => action.code === 'CLOCK_SKEW_INVERSION'));

  const sequenceSnapshot = report.snapshots.find((snapshot) => snapshot.id === 's-seq-1');
  assert.deepEqual(sequenceSnapshot.naive.visibleCommitIds, ['c2']);
  assert.deepEqual(sequenceSnapshot.safe.visibleCommitIds, ['c1']);
  assert.equal(sequenceSnapshot.incorrectVisibleRows.length, 1);
  assert.equal(sequenceSnapshot.incorrectVisibleRows[0].rowId, 'orders:o-2');
  assert.ok(sequenceSnapshot.incorrectVisibleRows[0].reasons.includes('after-snapshot-sequence'));
  assert.ok(sequenceSnapshot.missingSafeRows.some((row) => row.rowId === 'orders:o-1'));
});

test('clock rollback: segment split, ambiguous reused timestamp and rollback recovery', async () => {
  const report = verifyDataset(await loadExample('clock-rollback.json'));

  const nodeB = report.clockModels.find((model) => model.node === 'node-b');
  assert.equal(nodeB.hasRollback, true);
  assert.equal(nodeB.rollbacks.length, 1);
  assert.equal(nodeB.rollbacks[0].backwardsBy, 210);
  assert.equal(nodeB.segments.length, 2);

  const c3 = report.commits.find((commit) => commit.id === 'c3');
  assert.ok(c3.flags.includes('clock-rollback-ambiguous'));
  assert.equal(c3.correction.ambiguous, true);
  assert.ok(c3.correction.lower <= 999);
  assert.ok(c3.correction.upper >= 1220);

  assert.equal(report.timestampConflicts.length, 1);
  assert.equal(report.timestampConflicts[0].timestamp, 1000);
  assert.deepEqual(report.timestampConflicts[0].commitIds, ['c1', 'c3']);

  const snapshot = report.snapshots.find((item) => item.id === 's-rollback-1010');
  assert.deepEqual(snapshot.naive.visibleCommitIds.sort(), ['c1', 'c2', 'c3']);
  assert.deepEqual(snapshot.safe.visibleCommitIds.sort(), ['c1', 'c2']);
  assert.equal(snapshot.incorrectVisibleRows.length, 1);
  assert.equal(snapshot.incorrectVisibleRows[0].rowId, 'rb:u3');
  assert.ok(snapshot.incorrectVisibleRows[0].reasons.includes('clock-rollback-ambiguous'));
  assert.ok(report.recoveryActions.some((action) => action.code === 'CLOCK_ROLLBACK_DETECTED' && action.target === 'node-b'));
  assert.ok(report.recoveryActions.some((action) => action.code === 'TIMESTAMP_CONFLICT'));

  const anchored = report.snapshots.find((item) => item.id === 's-rollback-seq3');
  assert.equal(anchored.verdict, 'safe');
  assert.deepEqual(anchored.safe.visibleCommitIds.sort(), ['c1', 'c2', 'c3']);
  assert.equal(anchored.incorrectVisibleRows.length, 0);
});

test('same timestamp conflict: sequence tie-break keeps only the truly earlier commit', async () => {
  const report = verifyDataset(await loadExample('same-timestamp.json'));

  assert.equal(report.timestampConflicts.length, 1);
  assert.equal(report.timestampConflicts[0].timestamp, 2000);
  assert.deepEqual(report.timestampConflicts[0].commitIds, ['c1', 'c2']);

  const snapshot = report.snapshots.find((item) => item.id === 's-tie-2025');
  assert.deepEqual(snapshot.naive.visibleCommitIds.sort(), ['c1', 'c2']);
  assert.deepEqual(snapshot.safe.visibleCommitIds, ['c1']);
  assert.equal(snapshot.incorrectVisibleRows.length, 1);
  assert.equal(snapshot.incorrectVisibleRows[0].rowId, 'st:b');
  assert.ok(snapshot.incorrectVisibleRows[0].reasons.includes('corrected-after-snapshot'));
  assert.ok(report.recoveryActions.some((action) => action.code === 'TIMESTAMP_CONFLICT'));

  const anchored = report.snapshots.find((item) => item.id === 's-tie-seq2');
  assert.equal(anchored.incorrectVisibleRows.length, 0);
  assert.deepEqual(anchored.safe.visibleCommitIds.sort(), ['c1', 'c2']);
});

test('replica delay: timestamp-visible commits are gated by applied replication position', async () => {
  const report = verifyDataset(await loadExample('replica-delay.json'));

  const lagging = report.snapshots.find((item) => item.id === 's-delay-b');
  assert.deepEqual(lagging.naive.visibleCommitIds.sort(), ['c1', 'c2', 'c3']);
  assert.deepEqual(lagging.safe.visibleCommitIds, ['c1']);
  assert.deepEqual(
    lagging.incorrectVisibleRows.map((row) => row.rowId).sort(),
    ['rd:u2', 'rd:u3'],
  );
  assert.ok(lagging.incorrectVisibleRows.every((row) => row.reasons.includes('replication-lag')));
  assert.ok(
    lagging.recoveryActions.some((action) => action.code === 'REPLICATION_LAG' && action.target === 'replica-b'),
  );

  const caughtUp = report.snapshots.find((item) => item.id === 's-delay-a');
  assert.deepEqual(caughtUp.safe.visibleCommitIds.sort(), ['c1', 'c2', 'c3']);
  assert.equal(caughtUp.incorrectVisibleRows.length, 0);
});

test('combined scenario aggregates all failure classes and row counts', async () => {
  const report = verifyDataset(await loadExample('scenario.json'));

  assert.equal(report.counts.snapshots, 4);
  assert.equal(report.counts.incorrectVisibleRows, 7);
  const codes = new Set(report.recoveryActions.map((action) => action.code));
  for (const code of [
    'OFFLINE_CLOCK_SAMPLES',
    'CLOCK_ROLLBACK_DETECTED',
    'CLOCK_SKEW_INVERSION',
    'TIMESTAMP_CONFLICT',
    'INVALID_SNAPSHOT_RESULT',
    'REPLICATION_LAG',
  ]) {
    assert.ok(codes.has(code), `expected recovery action code ${code}`);
  }

  const s3 = report.snapshots.find((snapshot) => snapshot.id === 'm-s3');
  assert.equal(s3.incorrectVisibleRows.length, 4);
  const reasons = s3.incorrectVisibleRows.flatMap((row) => row.reasons);
  assert.ok(reasons.includes('replication-lag'));
  assert.ok(reasons.includes('clock-rollback-ambiguous'));
  assert.ok(reasons.includes('corrected-after-snapshot'));

  const anchored = report.snapshots.find((snapshot) => snapshot.id === 'm-s4');
  assert.equal(anchored.verdict, 'safe');
  assert.equal(anchored.incorrectVisibleRows.length, 0);
  assert.deepEqual(anchored.safe.visibleCommitIds.sort(), ['m-c1', 'm-c2', 'm-c3', 'm-c4', 'm-c5']);
});

test('same-key inversion produces stale-winner row diff with safe value', () => {
  const dataset = makeDataset({
    nodes: [{ id: 'node-a', clockBoundMs: 0 }, { id: 'node-b', clockBoundMs: 0 }],
    clockSamples: [clockSample('node-a', 1000, 1000), clockSample('node-b', 900, 1000)],
    transactions: [
      { id: 't1', node: 'node-a', writes: [{ table: 'k', key: 'x', value: 'old' }] },
      { id: 't2', node: 'node-b', writes: [{ table: 'k', key: 'x', value: 'new' }] },
    ],
    commits: [
      { id: 'a', transactionId: 't1', node: 'node-a', timestamp: 1000, commitSeq: 1 },
      { id: 'b', transactionId: 't2', node: 'node-b', timestamp: 900, commitSeq: 2 },
    ],
    replication: {
      order: [
        { seq: 1, commitId: 'a' },
        { seq: 2, commitId: 'b' },
      ],
      replicas: [{ id: 'leader', lastSeq: 2 }],
    },
    snapshots: [{ id: 'q', timestamp: 1000, node: 'node-a', replica: 'leader', sequence: 2 }],
  });

  const report = verifyDataset(dataset);
  const snapshot = report.snapshots[0];
  assert.equal(snapshot.incorrectVisibleRows.length, 1);
  const wrong = snapshot.incorrectVisibleRows[0];
  assert.equal(wrong.issue, 'stale-winner');
  assert.equal(wrong.rowId, 'k:x');
  assert.equal(wrong.value, 'old');
  assert.equal(wrong.commitId, 'a');
  assert.equal(wrong.safeValue, 'new');
  assert.equal(wrong.safeCommitId, 'b');
  assert.ok(snapshot.missingSafeRows.some((row) => row.commitId === 'b' && row.value === 'new'));
});

test('overlapping corrected intervals are reported as ambiguous without rollback', () => {
  const dataset = makeDataset({
    nodes: [{ id: 'node-a', clockBoundMs: 10 }, { id: 'node-b', clockBoundMs: 10 }],
    clockSamples: [clockSample('node-a', 1000, 1000), clockSample('node-b', 1000, 1005)],
    transactions: [
      { id: 't1', node: 'node-a', writes: [{ table: 'c', key: 'p', value: 1 }] },
      { id: 't2', node: 'node-b', writes: [{ table: 'c', key: 'q', value: 2 }] },
    ],
    commits: [
      { id: 'a', transactionId: 't1', node: 'node-a', timestamp: 1000, commitSeq: 1 },
      { id: 'b', transactionId: 't2', node: 'node-b', timestamp: 1000, commitSeq: 2 },
    ],
    replication: { order: [{ seq: 1, commitId: 'a' }, { seq: 2, commitId: 'b' }] },
    snapshots: [{ id: 'q', timestamp: 1000, node: 'node-a' }],
  });

  const report = verifyDataset(dataset);
  assert.equal(report.ambiguousGroups.length, 1);
  assert.equal(report.ambiguousGroups[0].rollbackDriven, false);
  const snapshot = report.snapshots[0];
  assert.deepEqual(snapshot.safe.visibleCommitIds, []);
  assert.equal(snapshot.incorrectVisibleRows.length, 2);
  assert.ok(snapshot.incorrectVisibleRows.every((row) => row.reasons.includes('clock-interval-overlap')));
  assert.ok(snapshot.recoveryActions.some((action) => action.code === 'SNAPSHOT_TIME_AMBIGUITY'));
  assert.ok(report.recoveryActions.some((action) => action.code === 'CLOCK_INTERVAL_OVERLAP'));
});

test('missing clock samples for a node keeps identity correction and warns', () => {
  const dataset = makeDataset({
    commits: [
      { id: 'a', node: 'ghost-node', timestamp: 10, writes: [{ table: 'x', key: 'k', value: 1 }] },
    ],
    snapshots: [{ id: 'q', timestamp: 10 }],
  });
  const report = verifyDataset(dataset);
  assert.equal(report.commits[0].node, 'ghost-node');
  assert.equal(report.commits[0].correction.corrected, false);
  assert.ok(report.warnings.some((warning) => warning.includes('没有时钟样本')));
  assert.deepEqual(report.snapshots[0].safe.visibleCommitIds, ['a']);
});

test('invalid input throws ValidationError with issue list', () => {
  assert.throws(() => verifyDataset({ commits: [{ id: 'bad' }], snapshots: [] }), ValidationError);
  assert.throws(() => verifyDataset(null), /输入必须是单个 JSON 对象/);
});

test('dangling replication commit reference is rejected', () => {
  const dataset = makeDataset({
    commits: [{ id: 'a', timestamp: 1, writes: [] }],
    replication: { order: [{ seq: 1, commitId: 'ghost' }] },
    snapshots: [{ id: 'q', timestamp: 1 }],
  });
  assert.throws(
    () => verifyDataset(dataset),
    (error) =>
      error instanceof ValidationError &&
      error.issues.some((issue) => /引用了未知 commit/.test(issue)),
  );
});
