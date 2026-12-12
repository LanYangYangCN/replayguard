/**
 * 并发感知（v0.2.0 核心）的测试。
 *
 * 这一组测试守住的是本项目最重要的一条修正：
 * **并发步骤的完成顺序抖动，不该被当成"轨迹混杂"。**
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { Recorder } from '../src/recorder.mjs';
import { Replayer, FINDING_CODES, STEP_STATUS } from '../src/replayer.mjs';
import { buildPlan, hasInterval, intervalsOverlap, summarizePlan } from '../src/concurrency.mjs';
import { judge } from '../src/verdict.mjs';
import { diffTrajectories } from '../src/diff.mjs';

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** 手工造一个步骤事件（时间单位：纳秒）。 */
function ev(seq, name, t0, t1, extra = {}) {
  return {
    t: 'e',
    seq,
    kind: 'tool',
    name,
    ok: true,
    inputs: {},
    output: null,
    error: null,
    meta: {},
    t0,
    t1,
    parent: null,
    dependsOn: [],
    ...extra,
  };
}

/** 录一段轨迹并解析回 { header, items }。 */
async function recordTrajectory(run, options = {}) {
  const recorder = new Recorder({ name: 'test', ...options });
  try {
    await run(recorder);
  } finally {
    recorder.dispose();
  }
  recorder.finalize();
  const { parseTrajectory } = await import('../src/trajectory.mjs');
  return parseTrajectory(recorder.toJSONL());
}

describe('concurrency · 区间判定', () => {
  test('没有时间信息的事件不算有区间', () => {
    assert.equal(hasInterval({ seq: 0 }), false);
    assert.equal(hasInterval({ seq: 0, t0: 1, t1: null }), false);
    assert.equal(hasInterval({ seq: 0, t0: 1, t1: 2 }), true);
  });

  test('时间区间重叠才算并发，紧邻不算', () => {
    const a = ev(0, 'a', 0, 100);
    const b = ev(1, 'b', 50, 150);
    const c = ev(2, 'c', 100, 200);
    assert.equal(intervalsOverlap(a, b), true, '重叠 ⇒ 并发');
    assert.equal(intervalsOverlap(a, c), false, '紧邻（前一个结束=后一个开始）⇒ 不并发');
    assert.equal(intervalsOverlap(b, a), true, '重叠判定必须对称');
  });
});

describe('concurrency · 执行计划', () => {
  test('没有时序信息的轨迹降级为线性链（兼容 v1）', () => {
    const plan = buildPlan([ev(0, 'a'), ev(1, 'b')]);
    assert.equal(plan.mode, 'linear');
    assert.deepEqual(plan.order, [0, 1]);
    assert.deepEqual(plan.predecessors.get(1), [0]);
    assert.deepEqual(plan.groups, []);
  });

  test('有时间信息时走偏序路径', () => {
    const plan = buildPlan([ev(0, 'a', 0, 100), ev(1, 'b', 0, 10)]);
    assert.equal(plan.mode, 'partial-order');
  });

  test('时间重叠的两个步骤被判为并发', () => {
    const plan = buildPlan([ev(0, 'search', 0, 60_000_000), ev(1, 'fetch', 10_000, 5_000_000)]);
    assert.deepEqual([...plan.concurrent.get(0)], [1]);
    assert.deepEqual([...plan.concurrent.get(1)], [0]);
    assert.deepEqual(plan.groups, [[0, 1]]);
  });

  test('串行的两个步骤不并发，且后者以前者为前驱', () => {
    const plan = buildPlan([ev(0, 'a', 0, 1000), ev(1, 'b', 2000, 3000)]);
    assert.deepEqual(plan.groups, []);
    assert.deepEqual(plan.predecessors.get(1), [0]);
    assert.deepEqual(plan.predecessors.get(0), []);
  });

  test('规范序对完成顺序抖动免疫', () => {
    // 同一对并发步骤，数组序相反（谁先结束不同）—— 规范序必须一致
    const run1 = [ev(0, 'search', 0, 60_000_000), ev(1, 'fetch', 10_000, 5_000_000)];
    const run2 = [ev(1, 'fetch', 10_000, 5_000_000), ev(0, 'search', 0, 60_000_000)];
    assert.deepEqual(buildPlan(run1).order, buildPlan(run2).order);
  });

  test('嵌套父子关系被认成前驱', () => {
    const plan = buildPlan([
      ev(0, 'outer', 0, 1000, { parent: null }),
      ev(1, 'inner', 100, 200, { parent: 0 }),
    ]);
    assert.deepEqual(plan.predecessors.get(1), [0]);
    assert.deepEqual(plan.groups, [], '父子关系不是并发');
  });

  test('显式 dependsOn 被认成前驱', () => {
    const plan = buildPlan([
      ev(0, 'a', 0, 1000),
      ev(1, 'b', 0, 1000, { dependsOn: [0] }),
    ]);
    assert.deepEqual(plan.predecessors.get(1), [0]);
    assert.deepEqual(plan.groups, [], '显式声明的依赖不是并发');
  });

  test('前驱做极大元约简，不会退化成全连接', () => {
    // 三个串行步骤：中间的 b 覆盖 a，最后的 c 覆盖 b
    const plan = buildPlan([
      ev(0, 'a', 0, 10),
      ev(1, 'b', 20, 30),
      ev(2, 'c', 40, 50),
    ]);
    assert.deepEqual(plan.predecessors.get(1), [0]);
    assert.deepEqual(plan.predecessors.get(2), [1]);
  });

  test('摘要能报出并发对数量', () => {
    const plan = buildPlan([ev(0, 'a', 0, 100), ev(1, 'b', 0, 10), ev(2, 'c', 200, 300)]);
    const summary = summarizePlan(plan);
    assert.equal(summary.mode, 'partial-order');
    assert.equal(summary.steps, 3);
    assert.equal(summary.concurrentPairs, 1);
  });
});

