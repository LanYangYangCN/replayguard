/**
 * 复现脚本：并发工具调用导致的**假阳性**（v0.1.0 的 RG013 → CONTAMINATED）。
 *
 * 场景：agent 用 Promise.all 并行发起两个互不依赖的工具调用。
 *   - search 慢（60ms）
 *   - fetch  快（5ms）
 *
 * 两次运行是**同一份代码**，行为完全一致 —— 只是完成顺序不同。
 * 录制时 fetch 先完成（seq=1 在 seq=0 前面落盘），回放时回放器按启动顺序
 * 同步匹配（search 先），于是形成一个纯粹的**调度抖动**。
 *
 * v0.1.0 的真实行为（本脚本在旧代码上跑出来的）：
 *   4 条发现 / 2 条 error / CONTAMINATED / UNTRUSTED / 覆盖 0/3 / 退出码 1
 *
 * v0.2.0 的真实行为：
 *   1 条 info / FAITHFUL / TRUSTED / 覆盖 3/3 / 退出码 0
 *
 * 运行：
 *   node examples/repro-concurrency.mjs
 */

import { Recorder, Replayer, judge, isReplayedStatus } from '../src/index.mjs';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function agent(rec) {
  await Promise.all([
    rec.tool('search', { q: 'replayguard' }, async () => {
      await delay(60);
      return { hits: 3 };
    }),
    rec.tool('fetch', { url: 'https://example.com/a' }, async () => {
      await delay(5);
      return { status: 200 };
    }),
  ]);
  return rec.tool('summarize', { hits: 3, status: 200 }, async () => 'ok');
}

// ---------- 录制 ----------

const recorder = new Recorder({ name: 'concurrent-agent', startedAt: '2026-12-12T00:00:00.000Z' });
await agent(recorder);
const traj = { header: recorder.header, items: recorder.finalize().chained };

console.log('=== 录制条目顺序（items 数组序 = 完成序）===');
for (const it of traj.items.filter((i) => i.t === 'e')) {
  console.log(`  seq=${it.seq}  ${it.kind}:${it.name}`);
}

// ---------- 回放 ----------

const replayer = new Replayer({ trajectory: traj, policy: 'collect' });
try {
  await agent(replayer);
} catch (err) {
  console.log('回放抛错：', err.message);
}
replayer.finalize();

console.log('\n=== 回放发现 ===');
for (const f of replayer.findings) {
  console.log(`  [${f.severity}] ${f.code} ${f.rule} — ${f.message}`);
}

const verdict = judge(replayer.findings, {
  coverage: {
    recorded: replayer.events.length,
    // 必须用 isReplayedStatus：并发步的状态是 'concurrent'，
    // 只认 'replayed' 会把并发步漏出覆盖数（v0.1.0 就是这么错的）。
    replayed: replayer.provenance.filter((p) => isReplayedStatus(p.status)).length,
  },
});

console.log('\n=== 结论 ===');
console.log('  verdict :', verdict.verdict);
console.log('  evidence:', verdict.evidence);
console.log('  summary :', verdict.summary);
console.log('  exitCode:', verdict.exitCode);

replayer.dispose();
recorder.dispose();
