function displayWidth(text) {
  let width = 0;
  for (const char of String(text)) {
    const code = char.codePointAt(0);
    width += code > 0x2e7f || (code >= 0x1100 && code <= 0x115f) || (code >= 0x2e80 && code <= 0xa4cf) ? 2 : 1;
  }
  return width;
}

function pad(text, width) {
  const value = String(text ?? '');
  const padding = Math.max(0, width - displayWidth(value));
  return value + ' '.repeat(padding);
}

function table(headers, rows) {
  const columns = headers.map((header, index) => {
    const cellWidth = Math.max(displayWidth(header), ...rows.map((row) => displayWidth(row[index] ?? '')));
    return { header, width: cellWidth };
  });
  const separator = columns.map((column) => '-'.repeat(column.width)).join(' | ');
  const headerLine = columns.map((column, index) => pad(headers[index], column.width)).join(' | ');
  const body = rows.map((row) => columns.map((column, index) => pad(row[index] ?? '', column.width)).join(' | '));
  return [headerLine, separator, ...body].join('\n');
}

function formatRow(row) {
  const key = row.table ? `${row.table}:${row.key}` : row.rowId;
  return `${key}=${JSON.stringify(row.value)}（commit=${row.commitId}）`;
}

const SEVERITY_TAG = { critical: '严重', high: '高', medium: '中', low: '低', info: '信息' };

