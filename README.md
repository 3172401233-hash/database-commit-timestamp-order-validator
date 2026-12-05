# database-commit-timestamp-order-validator

用 Node.js 24.16.0 离线核验分布式数据库的提交时间戳顺序：输入事务、提交记录、原始时间戳、复制顺序、快照和节点时钟样本，校正时钟偏差/回退，计算**每次快照查询的安全可见集合**，并输出**时间戳倒序、错误可见行和恢复动作**。

> **数据性质声明：本仓库使用的所有时钟样本（`clockSamples`）均为离线历史数据。** 工具不会连接 NTP、节点时钟或任何实时服务；所有结论都来自样本拟合、不确定区间和提交/复制顺序的保守推理，不代表节点当前的实时时钟状态。

## 背景

数据库用 commit timestamp 决定 MVCC 可见顺序，但各节点时钟存在偏差甚至回退：

- 先提交的事务落在快时钟节点，拿到较大时间戳；后提交的事务落在慢时钟节点，反而拿到更小时间戳（时间戳倒序）。
- 时钟回退后本地读数复用旧区间，新提交可能与历史提交**同一时间戳**，真实时间却相差很大。
- 副本复制延迟使“时间戳已满足 cutoff”的提交在服务副本上尚未应用。

直接比较异构节点的原始时间戳会让快照返回违反提交顺序的结果（后提交可见、先提交缺失，或读到旧值）。本工具把时钟样本建模为参考时间区间，并用 commit/replication 顺序作为权威全序，给出安全可见集合与处置建议。

## 环境与运行

- Node.js **v24.16.0**（`package.json` 声明 `engines.node >=24.16.0`），零第三方依赖，无需 `npm install`。

```bash
node --version          # v24.16.0
node --test             # 运行全部测试（21 个测试用例，全部通过）
npm test                # 等价于 node --test

# 文本报告（中文，含时间戳倒序 / 错误可见行 / 恢复动作）
node src/cli.js examples/scenario.json
node src/cli.js examples/concurrent-skew.json

# 机器可读 JSON
node src/cli.js examples/scenario.json --json
node src/cli.js examples/replica-delay.json --json --out /tmp/report.json

# CI 严格模式：存在错误可见行时退出码为 2
node src/cli.js examples/scenario.json --strict
```

也可以通过 npm 脚本运行各场景：`npm run demo:concurrent`、`npm run demo:rollback`、`npm run demo:tie`、`npm run demo:lag`。

## 输入格式

输入为单个 JSON 对象（见 `examples/`）：

| 字段 | 说明 |
| --- | --- |
| `nodes[]` | 节点配置：`id`、可选 `clockBoundMs`（节点时钟固有边界）、`uncertaintyMs` |
| `clockSamples[]` | **离线**时钟样本：`{ node, local, reference, uncertainty? }`。`local` 是节点时钟读数，`reference` 是同一时刻可信时间线读数（ms） |
| `transactions[]` | 事务：`{ id, node?, writes: [{ table, key, value, op? }] }` |
| `commits[]` | 提交记录：`{ id, transactionId?, node?, timestamp, commitSeq?, writes? }`。`timestamp` 是提交节点的**原始本地时间戳** |
| `replication.order[]` | 复制/提交权威顺序：`{ seq, commitId }`（也接受 `sequence`/`commit` 或数组形式）；条目可带 `replica` 表示按副本应用记录 |
| `replication.replicas[]` 或 `replication.replicaPositions` | 副本位置：`{ id, lastSeq, lagCommits?, lagMs? }` |
| `snapshots[]` | 查询快照：`{ id, label?, timestamp, node?, replica?, sequence?, replicaSeq? }`。`timestamp` 为快照原始读时间戳；`sequence` 为可选的日志位置锚点 |

最小示例：

