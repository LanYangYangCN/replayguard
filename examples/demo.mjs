/**
 * replayguard 离线演示 —— 一次跑完五种结论。
 *
 * 全程离线、零依赖、零 API 调用。运行：
 *   node examples/demo.mjs
 */

import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { Recorder } from '../src/recorder.mjs';
import { Replayer, isReplayedStatus } from '../src/replayer.mjs';
import { judge } from '../src/verdict.mjs';
import { diffTrajectories } from '../src/diff.mjs';
import { auditSource, auditTrajectory } from '../src/audit.mjs';
import { parseTrajectory, serializeTrajectory, verifyChain } from '../src/trajectory.mjs';
import { buildPlan, summarizePlan } from '../src/concurrency.mjs';
import { createAgent } from './fixtures/agent-kit.mjs';

// 被审计的示例源码：故意写得不干净，用来演示确定性审计能找到什么。
// 与 README 的「确定性审计」示例、examples/fixtures/sample-agent.mjs 是同一个文件。
const sampleAgentPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'sample-agent.mjs',
);

const line = (s = '') => console.log(s);
const head = (title) => {
  line();
  line('═'.repeat(72));
  line(`  ${title}`);
  line('═'.repeat(72));
};

function verdictOf(replayer) {
  const coverage = {
    recorded: replayer.events.length,
    // 用 isReplayedStatus 而不是 `status === 'replayed'`：
    // 并发步的状态是 'concurrent'，只认 'replayed' 会把并发步漏出覆盖数，
    // 让「明明全部回放出来了」显示成覆盖不全。
    replayed: replayer.provenance.filter((p) => isReplayedStatus(p.status)).length,
  };
  return judge(replayer.findings, { coverage });
}

function showVerdict(label, verdict) {
  line(`  ${label}`);
  line(`    结论 ${verdict.verdict}   证据 ${verdict.evidence}`);
  line(`    ${verdict.summary}`);
  for (const f of verdict.findings.slice(0, 4)) {
    line(`      · [${f.code}] ${f.rule} — ${f.message}`);
  }
  if (verdict.findings.length > 4) {
    line(`      · …另有 ${verdict.findings.length - 4} 条`);
  }
}

// ---------------------------------------------------------------- 录制

head('步骤 1 · 录制一次 agent 运行');

const recorder = new Recorder({ name: 'demo-run-1', meta: { purpose: 'replayguard demo' } });
const agent = createAgent();
const recorded = await agent(recorder);
recorder.dispose();
recorder.finalize();

const trajText = recorder.toJSONL();
const tmp = mkdtempSync(path.join(tmpdir(), 'replayguard-demo-'));
const trajPath = path.join(tmp, 'traj.jsonl');
writeFileSync(trajPath, trajText, 'utf8');

line(`  录制结果：${JSON.stringify(recorded)}`);
line(
  `  轨迹条目：${recorder.items.length} 个` +
    `（步骤 ${recorder.items.filter((i) => i.t === 'e').length} 个 · ` +
    `熵访问 ${recorder.items.filter((i) => i.t === 'x').length} 次）`,
);
line(`  轨迹文件：${trajPath}（${trajText.length} 字节）`);

// ---------------------------------------------------------------- 完整性

head('步骤 2 · 校验证据链');

const trajectory = parseTrajectory(readFileSync(trajPath, 'utf8'));
const integrity = verifyChain(trajectory.items, trajectory.header.hash);
line(`  哈希链：${integrity.ok ? '✓ 完整' : '✗ 断裂'}（校验 ${integrity.checked} 项）`);
line(`  链头：${integrity.headHash.slice(0, 24)}…`);

// ---------------------------------------------------------------- 五种结论

head('步骤 3 · 回放与判定');

// 3.1 完全一致
{
  const replayer = new Replayer({ trajectory });
  await createAgent()(replayer);
  replayer.finalize();
  showVerdict('3.1 同样的代码回放 →', verdictOf(replayer));
  replayer.dispose();
}

// 3.2 输入漂移（改了提示词）
{
  const replayer = new Replayer({ trajectory, policy: 'collect' });
  await createAgent({ promptVersion: 'v2' })(replayer);
  replayer.finalize();
  const verdict = verdictOf(replayer);
  showVerdict('3.2 改了提示词后回放 →', verdict);
  const fd = replayer.firstDivergence();
  if (fd) {
    line(`    首个偏离：第 ${fd.index + 1} 步 ${fd.kind}:${fd.name}（seq=${fd.seq}）`);
  }
  replayer.dispose();
}

// 3.3 步骤失配（录制里没有这一步）
{
  const replayer = new Replayer({ trajectory, policy: 'collect' });
  await createAgent({ callUnknownTool: true })(replayer);
  replayer.finalize();
  showVerdict('3.3 回放请求了录制里没有的步骤 →', verdictOf(replayer));
  replayer.dispose();
}

// 3.4 熵泄漏（多读了一次时钟）
{
  const replayer = new Replayer({ trajectory, policy: 'collect' });
  await createAgent({ extraClockReads: 1 })(replayer);
  replayer.finalize();
  showVerdict('3.4 回放期间多读了一次时钟 →', verdictOf(replayer));
  replayer.dispose();
}

