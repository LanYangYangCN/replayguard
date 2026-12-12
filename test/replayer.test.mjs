import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { Recorder } from '../src/recorder.mjs';
import { Replayer, STEP_STATUS, FINDING_CODES } from '../src/replayer.mjs';
import { ReplayDivergenceError, ReplayMissingStepError, ReplayRecordedError } from '../src/errors.mjs';

/** 录一段轨迹，然后把它交回给回放器。 */
async function recordTrajectory(run, options = {}) {
  const recorder = new Recorder({ name: 'test' });
  try {
    await run(recorder);
  } finally {
    recorder.dispose();
  }
  recorder.finalize();
  const text = recorder.toJSONL();
  const { parseTrajectory } = await import('../src/trajectory.mjs');
  return parseTrajectory(text);
}

function rulesOf(replayer) {
  return replayer.findings.map((f) => f.rule);
}

function codesOf(replayer) {
  return replayer.findings.map((f) => f.code);
}

describe('Replayer · 保真回放', () => {
  test('输入一致时没有任何发现', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('plan', { q: 'a' }, async () => ({ r: 1 }));
    });

    const replayer = new Replayer({ trajectory });
    const out = await replayer.llm('plan', { q: 'a' }, async () => {
      throw new Error('不应该被执行');
    });
    replayer.finalize();

    assert.deepEqual(replayer.findings, []);
    assert.equal(out.r, 1);
    assert.equal(replayer.provenance[0].status, STEP_STATUS.REPLAYED);
    replayer.dispose();
  });

  test('回放时 thunk 绝不会被执行', async () => {
    let called = false;
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.tool('danger', { path: '/etc/passwd' }, async () => 'safe');
    });

    const replayer = new Replayer({ trajectory });
    const out = await replayer.tool(
      'danger',
      { path: '/etc/passwd' },
      async () => {
        called = true;
        return '真实副作用';
      },
    );
    replayer.finalize();

    assert.equal(called, false, 'thunk 不应该在回放中被执行');
    assert.equal(out, 'safe');
    replayer.dispose();
  });

  test('输出取自录制内容', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('x', {}, async () => ({ value: 7 }));
    });
    const replayer = new Replayer({ trajectory });
    const out = await replayer.llm('x', {}, async () => ({ value: 999 }));
    replayer.finalize();
    assert.deepEqual(out, { value: 7 });
    replayer.dispose();
  });
});

describe('Replayer · 输入漂移', () => {
  test('输入变化被报为 RG010', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('plan', { prompt: 'v1' }, async () => ({ r: 1 }));
    });

    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await replayer.llm('plan', { prompt: 'v2' }, async () => ({ r: 2 }));
    replayer.finalize();

    assert.ok(codesOf(replayer).includes(FINDING_CODES.INPUT_DRIFT));
    const finding = replayer.findings.find((f) => f.code === FINDING_CODES.INPUT_DRIFT);
    assert.notEqual(finding.details.recordedInputHash, finding.details.actualInputHash);
    replayer.dispose();
  });

  test('漂移时仍返回录制输出，便于比对整条轨迹', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('plan', { prompt: 'v1' }, async () => ({ r: 1 }));
    });
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    const out = await replayer.llm('plan', { prompt: 'v2' }, async () => ({ r: 2 }));
    replayer.finalize();
    assert.deepEqual(out, { r: 1 }, '输出仍来自录制，但结论已被标记为漂移');
    replayer.dispose();
  });

  test('throw 策略下立刻抛出偏离异常', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('plan', { prompt: 'v1' }, async () => ({ r: 1 }));
    });
    const replayer = new Replayer({ trajectory, policy: 'throw' });
    await assert.rejects(
      () => replayer.llm('plan', { prompt: 'v2' }, async () => ({ r: 2 })),
      ReplayDivergenceError,
    );
    replayer.dispose();
  });

  test('首个偏离能被定位', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('a', { v: 1 }, async () => 'a');
      await rec.llm('b', { v: 2 }, async () => 'b');
    });
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await replayer.llm('a', { v: 1 }, async () => 'a');
    await replayer.llm('b', { v: 99 }, async () => 'b');
    replayer.finalize();

    const fd = replayer.firstDivergence();
    assert.ok(fd);
    assert.equal(fd.name, 'b');
    assert.equal(fd.index, 1);
    replayer.dispose();
  });
});