```json
{
  "clockSamples": [
    { "node": "node-a", "local": 1000, "reference": 1000 },
    { "node": "node-b", "local": 950, "reference": 1050 }
  ],
  "commits": [
    { "id": "c1", "node": "node-a", "timestamp": 1000, "commitSeq": 1,
      "writes": [{ "table": "orders", "key": "o-1", "value": "first" }] },
    { "id": "c2", "node": "node-b", "timestamp": 950, "commitSeq": 2,
      "writes": [{ "table": "orders", "key": "o-2", "value": "second" }] }
  ],
  "replication": { "order": [{ "seq": 1, "commitId": "c1" }, { "seq": 2, "commitId": "c2" }] },
  "snapshots": [{ "id": "s1", "timestamp": 975, "node": "node-a" }]
}
```

校验失败会抛出 `ValidationError` 并列出全部问题（CLI 以退出码 1 输出）。

## 验证算法

1. **时钟分段建模**：按 `reference` 排序样本；当 `local` 下降而参考时间前进时判定**时钟回退**，在回退点切分 segment。每段做最小二乘 `reference = slope * local + intercept`，并记录残差上限与样本不确定度。
2. **时间戳校正为区间**：`corrected(localtime) = [lower, upper]`（可信时间线）。区间半宽包含拟合残差、样本 `uncertainty`、节点 `clockBoundMs`；样本范围外的时间戳按保守漂移外推并标记 `clock-extrapolated`。若回退使同一本地值落入多个 segment 的本地范围（时间戳复用），区间跨所有候选并标记 `clock-rollback-ambiguous`。
3. **权威顺序与冲突**：以 `commitSeq` → `replication.order seq` → 校正中心 → 原始时间戳 → id 得到验证全序；检测两类异常：
   - `inversions`：权威顺序中较早的提交原始时间戳反而更大（时钟偏差倒序）；
   - `timestampConflicts`：多个提交共用同一原始时间戳（含回退复用），按 `commitSeq/replication seq` 平局裁决；
   - `ambiguousGroups`：校正区间重叠、无法仅靠时钟定先后的并发组（回退导致的重叠单独标记）。
4. **快照安全可见集合**，支持两种锚定方式：
   - **时间区间模式**（默认）：提交安全可见当且仅当 `commit.upper <= snapshot.lower`（即使按最不利边界，提交也不晚于快照）且提交已在服务副本应用；区间重叠者保守排除。
   - **序列锚定模式**（`snapshot.sequence`）：`authoritativeSeq <= snapshot.sequence` 且通过副本应用门控；此时提交/复制顺序是权威，时钟校正用于揭露原始时间戳与顺序的矛盾。
   - **复制门控**：快照指定 `replica` 时，提交的权威 seq 必须 ≤ 该副本 `lastSeq`（或 `replicaSeq`），否则视为延迟复制、不安全可见。
5. **行级 diff**：按各自顺序对写入做 key 归并（`table:key` 或 `rowId`，后者覆盖前者）。输出 `incorrectVisibleRows`（朴素时间戳结果中不安全的行，区分 `commit-not-safe` 与同 key `stale-winner`，并附原因码）和 `missingSafeRows`（安全集合中有、朴素结果缺失或赢家过期的行）。
6. **恢复动作**：按发现生成带严重级别的动作码（见下表），去重后在快照级和全局汇总中输出。

| 动作码 | 触发条件 | 恢复建议要点 |
| --- | --- | --- |
| `OFFLINE_CLOCK_SAMPLES` |  always 信息项 | 离线样本不能代表实时时钟，上线前用 NTP 校验并持续采样 |
| `CLOCK_ROLLBACK_DETECTED` | 检测到本地读数回退 | 冻结该节点时间戳裁决、可信源步进校时、回退窗口提交按权威顺序重放 |
| `CLOCK_SKEW_INVERSION` | 原始时间戳与提交顺序严格倒置 | 以 commit/replication 顺序为准、校正时钟、引入 HLC 或时间戳 oracle |
| `TIMESTAMP_CONFLICT` | 同一原始时间戳被多提交共用 | 用 commitSeq/replication seq 平局裁决并核查时钟 |
| `CLOCK_INTERVAL_OVERLAP` | 非回退的校正区间重叠 | 序列/HLC 逻辑分量定全序，快照序列锚定 |
| `INVALID_SNAPSHOT_RESULT` | 快照存在错误可见行或顺序违规 | 丢弃朴素结果，用安全集合重查并通知调用方重试 |
| `REPLICATION_LAG` | 错误行因副本未应用而产生 | 路由到 leader/已追平副本或等待 catch-up |
| `SNAPSHOT_TIME_AMBIGUITY` | 快照与提交区间重叠 | 序列锚定快照或校准后重新取快照 |
| `CLOCK_SAMPLES_MISSING` | 节点/快照缺少时钟样本 | 补充离线样本后重新验证 |

