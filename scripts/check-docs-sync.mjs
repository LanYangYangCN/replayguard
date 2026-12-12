#!/usr/bin/env node
/**
 * 文档与实现的对账脚本。
 *
 * 为什么要有这个东西：README 里的数字、规则码、命令表会随代码演进而腐坏，
 * 而腐坏的文档比没有文档更糟 —— 它会让人**基于错误的前提**做决策。
 *
 * 这个脚本把 README 里那些「本可以自动查、不该靠人记」的部分逐条核对：
 *   1. 版本号三方一致（package.json / CLI 输出 / README 声明）
 *   2. 测试用例数：README 写的 == 实跑 `node --test` 的 TAP 汇总
 *   3. 回放规则码：README 规则码表 == 代码里的 FINDING_CODES
 *   4. 异常码：README 规则码表 == 代码里的 ERROR_CODES
 *   5. 审计规则码：README 里出现的码 ⊇ 代码里的 AUDIT_CODES（不能漏）
 *   6. 规则码互不冲突（回放 vs 审计 vs 异常）—— 这条是被真实踩出来的
 *   7. CLI 子命令：README 命令表 == cli.mjs 里的实际分支
 *   8. CLI 退出码：README 声明的 == 代码里实际用到的
 *   9. 源文件模块数：README 写的 == src/ 下实际文件数
 *  10. 公开导出数：README 写的 == 实跑 import 出来的导出名数量
 *
 * 退出码：0 = 全部对账通过，1 = 发现不一致。
 *
 * 设计上刻意不做的事：
 *   - 不做「包含」判断，一律严格相等 —— 否则「回退到旧值」也能骗过检查；
 *   - 不统计 README 里所有数字，只查明确加了标记的那几个 ——
 *     历史数字（比如「优化前 145 个用例」）不该被拉来对账，
 *     用 `<!-- sync-ignore:start -->` 包起来即可。
 *
 * v0.2.0 修掉的两个真 bug（都是这个脚本自己的）：
 *   - **问题列表被静默吞掉**：早期版本把「硬失败」和「软问题」分两个数组，
 *     但只打印前一个、只按前一个算退出码。后果是「README 里写了一个代码里
 *     根本不存在的规则码」这种错误**查得出来但看不见**，脚本还报「全部通过」。
 *     现在只有一个 problems 数组，全部打印、全部影响退出码。
 *   - **退出码只认字面量**：早期用 `process.exitCode = (\d+)` 匹配，
 *     而代码里大多数退出码是三元表达式 `cond ? 0 : 1` —— 一条都匹配不到。
 *     结果是「代码用到的退出码集合」被严重低估，对账形同虚设。
 */

import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const README = path.join(ROOT, 'README.md');

const readme = readFileSync(README, 'utf8');

/** 去掉 sync-ignore 区块（历史数字不该参与对账）。 */
function stripIgnored(text) {
  return text.replace(/<!--\s*sync-ignore:start\s*-->[\s\S]*?<!--\s*sync-ignore:end\s*-->/g, '');
}

const live = stripIgnored(readme);

/** 全部问题。打印和退出码都以它为准 —— 不允许有「查得出但看不见」的问题。 */
const problems = [];
const checks = [];

function problem(name, expected, actual, note = '') {
  problems.push({ name, expected: String(expected), actual: String(actual), note });
}

function check(name, expected, actual, note = '') {
  const ok = String(expected) === String(actual);
  checks.push({ name, ok, expected: String(expected), actual: String(actual), note });
  if (!ok) {
    problem(name, expected, actual, note);
  }
  return ok;
}

// ---------------------------------------------------------------- 版本号

const pkg = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const cliVersion = (() => {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'src', 'cli.mjs'), 'version'], {
    encoding: 'utf8',
    cwd: ROOT,
  });
  return String(r.stdout ?? '').trim();
})();

check('版本号 · CLI 输出 == package.json', pkg.version, cliVersion);
check(
  '版本号 · README 顶部声明 == package.json',
  pkg.version,
  (live.match(/v(\d+\.\d+\.\d+)/) ?? [])[1] ?? '（未找到）',
  'README 顶部应写明 vX.Y.Z',
);