describe('Replayer · 步骤失配', () => {
  test('录制里没有的步骤被报为 RG011', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('a', {}, async () => 'a');
    });
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    const out = await replayer.tool('never_recorded', {}, async () => 'live');
    replayer.finalize();

    assert.ok(codesOf(replayer).includes(FINDING_CODES.STEP_MISSING));
    assert.equal(out, undefined, '缺失步骤不得返回任何值，更不能真的去调用');
    replayer.dispose();
  });

  test('录制结束之后还要执行步骤同样是 RG011', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('a', {}, async () => 'a');
    });
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await replayer.llm('a', {}, async () => 'a');
    await replayer.llm('b', {}, async () => 'b');
    replayer.finalize();

    assert.ok(rulesOf(replayer).includes('STEP_MISSING'));
    replayer.dispose();
  });

  test('throw 策略下缺失步骤抛异常', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('a', {}, async () => 'a');
    });
    const replayer = new Replayer({ trajectory, policy: 'throw' });
    await assert.rejects(
      () => replayer.tool('nope', {}, async () => 'live'),
      ReplayMissingStepError,
    );
    replayer.dispose();
  });

  test('录制里没走到的步骤被报为 RG012', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('a', {}, async () => 'a');
      await rec.llm('b', {}, async () => 'b');
    });
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await replayer.llm('a', {}, async () => 'a');
    replayer.finalize();

    assert.ok(codesOf(replayer).includes(FINDING_CODES.STEP_UNREACHABLE));
    replayer.dispose();
  });
});

describe('Replayer · 顺序错乱', () => {
  test('步骤顺序改变被报为 RG013', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('first', {}, async () => '1');
      await rec.llm('second', {}, async () => '2');
    });
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await replayer.llm('second', {}, async () => '2');
    await replayer.llm('first', {}, async () => '1');
    replayer.finalize();

    assert.ok(codesOf(replayer).includes(FINDING_CODES.STEP_ORDER));
    replayer.dispose();
  });
});

describe('Replayer · 异常重放', () => {
  test('录制时失败的步骤在回放时重抛异常', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('boom', {}, async () => {
        throw new Error('原始错误');
      }).catch(() => {});
    });
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await assert.rejects(
      () => replayer.llm('boom', {}, async () => 'x'),
      (err) => {
        assert.ok(err instanceof ReplayRecordedError);
        assert.match(err.message, /原始错误/);
        return true;
      },
    );
    replayer.dispose();
  });
});

describe('Replayer · 熵', () => {
  test('步骤外的熵按录制顺序发牌', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      const a = Date.now();
      await rec.llm('x', {}, async () => a);
    });
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    const replayed = Date.now();
    await replayer.llm('x', {}, async () => 'x');
    replayer.finalize();

    assert.equal(replayed, replayer.ledger[0].value);
    assert.deepEqual(replayer.findings, []);
    replayer.dispose();
  });

  test('熵账本用尽被报为 RG020', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      Date.now();
      await rec.llm('x', {}, async () => 1);
    });
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    Date.now();
    Date.now(); // 多读一次 → 账本用尽
    replayer.finalize();

    assert.ok(codesOf(replayer).includes(FINDING_CODES.ENTROPY_LEAK));
    replayer.dispose();
  });

  test('熵源换了位置会被报出来', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      Date.now();
      await rec.llm('x', {}, async () => 1);
    });
    const replayer = new Replayer({ trajectory, policy: 'collect' });
    Math.random(); // 录制时是 Date.now
    replayer.finalize();

    assert.ok(rulesOf(replayer).includes('ENTROPY_SOURCE_MISMATCH'));
    replayer.dispose();
  });
});

describe('Replayer · 证据完整性', () => {
  test('被改过的轨迹会报出 RG001', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('x', { a: 1 }, async () => 'v');
    });
    const target = trajectory.items.find((i) => i.t === 'e');
    target.output = '被偷偷改过';

    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await replayer.llm('x', { a: 1 }, async () => 'v');
    replayer.finalize();

    assert.ok(codesOf(replayer).includes(FINDING_CODES.TAMPERED));
    replayer.dispose();
  });
});

describe('Replayer · 参数校验', () => {
  test('缺少轨迹参数会报类型错误', () => {
    assert.throws(() => new Replayer({}), TypeError);
  });

  test('未知策略会报类型错误', async () => {
    const trajectory = await recordTrajectory(async (rec) => {
      await rec.llm('x', {}, async () => 1);
    });
    assert.throws(() => new Replayer({ trajectory, policy: 'wat' }), TypeError);
  });
});