// 3.5 记录被改
{
  const tampered = parseTrajectory(readFileSync(trajPath, 'utf8'));
  // 把第一个步骤事件的输出偷偷改掉
  const target = tampered.items.find((i) => i.t === 'e');
  target.output = { next: 'read_notes', plannedAt: 0, tampered: true };
  const replayer = new Replayer({ trajectory: tampered, policy: 'collect' });
  await createAgent()(replayer);
  replayer.finalize();
  showVerdict('3.5 手工改过轨迹后回放 →', verdictOf(replayer));
  replayer.dispose();
}

// ---------------------------------------------------------------- 并发
//
// 这一段是 v0.2.0 的核心。它演示的是「并发顺序抖动**不是**违规」：
// 两个工具调用的时间区间重叠 ⇒ 彼此没有因果关系 ⇒ 谁先谁后无所谓。
//
// 注意它需要**单独录一份**轨迹：并发步骤得出现在录制里，回放才有东西可比。

head('步骤 3.6 · 并发工具调用：顺序抖动不是违规');

{
  // 录制：两个并发工具，slow_tool 慢 → 完成顺序与启动顺序相反
  const concRecorder = new Recorder({ name: 'demo-concurrent' });
  await createAgent({ concurrentTools: true })(concRecorder);
  concRecorder.dispose();
  concRecorder.finalize();

  const concTrajectory = parseTrajectory(concRecorder.toJSONL());
  const concEvents = concTrajectory.items.filter((i) => i.t === 'e');
  const plan = buildPlan(concEvents);
  const summary = summarizePlan(plan);

  line(`  录制了 ${concEvents.length} 步，其中并发簇 ${summary.groups.length} 组`);
  for (const g of summary.groups) {
    // groups 里装的是 seq 数组，不是事件本身 —— 要回 bySeq 查。
    const label = g
      .map((seq) => {
        const e = plan.bySeq.get(seq);
        return e ? `${e.kind}:${e.name}` : `seq=${seq}`;
      })
      .join(' ‖ ');
    line(`    ‖ 并发组：${label}`);
  }

  // 回放：同样的代码，这次完成顺序与录制不同
  const replayer = new Replayer({ trajectory: concTrajectory, policy: 'collect' });
  await createAgent({ concurrentTools: true })(replayer);
  replayer.finalize();

  const verdict = verdictOf(replayer);
  line(`  回放结论：${verdict.verdict}（证据 ${verdict.evidence}）`);
  line(`  说明：${verdict.summary}`);
  for (const f of verdict.findings) {
    line(`      · [${f.code}] ${f.rule} — ${f.message}`);
  }
  line('  → v0.1.0 在这里会误报 STEP_ORDER_CHANGED / CONTAMINATED；');
  line('    v0.2.0 识别出这两次调用本来就没有因果关系，只记一条 info，不阻断。');
  replayer.dispose();
}

// ---------------------------------------------------------------- 差分

head('步骤 4 · 两条轨迹的差分（LCS 对齐）');

const recorder2 = new Recorder({ name: 'demo-run-2' });
await createAgent({ promptVersion: 'v2' })(recorder2);
recorder2.dispose();
recorder2.finalize();

const diff = diffTrajectories(trajectory, parseTrajectory(recorder2.toJSONL()));
line(
  `  相同 ${diff.counts.equal} · 变更 ${diff.counts.changed} · ` +
    `新增 ${diff.counts.added} · 移除 ${diff.counts.removed}`,
);
for (const op of diff.ops) {
  const ev = op.a ?? op.b;
  const mark = { equal: '=', changed: '~', added: '+', removed: '-' }[op.type];
  const note =
    op.type === 'changed'
      ? ` (${[op.detail.inputChanged && '输入', op.detail.outputChanged && '输出']
          .filter(Boolean)
          .join('+')}变了)`
      : '';
  line(`   ${mark}  ${ev.kind}:${ev.name}${note}`);
}

// ---------------------------------------------------------------- 审计

head('步骤 5 · 确定性审计');

const auditFindings = [
  ...auditTrajectory(trajectory),
  ...auditSource(readFileSync(sampleAgentPath, 'utf8'), { filename: 'sample-agent.mjs' }),
];

for (const f of auditFindings) {
  const mark = { error: '✗', warn: '⚠', info: '·' }[f.severity] ?? '·';
  const loc = f.details?.filename ? ` (${f.details.filename}:${f.details.line})` : '';
  line(`  ${mark} [${f.code}] ${f.rule}${loc}`);
  line(`      ${f.message}`);
}

// ---------------------------------------------------------------- 收尾

rmSync(tmp, { recursive: true, force: true });

head('小结');
line('  同样一份录制，五种跑法得到五种结论 —— 这正是 replayguard 的价值：');
line('    · 不再用"红/绿"一个信号，把"证据无效"和"行为变了"混为一谈；');
line('    · 回放结果本身可以被检验，而不是被相信；');
line('    · 全程离线、零依赖、零 API 成本。');
line();