行错误原因码：`corrected-after-snapshot`、`clock-interval-overlap`、`clock-rollback-ambiguous`、`replication-lag`、`after-snapshot-sequence`、`ordering-inversion`。

## 输出

- 文本报告（默认）依次包含：时钟模型与回退事件、**二、提交时间戳倒序**（raw timestamp DESC 表格 + 校正区间/标记）、顺序校验（倒序对、同戳冲突、区间重叠）、**四、每次查询的安全可见集合**（朴素/安全提交与行、**错误可见行**、缺失行、顺序违规、该快照恢复动作）、**五、恢复动作汇总**和统计。
- `--json` 输出完整报告对象，顶层关键字段：`clockModels`、`commits`、`timestampDescending`、`verifiedOrder`、`inversions`、`timestampConflicts`、`ambiguousGroups`、`replication`、`snapshots[]`（含 `naive`、`safe`、`incorrectVisibleRows`、`missingSafeRows`、`orderViolations`、`conflicts`、`recoveryActions`、`verdict`）、`recoveryActions`、`counts`、`dataSource: "offline-clock-samples"`。

## 场景与测试覆盖

| 场景 | 样例输入 | 测试 |
| --- | --- | --- |
| 并发提交 + 时钟偏差倒序（含时间区间/序列锚定两种快照） | `examples/concurrent-skew.json` | `test/verify.test.js` |
| 时钟回退 + 时间戳复用/同戳冲突 | `examples/clock-rollback.json`、`test/clock.test.js` | `test/verify.test.js`、`test/clock.test.js` |
| 同一时间戳冲突与 seq 裁决 | `examples/same-timestamp.json` | `test/verify.test.js` |
| 副本延迟门控（滞后副本 vs 追平副本） | `examples/replica-delay.json` | `test/verify.test.js` |
| 综合场景 + CLI/JSON/文件输出/坏输入 | `examples/scenario.json` | `test/verify.test.js`、`test/cli.test.js` |
| 同 key 过期赢家、区间重叠歧义、缺样本、非法输入 | 内联数据集 | `test/verify.test.js`、`test/clock.test.js` |

运行 `node --test` 会执行 `test/clock.test.js`、`test/verify.test.js`、`test/cli.test.js` 共 21 个用例（运行器另会加载 `test/helpers.js`），全部通过。

## 作为库使用

```js
import { readFile } from 'node:fs/promises';
import { verifyDataset } from './src/verify.js';

const input = JSON.parse(await readFile('examples/scenario.json', 'utf8'));
const report = verifyDataset(input);          // 纯函数：无网络、无时钟、无副作用
for (const snapshot of report.snapshots) {
  console.log(snapshot.id, snapshot.verdict, snapshot.safe.visibleCommitIds);
  console.log(snapshot.incorrectVisibleRows);
}
```

## 项目结构

```
src/clock.js     离线时钟样本分段拟合、回退检测、时间戳区间校正
src/model.js     输入校验与归一化、行键规则
src/verify.js    顺序/冲突分析、快照安全可见集合、行级 diff、恢复动作
src/report.js    中文文本报告与表格渲染
src/cli.js       命令行入口（--json/--out/--strict/--help）
examples/        四个聚焦场景 + 一个综合场景的离线输入
test/            node:test 测试与 helper
```

## 退出码

- `0`：报告生成成功（`--strict` 下若无错误可见行也是 0）。
- `1`：参数错误、输入文件不可读/JSON 非法或数据校验失败。
- `2`：`--strict` 且报告中存在错误可见行（可用于 CI 卡点）。
