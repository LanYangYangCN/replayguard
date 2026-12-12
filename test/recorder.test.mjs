import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { Recorder } from '../src/recorder.mjs';
import { parseTrajectory, selectEntropy, selectEvents, verifyChain } from '../src/trajectory.mjs';

/** 录一段轨迹，再把 recorder 返回出来供断言使用。 */
async function withRecorder(fn) {
  const recorder = new Recorder({ name: 'test' });
  try {
    await fn(recorder);
  } finally {
    recorder.dispose();
  }
  return recorder;
}

describe('Recorder', () => {
  test('记录一次 LLM 调用', async () => {
    await withRecorder(async (rec) => {
      const out = await rec.llm('plan', { q: 'hello' }, async () => ({ answer: 42 }));
      assert.deepEqual(out, { answer: 42 });
      const events = selectEvents(rec.items);
      assert.equal(events.length, 1);
      assert.equal(events[0].kind, 'llm');
      assert.equal(events[0].name, 'plan');
      assert.equal(events[0].ok, true);
    });
  });

  test('记录工具调用', async () => {
    await withRecorder(async (rec) => {
      await rec.tool('read', { path: '/x' }, async () => 'data');
      const events = selectEvents(rec.items);
      assert.equal(events[0].kind, 'tool');
      assert.equal(events[0].name, 'read');
    });
  });

  test('步骤失败会被记录并原样抛出', async () => {
    await withRecorder(async (rec) => {
      await assert.rejects(
        () => rec.llm('boom', {}, async () => {
          throw new Error('炸了');
        }),
        /炸了/,
      );
      const events = selectEvents(rec.items);
      assert.equal(events[0].ok, false);
      assert.equal(events[0].error.message, '炸了');
      assert.equal(events[0].output, null);
    });
  });

  test('嵌套步骤各自成条，并按完成顺序排列', async () => {
    await withRecorder(async (rec) => {
      await rec.llm('outer', {}, async () => {
        await rec.tool('inner', {}, async () => 1);
        return 2;
      });
      const events = selectEvents(rec.items);
      assert.equal(events.length, 2);
      // 事件在步骤"完成"时落盘，所以内层先于外层
      assert.equal(events[0].name, 'inner');
      assert.equal(events[1].name, 'outer');
      assert.equal(events[0].seq, 1);
      assert.equal(events[1].seq, 0);
    });
  });

  test('步骤外的熵进入全局账本', async () => {
    const rec = await withRecorder(async (r) => {
      Date.now();
      await r.llm('x', {}, async () => 1);
    });
    const entropy = selectEntropy(rec.items);
    assert.equal(entropy.length, 1);
    assert.equal(entropy[0].step, null);
    assert.equal(entropy[0].source, 'Date.now');
  });

  test('步骤内的熵归属于该步骤', async () => {
    const rec = await withRecorder(async (r) => {
      await r.llm('x', {}, async () => {
        Date.now();
        return 1;
      });
    });
    const entropy = selectEntropy(rec.items);
    assert.equal(entropy.length, 1);
    assert.equal(entropy[0].step, 0);
  });

  test('步骤事件排在它内部的熵之后', async () => {
    const rec = await withRecorder(async (r) => {
      await r.llm('x', {}, async () => {
        Date.now();
        return 1;
      });
    });
    assert.equal(rec.items[0].t, 'x'); // 熵在前
    assert.equal(rec.items[1].t, 'e'); // 事件在后
  });

  test('缺少函数参数会报类型错误', async () => {
    await withRecorder(async (rec) => {
      await assert.rejects(() => rec.step('llm', 'x', {}), TypeError);
    });
  });

  test('toJSONL 产出可解析且哈希链完整的轨迹', async () => {
    await withRecorder(async (rec) => {
      await rec.llm('a', { x: 1 }, async () => 'ok');
      const text = rec.toJSONL();
      const parsed = parseTrajectory(text);
      assert.equal(verifyChain(parsed.items, parsed.header.hash).ok, true);
      assert.equal(selectEvents(parsed.items).length, 1);
    });
  });

  test('finalize 可重复调用', async () => {
    await withRecorder(async (rec) => {
      await rec.llm('a', {}, async () => 'ok');
      rec.finalize();
      const first = rec.toJSONL();
      rec.finalize();
      assert.equal(rec.toJSONL(), first);
    });
  });

  test('序列化是确定性的', async () => {
    // 固定 startedAt，让整条轨迹（含头部哈希与链上每一环）逐字节可复现。
    // 注意：不能只比较条目部分 —— 条目里的 prevHash 派生自头部哈希，
    // 头部里带着毫秒级时间戳，两次录制只要跨了毫秒边界就会不一样。
    // （这里没有熵访问，所以整份输出可以完全相同；一旦读了时钟就不行，
    //   那属于设计如此，见下面 startedAt 那个用例的注释。）
    const make = async () => {
      const rec = new Recorder({ name: 'x', startedAt: '2026-01-01T00:00:00.000Z' });
      await rec.llm('a', { x: 1 }, async () => 'ok');
      const text = rec.toJSONL();
      rec.dispose();
      return text;
    };
    const a = await make();
    const b = await make();
    assert.equal(a, b);
  });

  test('startedAt 可显式指定，不传时用当前时间', async () => {
    // 固定 startedAt 只能让**头部与创世哈希**可复现；条目里记的是 agent
    // 真实读到的熵值，两次运行必然不同 —— 所以不能承诺整条轨迹逐字节相同。
    const fixed = new Recorder({ name: 'x', startedAt: '2026-01-01T00:00:00.000Z' });
    assert.equal(fixed.header.startedAt, '2026-01-01T00:00:00.000Z');
    fixed.dispose();

    const none = new Recorder({ name: 'x', startedAt: null });
    assert.equal(none.header.startedAt, null);
    none.dispose();

    const auto = new Recorder({ name: 'x' });
    assert.match(auto.header.startedAt, /^\d{4}-\d{2}-\d{2}T/);
    auto.dispose();
  });
});
