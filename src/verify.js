import { buildClockModels, correctTimestamp, intervalRelation } from './clock.js';
import { validateAndNormalize, rowKeyOf } from './model.js';

const SAFE_EPS = 1e-7;

function compareId(left, right) {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function verifiedComparator(left, right) {
  const seqLeft = left.authoritativeSeq ?? Number.MAX_SAFE_INTEGER;
  const seqRight = right.authoritativeSeq ?? Number.MAX_SAFE_INTEGER;
  if (seqLeft !== seqRight) return seqLeft - seqRight;
  if (left.correction.center !== right.correction.center) {
    return left.correction.center - right.correction.center;
  }
  if (left.timestamp !== right.timestamp) return left.timestamp - right.timestamp;
  return compareId(left.id, right.id);
}

function rowView(write, commit) {
  return {
    rowId: write.rowId ?? rowKeyOf(write),
    table: write.table,
    key: write.key,
    value: write.value,
    op: write.op,
    commitId: commit.id,
    transactionId: commit.transactionId,
    node: commit.node,
    commitTimestamp: commit.timestamp,
    authoritativeSeq: commit.authoritativeSeq,
  };
}

function buildRowList(commitsInApplyOrder) {
  const rowsByKey = new Map();
  for (const commit of commitsInApplyOrder) {
    for (const write of commit.writes) {
      rowsByKey.set(rowKeyOf(write), rowView(write, commit));
    }
  }
  return [...rowsByKey.values()];
}

function unionFind(size) {
  const parent = Array.from({ length: size }, (_, index) => index);
  const find = (index) => {
    while (parent[index] !== index) {
      parent[index] = parent[parent[index]];
      index = parent[index];
    }
    return index;
  };
  const union = (left, right) => {
    const rootLeft = find(left);
    const rootRight = find(right);
    if (rootLeft !== rootRight) parent[rootRight] = rootLeft;
  };
  return { find, union };
}

function isReplicatedOnReplica(commit, replica, snapshot, replication) {
  if (!replica) return true;
  const perReplica = replication.perReplica.get(replica);
  if (perReplica && perReplica.has(commit.id)) return true;
  const position = replication.positions.get(replica);
  if (!position) return true;
  const limit = snapshot.replicaSeq ?? position.lastSeq;
  if (limit == null || commit.authoritativeSeq == null) return true;
  return commit.authoritativeSeq <= limit;
}

function exclusionReasons(evaluation, anchorMode, snapshotCorrection) {
  const reasons = [];
  if (!evaluation.replicated) reasons.push('replication-lag');
  if (anchorMode && !evaluation.orderSafe) reasons.push('after-snapshot-sequence');
  if (!anchorMode && !evaluation.timeSafe) {
    if (evaluation.commit.correction.ambiguous) {
      reasons.push(evaluation.commit.correction.nodeRollback ? 'clock-rollback-ambiguous' : 'clock-interval-overlap');
    } else if (intervalRelation(evaluation.commit.correction, snapshotCorrection) === 'overlap') {
      reasons.push('clock-interval-overlap');
    } else {
      reasons.push('corrected-after-snapshot');
    }
  }
  return reasons;
}

function action(code, severity, targetType, target, message, recommended, snapshotId = null) {
  return { code, severity, targetType, target, message, recommended, snapshotId };
}

/**
 * Verify an offline dataset and compute the safe visible set for every snapshot.
 * Pure function: no network, no clock access, no wall-clock dependency.
 */
export function verifyDataset(input) {
  const data = validateAndNormalize(input);
  const clockModels = buildClockModels(data.clockSamples, data.nodes);
  const modelByNode = new Map(clockModels.map((model) => [model.node, model]));
  const warnings = [];

  const commits = data.commits.map((commit) => {
    const transaction = commit.transactionId ? data.transactionById.get(commit.transactionId) : null;
    const writes = commit.writes.length > 0 ? commit.writes : transaction?.writes ?? [];
    if (commit.transactionId && !transaction && commit.writes.length === 0) {
      warnings.push(`提交 ${commit.id} 引用的事务 ${commit.transactionId} 无写入记录`);
    }
    const model = commit.node ? modelByNode.get(commit.node) ?? null : null;
    if (commit.node && !model) warnings.push(`提交 ${commit.id} 的节点 ${commit.node} 没有时钟样本，时间戳未校正`);
    const correction = correctTimestamp(model, commit.node, commit.timestamp);
    const authoritativeSeq = commit.commitSeq ?? data.replication.seqByCommit.get(commit.id) ?? null;
    return { ...commit, writes, correction, authoritativeSeq, flags: [] };
  });
  const commitById = new Map(commits.map((commit) => [commit.id, commit]));

  const rawTimestampGroups = new Map();
  for (const commit of commits) {
    if (!rawTimestampGroups.has(commit.timestamp)) rawTimestampGroups.set(commit.timestamp, []);
    rawTimestampGroups.get(commit.timestamp).push(commit);
  }
  const timestampConflicts = [...rawTimestampGroups.entries()]
    .filter(([, group]) => group.length > 1)
    .sort(([left], [right]) => left - right)
    .map(([timestamp, group]) => ({
      timestamp,
      commitIds: group.map((commit) => commit.id).sort(compareId),
      resolution: 'authoritative-seq-then-id',
    }));
  const conflictingCommitIds = new Set(timestampConflicts.flatMap((group) => group.commitIds));
  for (const commit of commits) {
    if (conflictingCommitIds.has(commit.id)) commit.flags.push('same-raw-timestamp');
    if (!commit.correction.corrected) commit.flags.push('clock-unverified');
    if (commit.correction.ambiguous) {
      commit.flags.push(commit.correction.nodeRollback ? 'clock-rollback-ambiguous' : 'clock-interval-ambiguous');
    }
    if (commit.correction.reasons.includes('clock-extrapolated')) commit.flags.push('clock-extrapolated');
  }

  const rawDescending = [...commits]
    .sort((left, right) => right.timestamp - left.timestamp || compareId(left.id, right.id))
    .map((commit, index) => ({
      rank: index + 1,
      commitId: commit.id,
      node: commit.node,
      rawTimestamp: commit.timestamp,
      authoritativeSeq: commit.authoritativeSeq,
    }));

  const verifiedOrder = [...commits]
    .sort(verifiedComparator)
    .map((commit, index) => ({
      rank: index + 1,
      commitId: commit.id,
      node: commit.node,
      rawTimestamp: commit.timestamp,
      correctedCenter: round(commit.correction.center),
      correctedLower: round(commit.correction.lower),
      correctedUpper: round(commit.correction.upper),
      authoritativeSeq: commit.authoritativeSeq,
      ambiguous: commit.correction.ambiguous,
    }));

  const seqOrdered = [...commits]
    .filter((commit) => commit.authoritativeSeq != null)
    .sort((left, right) => left.authoritativeSeq - right.authoritativeSeq || compareId(left.id, right.id));
  const inversions = [];
  for (let i = 0; i < seqOrdered.length; i += 1) {
    for (let j = i + 1; j < seqOrdered.length; j += 1) {
      const earlier = seqOrdered[i];
      const later = seqOrdered[j];
      if (earlier.timestamp > later.timestamp) {
        inversions.push({
          type: 'raw-timestamp-inversion',
          earlierCommitId: earlier.id,
          laterCommitId: later.id,
          earlierSeq: earlier.authoritativeSeq,
          laterSeq: later.authoritativeSeq,
          earlierRawTimestamp: earlier.timestamp,
          laterRawTimestamp: later.timestamp,
          reason: '先提交事务的原始时间戳反而更大，节点时钟偏差造成时间戳倒序',
        });
      }
    }
  }

  const overlapUF = unionFind(commits.length);
  for (let i = 0; i < commits.length; i += 1) {
    for (let j = i + 1; j < commits.length; j += 1) {
      const relation = intervalRelation(commits[i].correction, commits[j].correction);
      if (relation === 'overlap') overlapUF.union(i, j);
    }
  }
  const overlapComponents = new Map();
  commits.forEach((commit, index) => {
    const root = overlapUF.find(index);
    if (!overlapComponents.has(root)) overlapComponents.set(root, []);
    overlapComponents.get(root).push(commit);
  });
  const ambiguousGroups = [...overlapComponents.values()]
    .filter((group) => group.length > 1)
    .map((group) => ({
      commitIds: group.map((commit) => commit.id).sort(compareId),
      rollbackDriven: group.some((commit) => commit.correction.nodeRollback),
      intervals: group.map((commit) => ({
        commitId: commit.id,
        lower: round(commit.correction.lower),
        upper: round(commit.correction.upper),
      })),
    }));

  const snapshotReports = data.snapshots.map((snapshot) =>
    evaluateSnapshot(snapshot, {
      commits,
      commitById,
      modelByNode,
      data,
      inversions,
      timestampConflicts,
    }),
  );

  const globalActions = buildGlobalActions({
    clockModels,
    inversions,
    timestampConflicts,
    ambiguousGroups,
    commits,
    warnings,
  });
  const snapshotActions = snapshotReports.flatMap((report) => report.recoveryActions);
  const recoveryActions = dedupeActions([...globalActions, ...snapshotActions]);
  snapshotReports.forEach((report) => {
    report.recoveryActions = recoveryActions.filter((candidate) => candidate.snapshotId === report.id);
  });

  const totalIncorrectRows = snapshotReports.reduce((sum, report) => sum + report.incorrectVisibleRows.length, 0);

  return {
    schemaVersion: '1.0.0',
    dataSource: 'offline-clock-samples',
    timeUnit: data.meta.timeUnit ?? 'ms',
    meta: data.meta,
    warnings,
    clockModels: clockModels.map((model) => ({
      node: model.node,
      sampleCount: model.sampleCount,
      clockBoundMs: model.clockBoundMs,
      uncertaintyMs: model.uncertaintyMs,
      segments: model.segments.map((segment) => ({
        segmentIndex: segment.segmentIndex,
        sampleCount: segment.sampleCount,
        slope: round(segment.slope, 6),
        intercept: round(segment.intercept, 6),
        residualMax: round(segment.residualMax, 6),
        localRange: [segment.localMin, segment.localMax],
        referenceRange: [segment.referenceMin, segment.referenceMax],
      })),
      rollbacks: model.rollbacks.map((rollback) => ({ ...rollback, backwardsBy: round(rollback.backwardsBy, 6) })),
      hasRollback: model.hasRollback,
    })),
    commits: commits.map((commit) => ({
      id: commit.id,
      transactionId: commit.transactionId,
      node: commit.node,
      timestamp: commit.timestamp,
      commitSeq: commit.commitSeq,
      authoritativeSeq: commit.authoritativeSeq,
      flags: commit.flags,
      correction: {
        raw: commit.correction.raw,
        center: round(commit.correction.center),
        lower: round(commit.correction.lower),
        upper: round(commit.correction.upper),
        corrected: commit.correction.corrected,
        ambiguous: commit.correction.ambiguous,
        nodeRollback: commit.correction.nodeRollback,
        reasons: commit.correction.reasons,
      },
      writes: commit.writes.map((write) => rowView(write, commit)),
    })),
    timestampDescending: rawDescending,
    verifiedOrder,
    inversions,
    timestampConflicts,
    ambiguousGroups,
    replication: {
      order: data.replication.order.map((entry) => ({ ...entry })),
      replicaPositions: [...data.replication.positions.entries()].map(([replica, position]) => ({
        replica,
        ...position,
      })),
    },
    snapshots: snapshotReports,
    recoveryActions,
    counts: {
      nodesWithSamples: clockModels.length,
      commits: commits.length,
      snapshots: snapshotReports.length,
      inversions: inversions.length,
      timestampConflicts: timestampConflicts.length,
      ambiguousGroups: ambiguousGroups.length,
      incorrectVisibleRows: totalIncorrectRows,
      recoveryActions: recoveryActions.length,
    },
  };
}

function round(value, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function evaluateSnapshot(snapshot, ctx) {
  const { commits, modelByNode, data, inversions, timestampConflicts } = ctx;
  const snapshotModel = snapshot.node ? modelByNode.get(snapshot.node) ?? null : null;
  const snapshotCorrection = correctTimestamp(snapshotModel, snapshot.node, snapshot.timestamp);
  const anchorMode = snapshot.sequence != null;

  const naiveVisibleCommits = commits
    .filter((commit) => commit.timestamp <= snapshot.timestamp)
    .sort((left, right) => right.timestamp - left.timestamp || compareId(left.id, right.id));
  const naiveIds = new Set(naiveVisibleCommits.map((commit) => commit.id));
  const naiveRows = buildRowList([...naiveVisibleCommits].sort((left, right) => left.timestamp - right.timestamp));
  const naiveRowByKey = new Map(naiveRows.map((row) => [row.rowId, row]));

  const evaluationByCommit = new Map();
  const safeVisibleCommits = commits.filter((commit) => {
    const replicated = isReplicatedOnReplica(commit, snapshot.replica, snapshot, data.replication);
    const timeSafe = commit.correction.upper <= snapshotCorrection.lower + SAFE_EPS;
    const orderSafe = !anchorMode || (commit.authoritativeSeq != null && commit.authoritativeSeq <= snapshot.sequence);
    evaluationByCommit.set(commit.id, { commit, replicated, timeSafe, orderSafe });
    return replicated && (anchorMode ? orderSafe : timeSafe);
  });
  const safeIds = new Set(safeVisibleCommits.map((commit) => commit.id));
  const safeOrdered = [...safeVisibleCommits].sort(verifiedComparator);
  const safeRows = buildRowList(safeOrdered);
  const safeRowByKey = new Map(safeRows.map((row) => [row.rowId, row]));

  const incorrectVisibleRows = [];
  for (const naiveRow of naiveRows) {
    const evaluation = evaluationByCommit.get(naiveRow.commitId);
    const safeRow = safeRowByKey.get(naiveRow.rowId);
    if (!safeIds.has(naiveRow.commitId)) {
      incorrectVisibleRows.push({
        ...naiveRow,
        issue: 'commit-not-safe',
        reasons: exclusionReasons(evaluation, anchorMode, snapshotCorrection),
        safeCommitId: safeRow?.commitId ?? null,
        safeValue: safeRow?.value ?? null,
      });
    } else if (safeRow && safeRow.commitId !== naiveRow.commitId) {
      incorrectVisibleRows.push({
        ...naiveRow,
        issue: 'stale-winner',
        reasons: ['ordering-inversion'],
        safeCommitId: safeRow.commitId,
        safeValue: safeRow.value,
      });
    }
  }

  const missingSafeRows = [];
  for (const safeRow of safeRows) {
    const naiveRow = naiveRowByKey.get(safeRow.rowId);
    if (!naiveRow) {
      missingSafeRows.push({ ...safeRow, reason: 'absent-from-naive-result' });
    } else if (naiveRow.commitId !== safeRow.commitId) {
      missingSafeRows.push({
        ...safeRow,
        reason: 'naive-winner-stale',
        naiveCommitId: naiveRow.commitId,
        naiveValue: naiveRow.value,
      });
    }
  }

  const orderViolations = [];
  for (const inversion of inversions) {
    const laterInNaive = naiveIds.has(inversion.laterCommitId);
    const earlierInNaive = naiveIds.has(inversion.earlierCommitId);
    if (laterInNaive && !earlierInNaive) {
      orderViolations.push({ ...inversion, type: 'visibility-order-violation' });
    } else if (laterInNaive && earlierInNaive) {
      orderViolations.push({ ...inversion, type: 'inverted-order-within-result' });
    }
  }

  const snapshotConflicts = timestampConflicts
    .filter((group) => group.commitIds.some((commitId) => naiveIds.has(commitId)))
    .map((group) => ({
      ...group,
      naiveMemberIds: group.commitIds.filter((commitId) => naiveIds.has(commitId)),
    }));

  const snapshotWarnings = [];
  if (snapshot.replica && !data.replication.positions.has(snapshot.replica)) {
    const hasPerReplica = data.replication.perReplica.has(snapshot.replica);
    if (!hasPerReplica) snapshotWarnings.push(`副本 ${snapshot.replica} 缺少复制位置信息，复制门控未生效`);
  }
  if (snapshot.node && !modelByNode.has(snapshot.node)) {
    snapshotWarnings.push(`快照节点 ${snapshot.node} 缺少时钟样本，快照时间戳按可信时间直接使用`);
  }

  const recoveryActions = buildSnapshotActions({
    snapshot,
    snapshotCorrection,
    incorrectVisibleRows,
    orderViolations,
    evaluationByCommit,
    data,
  });

  const verdict = incorrectVisibleRows.length > 0 || orderViolations.some((item) => item.type === 'visibility-order-violation')
    ? 'unsafe'
    : 'safe';

  return {
    id: snapshot.id,
    label: snapshot.label,
    node: snapshot.node,
    replica: snapshot.replica,
    sequence: snapshot.sequence,
    anchorMode,
    snapshotTimestamp: snapshot.timestamp,
    snapshotCorrection: {
      raw: snapshotCorrection.raw,
      center: round(snapshotCorrection.center),
      lower: round(snapshotCorrection.lower),
      upper: round(snapshotCorrection.upper),
      corrected: snapshotCorrection.corrected,
      ambiguous: snapshotCorrection.ambiguous,
      reasons: snapshotCorrection.reasons,
    },
    verdict,
    warnings: snapshotWarnings,
    naive: {
      semantics: '直接比较异构节点原始时间戳 commit.timestamp <= snapshot.timestamp',
      visibleCommitIds: naiveVisibleCommits.map((commit) => commit.id),
      rows: naiveRows,
      rowCount: naiveRows.length,
    },
    safe: {
      semantics: anchorMode
        ? '以 commit/replication 序列位置为锚，叠加副本已应用门控'
        : '提交校正时间区间上界 <= 快照校正区间下界（保守安全），叠加副本已应用门控',
      visibleCommitIds: safeOrdered.map((commit) => commit.id),
      rows: safeRows,
      rowCount: safeRows.length,
    },
    incorrectVisibleRows,
    missingSafeRows,
    orderViolations,
    conflicts: snapshotConflicts,
    recoveryActions,
  };
}

function buildSnapshotActions({ snapshot, incorrectVisibleRows, evaluationByCommit, data }) {
  const actions = [];
  if (incorrectVisibleRows.length > 0) {
    actions.push(
      action(
        'INVALID_SNAPSHOT_RESULT',
        'critical',
        'snapshot',
        snapshot.id,
        `快照 ${snapshot.id} 的朴素时间戳结果包含 ${incorrectVisibleRows.length} 个错误可见行，违反提交顺序或安全边界`,
        '丢弃该快照结果，改用校正时间区间/序列锚定的安全可见集合重新查询，并通知调用方重试',
        snapshot.id,
      ),
    );
  }

  const lagCommitIds = new Set();
  let lagReplica = null;
  for (const row of incorrectVisibleRows) {
    if (row.reasons.includes('replication-lag')) {
      lagCommitIds.add(row.commitId);
      lagReplica = snapshot.replica;
    }
  }
  if (lagCommitIds.size > 0 && snapshot.replica) {
    const position = data.replication.positions.get(snapshot.replica);
    actions.push(
      action(
        'REPLICATION_LAG',
        'high',
        'replica',
        snapshot.replica,
        `副本 ${snapshot.replica} 尚未应用提交 ${[...lagCommitIds].sort(compareId).join(', ')}` +
          (position?.lastSeq != null ? `（已应用到 seq=${position.lastSeq}）` : '') +
          (position?.lagMs != null ? `，延迟约 ${position.lagMs}ms` : ''),
        '将读请求路由到 leader 或已追平的副本，或等待复制追平后重试（read-after-write 一致性）',
        snapshot.id,
      ),
    );
  }

  const ambiguousCommitIds = new Set();
  for (const row of incorrectVisibleRows) {
    if (row.reasons.includes('clock-interval-overlap')) ambiguousCommitIds.add(row.commitId);
  }
  for (const evaluation of evaluationByCommit.values()) {
    if (!evaluation.timeSafe && evaluation.commit.correction.ambiguous && !evaluation.commit.correction.nodeRollback) {
      ambiguousCommitIds.add(evaluation.commit.id);
    }
  }
  if (ambiguousCommitIds.size > 0) {
    actions.push(
      action(
        'SNAPSHOT_TIME_AMBIGUITY',
        'medium',
        'snapshot',
        snapshot.id,
        `快照 ${snapshot.id} 与提交 ${[...ambiguousCommitIds].sort(compareId).join(', ')} 的校正时间区间重叠，无法仅凭时钟样本判定先后`,
        '使用 commit/replication 序列锚定快照位置，或在时钟校准并补充样本后重新取快照',
        snapshot.id,
      ),
    );
  }

  return actions;
}

function buildGlobalActions({ clockModels, inversions, timestampConflicts, ambiguousGroups, commits, warnings }) {
  const actions = [
    action(
      'OFFLINE_CLOCK_SAMPLES',
      'info',
      'dataset',
      'clock-samples',
      '所有时钟样本均为离线历史数据，结论来自样本拟合与不确定区间，不代表节点当前实时时钟状态',
      '上线前用实时 NTP/时钟同步校验替换离线样本，并持续采集时钟偏差',
    ),
  ];

  for (const model of clockModels) {
    for (const rollback of model.rollbacks) {
      actions.push(
        action(
          'CLOCK_ROLLBACK_DETECTED',
          'critical',
          'node',
          model.node,
          `节点 ${model.node} 检测到时钟回退：本地读数 ${rollback.previousLocal} -> ${rollback.rolledBackToLocal}，回退 ${round(rollback.backwardsBy)}ms（参考时间 ${rollback.atReference}）`,
          '冻结该节点时间戳裁决，切换可信时间源并步进校时；回退窗口内提交标记 suspect，由 leader 按提交/复制顺序重放校验',
        ),
      );
    }
  }

  for (const inversion of inversions) {
    actions.push(
      action(
        'CLOCK_SKEW_INVERSION',
        'high',
        'commit',
        `${inversion.earlierCommitId}->${inversion.laterCommitId}`,
        `提交 ${inversion.laterCommitId} 实际晚于 ${inversion.earlierCommitId}（seq ${inversion.earlierSeq}->${inversion.laterSeq}），但其原始时间戳 ${inversion.laterRawTimestamp} 小于先提交的 ${inversion.earlierCommitId} 的 ${inversion.earlierRawTimestamp}`,
        '可见顺序以 commit record / replication order 为准；用时钟样本校正时间戳，部署 Hybrid Logical Clock 或集中式时间戳 oracle，并校准节点时钟',
      ),
    );
  }

  for (const group of timestampConflicts) {
    actions.push(
      action(
        'TIMESTAMP_CONFLICT',
        'high',
        'timestamp',
        String(group.timestamp),
        `原始时间戳 ${group.timestamp} 被多个提交共用：${group.commitIds.join(', ')}`,
        '禁止仅凭原始时间戳排序；使用 commitSeq / replication seq 平局裁决，并核查相关节点时钟偏差或回退',
      ),
    );
  }

  for (const group of ambiguousGroups) {
    if (group.rollbackDriven) continue;
    actions.push(
      action(
        'CLOCK_INTERVAL_OVERLAP',
        'medium',
        'commits',
        group.commitIds.join(','),
        `提交 ${group.commitIds.join(', ')} 的校正时间区间重叠，并发先后无法由时钟样本唯一确定`,
        '用 commit/replication 序列或 HLC 逻辑分量确定全序，快照采用序列锚定',
      ),
    );
  }

  for (const warning of warnings) {
    actions.push(action('CLOCK_SAMPLES_MISSING', 'medium', 'dataset', 'clock-samples', warning, '为相关节点补充离线时钟样本后重新验证'));
  }

  return actions;
}

function dedupeActions(actions) {
  const seen = new Set();
  const result = [];
  for (const candidate of actions) {
    const key = `${candidate.code}|${candidate.target}|${candidate.snapshotId ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(candidate);
  }
  return result;
}
