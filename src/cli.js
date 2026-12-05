#!/usr/bin/env node

import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { verifyDataset } from './verify.js';
import { formatReport } from './report.js';
import { ValidationError } from './errors.js';

function parseArgs(argv) {
  const args = { json: false, strict: false, out: null, input: null, help: false };
  const positional = [];
  for (const arg of argv) {
    if (arg === '--json') args.json = true;
    else if (arg === '--strict') args.strict = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg === '--out') {
      args.out = '__NEXT__';
    } else if (args.out === '__NEXT__') {
      args.out = arg;
    } else if (arg.startsWith('--out=')) {
      args.out = arg.slice('--out='.length);
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数: ${arg}`);
    } else {
      positional.push(arg);
    }
  }
  if (positional.length > 1) throw new Error('只能指定一个输入 JSON 文件');
  args.input = positional[0] ?? null;
  if (args.out === '__NEXT__') args.out = null;
  return args;
}

function printHelp() {
  console.log(`用法: node src/cli.js <input.json> [--json] [--out <file>] [--strict]

读取包含 clockSamples / commits / replication / snapshots 的离线数据集，
输出时间戳倒序、每个快照的安全可见集合、错误可见行与恢复动作。

选项:
  --json        输出机器可读 JSON 报告
  --out <file>  将报告写入文件（默认输出到 stdout）
  --strict      发现错误可见行时以退出码 2 结束（用于 CI）
  -h, --help    显示本帮助

示例:
  node src/cli.js examples/scenario.json
  node src/cli.js examples/concurrent-skew.json --json`);
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`参数错误: ${error.message}`);
    printHelp();
    process.exitCode = 1;
    return;
  }
  if (args.help) {
    printHelp();
    return;
  }
  if (!args.input) {
    console.error('错误: 请提供输入 JSON 文件路径，例如 node src/cli.js examples/scenario.json');
    printHelp();
    process.exitCode = 1;
    return;
  }

  let input;
  try {
    const raw = await readFile(resolve(args.input), 'utf8');
    input = JSON.parse(raw);
  } catch (error) {
    console.error(`读取/解析输入失败: ${error.message}`);
    process.exitCode = 1;
    return;
  }

  let report;
  try {
    report = verifyDataset(input);
  } catch (error) {
    if (error instanceof ValidationError) {
      console.error(`输入校验失败: ${error.message}`);
      for (const issue of error.issues) console.error(`  - ${issue}`);
    } else {
      console.error(`验证失败: ${error.stack ?? error.message}`);
    }
    process.exitCode = 1;
    return;
  }

  const output = args.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatReport(report)}\n`;
  if (args.out) {
    await writeFile(resolve(args.out), output, 'utf8');
    console.log(`报告已写入 ${args.out}`);
  } else {
    process.stdout.write(output);
  }

  if (args.strict && report.counts.incorrectVisibleRows > 0) {
    process.exitCode = 2;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