// ---------------------------------------------------------------- 测试用例数

const testRun = spawnSync(process.execPath, ['--test'], {
  encoding: 'utf8',
  cwd: ROOT,
});
const tap = `${testRun.stdout ?? ''}${testRun.stderr ?? ''}`;
const realTestCount = (tap.match(/^# tests (\d+)$/m) ?? [])[1];
if (!realTestCount) {
  problem('测试用例数', '实跑 `node --test` 的 `# tests N`', '（没解析出来）');
} else {
  const claimed = [...live.matchAll(/\*\*(\d+)\*\* 个测试用例/g)].map((m) => m[1]);
  if (claimed.length === 0) {
    problem('测试用例数', 'README 里的 `**N** 个测试用例` 标记', '（未找到）');
  }
  for (const c of claimed) {
    check('测试用例数 · README 声明 == 实跑 TAP 汇总', realTestCount, c);
  }
}

// ---------------------------------------------------------------- 规则码

const { FINDING_CODES } = await import('../src/replayer.mjs');
const { AUDIT_CODES } = await import('../src/audit.mjs');
const { ERROR_CODES, STANDALONE_ERROR_CODES } = await import('../src/errors.mjs');

const rulesSection = (live.match(/##\s*规则码表([\s\S]*?)\n---/) ?? [])[1] ?? '';
const tableCodes = [...rulesSection.matchAll(/`?(RG\d{3})`?/g)].map((m) => m[1]);

const replayCodes = [...new Set(Object.values(FINDING_CODES))];
const auditCodes = [...new Set(Object.values(AUDIT_CODES))];
const errorCodes = [...new Set(Object.values(ERROR_CODES))];

// 规则码表里必须逐条列出全部回放规则码与异常码
for (const code of [...replayCodes, ...errorCodes]) {
  check(`规则码 · 规则码表包含 ${code}`, '有', tableCodes.includes(code) ? '有' : '缺');
}
// 规则码表里不能出现代码里没有的码（多写比漏写更危险）
const knownCodes = new Set([...replayCodes, ...auditCodes, ...errorCodes]);
for (const code of new Set(tableCodes)) {
  if (!knownCodes.has(code)) {
    problem('规则码 · 规则码表里的码在代码里不存在', code, '代码里没有这个码');
  }
}
// README 全文不能漏掉任何一条审计规则
const allReadmeCodes = new Set([...live.matchAll(/RG\d{3}/g)].map((m) => m[0]));
for (const code of auditCodes) {
  check(`规则码 · README 覆盖审计规则 ${code}`, '有', allReadmeCodes.has(code) ? '有' : '缺');
}
// 三套码之间的冲突检查。
//
// 注意方向：回放码与异常码**本来就该重合** ——
// 一个异常对象的 code 字段携带的就是「导致它的那条发现的码」
// （ReplayDivergenceError.code === 'RG010' === INPUT_DRIFT）。
// 所以这里检查的是**反方向**：每个异常码（除通用基类 RG000 外）
// 必须能在一个真实存在的发现码里找到对应，否则这个异常是在指空气。
const conflictReplayAudit = replayCodes.filter((c) => auditCodes.includes(c));
check('规则码 · 回放码与审计码不冲突', '无冲突', conflictReplayAudit.length === 0 ? '无冲突' : conflictReplayAudit.join(','));
const conflictAuditError = auditCodes.filter((c) => errorCodes.includes(c));
check('规则码 · 审计码与异常码不冲突', '无冲突', conflictAuditError.length === 0 ? '无冲突' : conflictAuditError.join(','));
const orphanErrorCodes = errorCodes.filter(
  (c) => !replayCodes.includes(c) && !STANDALONE_ERROR_CODES.includes(c),
);
check(
  '规则码 · 每个异常码都能对上一条发现码',
  '全部对得上',
  orphanErrorCodes.length === 0 ? '全部对得上' : orphanErrorCodes.join(','),
  '异常码要能指到真实的发现码，否则这个异常在指空气（通用基类与行为码除外）',
);

// ---------------------------------------------------------------- CLI

const cliSrc = readFileSync(path.join(ROOT, 'src', 'cli.mjs'), 'utf8');
const cliCommands = [...cliSrc.matchAll(/case '([a-z-]+)':/g)].map((m) => m[1]);
const cliSection = (live.match(/##\s*CLI 参考([\s\S]*?)\n---/) ?? [])[1] ?? '';
const docCommands = [
  ...new Set([...cliSection.matchAll(/^\|\s*`([a-z-]+)`\s*\|/gm)].map((m) => m[1])),
];
for (const cmd of cliCommands) {
  check(`CLI · README 命令表包含 ${cmd}`, '有', docCommands.includes(cmd) ? '有' : '缺');
}
for (const cmd of docCommands) {
  if (!cliCommands.includes(cmd)) {
    problem('CLI · README 命令表里的命令在 cli.mjs 里不存在', cmd, 'cli.mjs 里没有这个分支');
  }
}

// --- 退出码 ---
// 代码侧：抓整条 `process.exitCode = <表达式>;` 语句，把右值里出现的 0–3 全收下。
// 不能只匹配字面量 —— 代码里大多数退出码是 `cond ? 0 : 1` 这种三元表达式。
const usedExitCodes = new Set();
for (const m of cliSrc.matchAll(/process\.exitCode\s*=\s*([^;]+);/g)) {
  for (const d of m[1].matchAll(/\b([0-3])\b/g)) usedExitCodes.add(Number(d[1]));
}

// 文档侧：两处来源 ——
//   (a) 显式声明行「退出码：…」
//   (b) 命令表每一行的最后一列（每行的退出码语义）
const docExitCodes = new Set();
for (const m of cliSection.matchAll(/退出码[：:]\s*([^\n]*)/g)) {
  for (const d of m[1].matchAll(/\b([0-3])\b/g)) docExitCodes.add(Number(d[1]));
}
for (const row of cliSection.split('\n')) {
  const cells = row.split('|').map((s) => s.trim());
  if (cells.length < 4) continue;
  const last = cells[cells.length - 2] ?? '';
  if (!/^\d/.test(last)) continue;
  for (const d of last.matchAll(/\b([0-3])\b/g)) docExitCodes.add(Number(d[1]));
}
for (const code of [...usedExitCodes].sort()) {
  check(`CLI · README 声明退出码 ${code}`, '有', docExitCodes.has(code) ? '有' : '缺');
}

// ---------------------------------------------------------------- 模块与导出

const srcFiles = readdirSync(path.join(ROOT, 'src'), { withFileTypes: true })
  .filter((d) => d.isFile() && d.name.endsWith('.mjs'))
  .map((d) => d.name);
const moduleClaim = (live.match(/src\/ 下 \*\*(\d+)\*\* 个模块/) ?? [])[1];
if (!moduleClaim) {
  problem('模块数', 'README 里的 `src/ 下 **N** 个模块` 标记', '（未找到）');
} else {
  check('模块数 · README 声明 == src/ 实际文件数', srcFiles.length, moduleClaim);
}

const api = await import('../src/index.mjs');
const exportCount = Object.keys(api).length;
const exportClaim = (live.match(/公开导出 \*\*(\d+)\*\* 个/) ?? [])[1];
if (!exportClaim) {
  problem('导出数', 'README 里的 `公开导出 **N** 个` 标记', '（未找到）');
} else {
  check('导出数 · README 声明 == 实跑 import 的导出名数量', exportCount, exportClaim);
}

// ---------------------------------------------------------------- 输出

const failedChecks = checks.filter((c) => !c.ok);
console.log('replayguard · 文档与实现对账');
console.log(`  README：${path.relative(process.cwd(), README)}`);
console.log(`  检查项：${checks.length} 个，通过 ${checks.length - failedChecks.length}，失败 ${failedChecks.length}`);
console.log(`  问题数：${problems.length}（含无法比对的硬失败）`);
console.log('');

for (const p of problems) {
  console.log(`  ✗ ${p.name}：期望 ${p.expected}，实际 ${p.actual}${p.note ? `（${p.note}）` : ''}`);
}
if (problems.length === 0) {
  console.log('  ✓ 全部对账通过');
}

process.exitCode = problems.length === 0 ? 0 : 1;