export function formatReport(report) {
  const lines = [];
  const push = (line = '') => lines.push(line);

  push('数据库提交时间戳验证报告');
  push(`数据源：${report.dataSource}（所有时钟样本均为离线数据，无实时时钟访问）`);
  push(`时间单位：${report.timeUnit}；schema=${report.schemaVersion}`);
  push('='.repeat(72));

  push('');
  push('一、节点时钟模型（离线样本分段拟合）');
  if (report.clockModels.length === 0) {
    push('  （未提供 clockSamples，所有时间戳按原值直接比较）');
  }
  for (const model of report.clockModels) {
    push(`  节点 ${model.node}：样本 ${model.sampleCount} 条，段 ${model.segments.length} 个，回退 ${model.rollbacks.length} 次`);
    for (const segment of model.segments) {
      push(
        `    段#${segment.segmentIndex} n=${segment.sampleCount} ref=${segment.slope.toFixed(4)}*local+${segment.intercept.toFixed(2)} ` +
          `残差上限=${segment.residualMax}ms local范围=[${segment.localRange.join(', ')}]`,
      );
    }
    for (const rollback of model.rollbacks) {
      push(
        `    [回退] ref@${rollback.atReference}: local ${rollback.previousLocal} -> ${rollback.rolledBackToLocal} ` +
          `(后退 ${rollback.backwardsBy}ms)`,
      );
    }
  }

  push('');
  push('二、提交时间戳倒序（raw timestamp DESC，即朴素时间戳数据库看到的新旧顺序）');
  push(
    table(
      ['#', 'commit', 'node', 'rawTs', 'seq', '校正区间[lo,hi]', '标记'],
      report.timestampDescending.map((entry) => {
        const commit = report.commits.find((item) => item.id === entry.commitId);
        const correction = commit?.correction;
        return [
          entry.rank,
          entry.commitId,
          entry.node ?? '-',
          entry.rawTimestamp,
          entry.authoritativeSeq ?? '-',
          correction ? `[${correction.lower}, ${correction.upper}]` : '-',
          commit?.flags.join(',') ?? '',
        ];
      }),
    ),
  );

  push('');
  push('三、提交顺序校验（commit record / replication order 为权威顺序）');
  if (report.inversions.length === 0 && report.timestampConflicts.length === 0) {
    push('  未发现时间戳倒序或同时间戳冲突。');
  }
  for (const inversion of report.inversions) {
    push(
      `  [倒序] ${inversion.earlierCommitId}(seq=${inversion.earlierSeq}, raw=${inversion.earlierRawTimestamp}) ` +
        `先提交，却拥有更大时间戳；${inversion.laterCommitId}(seq=${inversion.laterSeq}, raw=${inversion.laterRawTimestamp}) 后提交但时间戳更早`,
    );
  }
  for (const conflict of report.timestampConflicts) {
    push(`  [同时间戳] ts=${conflict.timestamp} -> ${conflict.commitIds.join(', ')}；裁决=${conflict.resolution}`);
  }
  for (const group of report.ambiguousGroups) {
    push(
      `  [区间重叠${group.rollbackDriven ? '（回退导致）' : ''}] ${group.commitIds.join(', ')}: ` +
        group.intervals.map((item) => `${item.commitId}[${item.lower},${item.upper}]`).join(' '),
    );
  }

  push('');
  push('四、每次查询的安全可见集合');
  for (const snapshot of report.snapshots) {
    push('');
    push(
      `  快照 ${snapshot.id}${snapshot.label ? `（${snapshot.label}）` : ''}  结论=${snapshot.verdict.toUpperCase()}`,
    );
    push(
      `    原始 ts=${snapshot.snapshotTimestamp} @node=${snapshot.node ?? '-'} replica=${snapshot.replica ?? 'leader/未指定'} ` +
        `sequence=${snapshot.sequence ?? '-'} 模式=${snapshot.anchorMode ? '序列锚定' : '时间区间'}`,
    );
    push(
      `    快照校正区间=[${snapshot.snapshotCorrection.lower}, ${snapshot.snapshotCorrection.upper}]` +
        (snapshot.snapshotCorrection.ambiguous ? '（歧义）' : ''),
    );
    for (const warning of snapshot.warnings) push(`    [警告] ${warning}`);
    push(`    朴素时间戳可见提交: ${snapshot.naive.visibleCommitIds.join(', ') || '（空）'}`);
    push(`    安全可见提交:       ${snapshot.safe.visibleCommitIds.join(', ') || '（空）'}`);
    push(`    朴素结果行 (${snapshot.naive.rowCount}):`);
    if (snapshot.naive.rows.length === 0) push('      （无）');
    for (const row of snapshot.naive.rows) push(`      - ${formatRow(row)}`);
    push(`    安全结果行 (${snapshot.safe.rowCount}):`);
    if (snapshot.safe.rows.length === 0) push('      （无）');
    for (const row of snapshot.safe.rows) push(`      + ${formatRow(row)}`);

    push(`    错误可见行 (${snapshot.incorrectVisibleRows.length}):`);
    if (snapshot.incorrectVisibleRows.length === 0) push('      （无）');
    for (const row of snapshot.incorrectVisibleRows) {
      const details = [
        `问题=${row.issue}`,
        `原因=${row.reasons.join('|') || '-'}`,
        row.safeCommitId ? `安全归属=${row.safeCommitId}` : null,
        row.safeValue != null ? `安全值=${JSON.stringify(row.safeValue)}` : null,
      ].filter(Boolean);
      push(`      [错误] ${formatRow(row)} ${details.join(' ')}`);
    }
    push(`    缺失安全行 (${snapshot.missingSafeRows.length}):`);
    if (snapshot.missingSafeRows.length === 0) push('      （无）');
    for (const row of snapshot.missingSafeRows) {
      push(`      [缺失] ${formatRow(row)} 原因=${row.reason}`);
    }
    for (const violation of snapshot.orderViolations) {
      push(
        `    [顺序违规] ${violation.type}: ${violation.earlierCommitId} 应先于 ${violation.laterCommitId}，` +
          `但朴素结果${violation.type === 'visibility-order-violation' ? '只含后者' : '两者顺序倒置'}`,
      );
    }
    for (const conflict of snapshot.conflicts) {
      push(`    [冲突] 快照涉及同时间戳 ts=${conflict.timestamp}: ${conflict.commitIds.join(', ')}`);
    }
    if (snapshot.recoveryActions.length > 0) {
      push('    恢复动作:');
      for (const item of snapshot.recoveryActions) {
        push(`      -> [${SEVERITY_TAG[item.severity] ?? item.severity}/${item.code}] ${item.message}`);
        push(`         建议: ${item.recommended}`);
      }
    }
  }

  push('');
  push('五、恢复动作汇总');
  if (report.recoveryActions.length === 0) push('  无。');
  for (const item of report.recoveryActions) {
    push(`  - [${SEVERITY_TAG[item.severity] ?? item.severity}/${item.code}] ${item.target}: ${item.message}`);
    push(`      恢复: ${item.recommended}`);
  }

  push('');
  push('统计: ' + JSON.stringify(report.counts));
  push('说明: 本报告全部时钟样本为离线数据，验证基于样本拟合与保守区间，不进行任何实时时钟或网络访问。');
  return lines.join('\n');
}
