import { ValidationError } from './errors.js';

const isFiniteNumber = (value) => typeof value === 'number' && Number.isFinite(value);

export function rowKeyOf(row) {
  if (row == null) return 'row:unknown';
  if (row.rowId != null) return String(row.rowId);
  const table = row.table ?? 'table';
  const key = row.key ?? row.id ?? JSON.stringify(row.value ?? null);
  return `${table}:${key}`;
}

function normalizeWrite(raw, index, owner) {
  if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new ValidationError(`事务 ${owner} 的第 ${index + 1} 条写入不是对象`, [`transactions.${owner}.writes[${index}]`]);
  }
  return {
    rowId: raw.rowId != null ? String(raw.rowId) : null,
    table: raw.table ?? null,
    key: raw.key ?? raw.id ?? null,
    value: raw.value ?? null,
    op: raw.op ?? 'upsert',
  };
}

/**
 * Validate the offline dataset and return a normalized structure.
 * All clock samples are treated as offline historical data; no live clock is
 * contacted.
 */
export function validateAndNormalize(input) {
  const issues = [];
  if (input == null || typeof input !== 'object' || Array.isArray(input)) {
    throw new ValidationError('输入必须是单个 JSON 对象', ['root']);
  }

  const meta = input.meta && typeof input.meta === 'object' ? { ...input.meta } : {};

  const nodes = [];
  if (input.nodes != null) {
    if (!Array.isArray(input.nodes)) issues.push('nodes 必须是数组');
    else {
      input.nodes.forEach((node, index) => {
        if (!node || typeof node !== 'object' || typeof node.id !== 'string') {
          issues.push(`nodes[${index}] 缺少字符串 id`);
          return;
        }
        nodes.push({
          id: node.id,
          role: node.role ?? null,
          clockBoundMs: isFiniteNumber(node.clockBoundMs) ? node.clockBoundMs : 0,
          uncertaintyMs: isFiniteNumber(node.uncertaintyMs) ? node.uncertaintyMs : 0,
        });
      });
    }
  }

  const clockSamples = [];
  if (input.clockSamples != null) {
    if (!Array.isArray(input.clockSamples)) issues.push('clockSamples 必须是数组');
    else {
      input.clockSamples.forEach((sample, index) => {
        const path = `clockSamples[${index}]`;
        if (!sample || typeof sample !== 'object') {
          issues.push(`${path} 不是对象`);
          return;
        }
        if (typeof sample.node !== 'string') issues.push(`${path}.node 必须是字符串`);
        if (!isFiniteNumber(sample.local)) issues.push(`${path}.local 必须是有限数字`);
        if (!isFiniteNumber(sample.reference)) issues.push(`${path}.reference 必须是有限数字`);
        clockSamples.push({
          node: sample.node,
          local: sample.local,
          reference: sample.reference,
          uncertainty: isFiniteNumber(sample.uncertainty) ? sample.uncertainty : 0,
        });
      });
    }
  }

  const transactions = [];
  const transactionById = new Map();
  if (input.transactions != null) {
    if (!Array.isArray(input.transactions)) issues.push('transactions 必须是数组');
    else {
      input.transactions.forEach((txn, index) => {
        const path = `transactions[${index}]`;
        if (!txn || typeof txn !== 'object' || typeof txn.id !== 'string') {
          issues.push(`${path}.id 必须是字符串`);
          return;
        }
        if (transactionById.has(txn.id)) issues.push(`transaction id 重复: ${txn.id}`);
        const writes = Array.isArray(txn.writes)
          ? txn.writes.map((write, writeIndex) => normalizeWrite(write, writeIndex, txn.id))
          : [];
        const normalized = { id: txn.id, node: typeof txn.node === 'string' ? txn.node : null, writes };
        transactions.push(normalized);
        transactionById.set(txn.id, normalized);
      });
    }
  }

  const commits = [];
  const commitIds = new Set();
  if (!Array.isArray(input.commits)) {
    issues.push('commits 必须是数组');
  } else {
    input.commits.forEach((commit, index) => {
      const path = `commits[${index}]`;
      if (!commit || typeof commit !== 'object') {
        issues.push(`${path} 不是对象`);
        return;
      }
      if (typeof commit.id !== 'string' || commit.id.length === 0) issues.push(`${path}.id 必须是非空字符串`);
      if (!isFiniteNumber(commit.timestamp)) issues.push(`${path}.timestamp 必须是有限数字`);
      if (commit.transactionId != null && !transactionById.has(commit.transactionId)) {
        issues.push(`${path}.transactionId=${commit.transactionId} 在 transactions 中不存在`);
      }
      if (commit.id && commitIds.has(commit.id)) issues.push(`commit id 重复: ${commit.id}`);
      commitIds.add(commit.id);
      const writes = Array.isArray(commit.writes)
        ? commit.writes.map((write, writeIndex) => normalizeWrite(write, writeIndex, commit.id ?? `commits[${index}]`))
        : [];
      commits.push({
        id: commit.id,
        transactionId: typeof commit.transactionId === 'string' ? commit.transactionId : null,
        node: typeof commit.node === 'string' ? commit.node : null,
        timestamp: commit.timestamp,
        commitSeq: isFiniteNumber(commit.commitSeq) ? commit.commitSeq : null,
        writes,
      });
    });
  }

  const replication = {
    order: [],
    seqByCommit: new Map(),
    positions: new Map(),
    perReplica: new Map(),
  };
  if (input.replication != null) {
    if (typeof input.replication !== 'object' || Array.isArray(input.replication)) {
      issues.push('replication 必须是对象');
    } else {
      const rawOrder = input.replication.order;
      if (rawOrder != null) {
        if (!Array.isArray(rawOrder)) issues.push('replication.order 必须是数组');
        else {
          rawOrder.forEach((entry, index) => {
            const path = `replication.order[${index}]`;
            let seq;
            let commitId;
            let replica = null;
            if (Array.isArray(entry)) {
              [seq, commitId, replica = null] = entry;
            } else if (entry && typeof entry === 'object') {
              seq = entry.seq ?? entry.sequence ?? entry.logSeq;
              commitId = entry.commitId ?? entry.commit ?? entry.id;
              replica = entry.replica ?? entry.replicaId ?? null;
            }
            if (!isFiniteNumber(seq)) seq = index + 1;
            if (typeof commitId !== 'string') issues.push(`${path}.commitId 必须是字符串`);
            if (commitId && !commitIds.has(commitId)) issues.push(`${path} 引用了未知 commit: ${commitId}`);
            const normalizedEntry = { seq, commitId: commitId ?? null, replica };
            replication.order.push(normalizedEntry);
            if (replica) {
              if (!replication.perReplica.has(replica)) replication.perReplica.set(replica, new Map());
              replication.perReplica.get(replica).set(commitId, seq);
            } else if (commitId && !replication.seqByCommit.has(commitId)) {
              replication.seqByCommit.set(commitId, seq);
            }
          });
        }
      }

      const rawReplicas = input.replication.replicas;
      const rawPositions = input.replication.replicaPositions;
      if (Array.isArray(rawReplicas)) {
        rawReplicas.forEach((replica, index) => {
          if (!replica || typeof replica !== 'object' || typeof replica.id !== 'string') {
            issues.push(`replication.replicas[${index}].id 必须是字符串`);
            return;
          }
          replication.positions.set(replica.id, {
            lastSeq: isFiniteNumber(replica.lastSeq) ? replica.lastSeq : null,
            lagCommits: isFiniteNumber(replica.lagCommits) ? replica.lagCommits : null,
            lagMs: isFiniteNumber(replica.lagMs) ? replica.lagMs : null,
          });
        });
      }
      if (rawPositions && typeof rawPositions === 'object' && !Array.isArray(rawPositions)) {
        for (const [replicaId, position] of Object.entries(rawPositions)) {
          if (position && typeof position === 'object') {
            replication.positions.set(replicaId, {
              lastSeq: isFiniteNumber(position.lastSeq) ? position.lastSeq : null,
              lagCommits: isFiniteNumber(position.lagCommits) ? position.lagCommits : null,
              lagMs: isFiniteNumber(position.lagMs) ? position.lagMs : null,
            });
          }
        }
      }
    }
  }

  const snapshots = [];
  if (input.snapshots != null) {
    if (!Array.isArray(input.snapshots)) issues.push('snapshots 必须是数组');
    else {
      input.snapshots.forEach((snapshot, index) => {
        const path = `snapshots[${index}]`;
        if (!snapshot || typeof snapshot !== 'object') {
          issues.push(`${path} 不是对象`);
          return;
        }
        if (typeof snapshot.id !== 'string' || snapshot.id.length === 0) issues.push(`${path}.id 必须是非空字符串`);
        if (!isFiniteNumber(snapshot.timestamp)) issues.push(`${path}.timestamp 必须是有限数字`);
        snapshots.push({
          id: snapshot.id,
          label: typeof snapshot.label === 'string' ? snapshot.label : null,
          timestamp: snapshot.timestamp,
          node: typeof snapshot.node === 'string' ? snapshot.node : null,
          replica: typeof snapshot.replica === 'string' ? snapshot.replica : null,
          sequence: isFiniteNumber(snapshot.sequence) ? snapshot.sequence : null,
          replicaSeq: isFiniteNumber(snapshot.replicaSeq) ? snapshot.replicaSeq : null,
        });
      });
    }
  }

  if (issues.length > 0) {
    throw new ValidationError(`输入数据校验失败（${issues.length} 个问题）`, issues);
  }

  return { meta, nodes, clockSamples, transactions, transactionById, commits, replication, snapshots };
}