describe('concurrency · 端到端：并发不再被误判', () => {
  test('并发工具调用的回放判为 FAITHFUL（v0.1.0 会误判 CONTAMINATED）', async () => {
    // 同一份代码：Promise.all 并行发起两个互不依赖的工具调用，
    // 后发起的那个先结束 —— 录制数组序因此是 [fetch, search]。
    const agent = async (rec) => {
      await Promise.all([
        rec.tool('search', { q: 'x' }, async () => {
          await delay(40);
          return { hits: 3 };
        }),
        rec.tool('fetch', { url: 'https://example.com/a' }, async () => {
          await delay(5);
          return { status: 200 };
        }),
      ]);
      return rec.tool('summarize', { hits: 3 }, async () => 'ok');
    };

    const trajectory = await recordTrajectory(agent);
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await agent(replayer);
    replayer.finalize();

    const rules = replayer.findings.map((f) => f.rule);
    assert.ok(!rules.includes('STEP_ORDER_CHANGED'), '并发重排不该报顺序错乱');
    assert.ok(!rules.includes('STEP_MISSING'), '并发不该报缺失步骤');
    assert.ok(
      replayer.findings.every((f) => f.severity !== 'error'),
      '并发场景不该有 error 级发现',
    );

    const verdict = judge(replayer.findings, {
      coverage: {
        recorded: replayer.events.length,
        replayed: replayer.provenance.filter((p) => p.status !== STEP_STATUS.MISSING).length,
      },
    });
    assert.equal(verdict.verdict, 'FAITHFUL');
    assert.equal(verdict.evidence, 'TRUSTED');
    assert.equal(verdict.exitCode, 0);
    replayer.dispose();
  });

  test('并发重排被降级成 info 级提示，不影响结论', async () => {
    const agent = async (rec) => {
      await Promise.all([
        rec.tool('alpha', { i: 1 }, async () => {
          await delay(30);
          return 'a';
        }),
        rec.tool('beta', { i: 2 }, async () => {
          await delay(1);
          return 'b';
        }),
      ]);
    };

    const trajectory = await recordTrajectory(agent);
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await agent(replayer);
    replayer.finalize();

    const concurrent = replayer.findings.find((f) => f.code === FINDING_CODES.CONCURRENT_REORDER);
    assert.ok(concurrent, '应当记录一条并发重排提示');
    assert.equal(concurrent.severity, 'info');
    replayer.dispose();
  });

  test('真正的依赖顺序被破坏时，仍然报 RG013（不能因为并发而放松）', async () => {
    // 录制：a 先完成，b 后完成，两者时间不重叠 —— 有因果关系
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.tool('alpha', { i: 1 }, async () => {
        await delay(1);
        return 'a';
      });
      await rec.tool('beta', { i: 2 }, async () => {
        await delay(1);
        return 'b';
      });
    });

    // 回放：故意反序
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await replayer.tool('beta', { i: 2 }, async () => 'b');
    await replayer.tool('alpha', { i: 1 }, async () => 'a');
    replayer.finalize();

    const codes = replayer.findings.map((f) => f.code);
    assert.ok(codes.includes(FINDING_CODES.STEP_ORDER), '真依赖被破坏必须报 RG013');
    replayer.dispose();
  });

  test('并发场景下熵账本不错位', async () => {
    // 两个并发步骤各自在 thunk 内部读一次时钟。
    // v0.1.0 的"连续跳过"会让账本串位，回放会误报"熵源换了位置"。
    const agent = async (rec) => {
      await Promise.all([
        rec.tool('slow', { i: 1 }, async () => {
          await delay(30);
          return Date.now();
        }),
        rec.tool('fast', { i: 2 }, async () => {
          await delay(2);
          return Date.now();
        }),
      ]);
    };

    const trajectory = await recordTrajectory(agent);
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await agent(replayer);
    replayer.finalize();

    const entropyRules = replayer.findings
      .map((f) => f.rule)
      .filter((r) => r && r.startsWith('ENTROPY_'));
    assert.deepEqual(entropyRules, [], '并发不该产生熵账本错位');
    replayer.dispose();
  });
});

describe('concurrency · 差分稳定性', () => {
  test('完成顺序翻转的两份轨迹，差分结果仍然一致', async () => {
    const make = async (slowMs, fastMs) => {
      const recorder = new Recorder({ name: 'agent', startedAt: '2026-01-01T00:00:00.000Z' });
      await Promise.all([
        recorder.tool('search', { q: 'x' }, async () => {
          await delay(slowMs);
          return { hits: 3 };
        }),
        recorder.tool('fetch', { url: 'u' }, async () => {
          await delay(fastMs);
          return { status: 200 };
        }),
      ]);
      recorder.dispose();
      recorder.finalize();
      const { parseTrajectory } = await import('../src/trajectory.mjs');
      return parseTrajectory(recorder.toJSONL());
    };

    // 第一次 fetch 先结束，第二次 search 先结束 —— 数组序相反
    const a = await make(40, 1);
    const b = await make(1, 40);

    const diff = diffTrajectories(a, b);
    assert.equal(diff.identical, true, '完成顺序抖动不该被报成差异');
    assert.equal(diff.counts.changed, 0);
    assert.equal(diff.counts.added, 0);
    assert.equal(diff.counts.removed, 0);
    assert.equal(diff.concurrency.a.concurrentPairs, 1);
  });
});
