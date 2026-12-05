import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cliPath, examplesDir } from './helpers.js';

function runCli(args) {
  return execFileSync(process.execPath, [cliPath, ...args], { encoding: 'utf8' });
}

test('cli --json on combined scenario returns parseable verified report', () => {
  const output = runCli(['--json', join(examplesDir, 'scenario.json')]);
  const report = JSON.parse(output);
  assert.equal(report.dataSource, 'offline-clock-samples');
  assert.equal(report.snapshots.length, 4);
  assert.equal(report.counts.incorrectVisibleRows, 7);
  assert.ok(Array.isArray(report.recoveryActions));
});

test('cli default text output contains timestamp order, wrong rows and recovery actions', () => {
  const output = runCli([join(examplesDir, 'concurrent-skew.json')]);
  assert.match(output, /提交时间戳倒序/);
  assert.match(output, /错误可见行/);
  assert.match(output, /恢复动作/);
  assert.match(output, /所有时钟样本均为离线数据/);
  assert.match(output, /CLOCK_SKEW_INVERSION/);
  assert.match(output, /s-time-975/);
});

test('cli --out writes report file', () => {
  const outFile = join(tmpdir(), `ctv-report-${process.pid}.json`);
  runCli([join(examplesDir, 'replica-delay.json'), '--json', '--out', outFile]);
  const report = JSON.parse(readFileSync(outFile, 'utf8'));
  assert.equal(report.snapshots[0].id, 's-delay-b');
});

test('cli rejects malformed input with non-zero exit', () => {
  const badFile = join(tmpdir(), `ctv-bad-${process.pid}.json`);
  writeFileSync(badFile, JSON.stringify({ commits: [{ id: 'bad' }] }));
  assert.throws(
    () => execFileSync(process.execPath, [cliPath, badFile], { encoding: 'utf8' }),
    (error) => {
      assert.equal(error.status, 1);
      return String(error.stderr).includes('输入校验失败');
    },
  );
});

test('cli --help prints usage', () => {
  const output = runCli(['--help']);
  assert.match(output, /node src\/cli\.js/);
  assert.match(output, /--strict/);
});
