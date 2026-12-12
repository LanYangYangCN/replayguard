import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { diffTrajectories, lcsAlign } from '../src/diff.mjs';
import { buildChain, createEvent, createHeader } from '../src/trajectory.mjs';

function trajectoryOf(events, name = 'a') {
  const header = createHeader({ name, startedAt: '2026-01-01T00:00:00.000Z' });
  return { header, items: buildChain(events, header.hash) };
}

function ev(seq, kind, name, inputs, output) {
  return createEvent({ seq, kind, name, inputs, output });
}

describe('lcsAlign', () => {
  test('完全相同的序列逐个对齐', () => {
    const a = [{ kind: 'llm', name: 'x' }, { kind: 'tool', name: 'y' }];
    assert.deepEqual(lcsAlign(a, a), [[0, 0], [1, 1]]);
  });

  test('插入一个元素时保持其余对齐', () => {
    const a = [{ kind: 'llm', name: 'x' }, { kind: 'tool', name: 'y' }];
    const b = [{ kind: 'llm', name: 'x' }, { kind: 'tool', name: 'z' }, { kind: 'tool', name: 'y' }];
    const pairs = lcsAlign(a, b);
    const matched = pairs.filter(([i, j]) => i !== null && j !== null);
    assert.equal(matched.length, 2);
    assert.deepEqual(matched[0], [0, 0]);
    assert.deepEqual(matched[1], [1, 2]);
  });

  test('空序列不报错', () => {
    assert.deepEqual(lcsAlign([], []), []);
    assert.equal(lcsAlign([], [{ kind: 'a', name: 'b' }]).length, 1);
  });

  test('超大规模走贪心降级路径', () => {
    const big = (n, prefix) =>
      Array.from({ length: n }, (_, i) => ({ kind: 'llm', name: `${prefix}${i}` }));
    const a = big(2200, 'a');
    const b = big(2200, 'b');
    const pairs = lcsAlign(a, b);
    assert.equal(pairs.length, 4400);
  });
});

describe('diffTrajectories', () => {
  test('完全一致的轨迹 identical 为 true', () => {
    const t = trajectoryOf([ev(0, 'llm', 'x', { a: 1 }, 'r')]);
    const diff = diffTrajectories(t, t);
    assert.equal(diff.identical, true);
    assert.equal(diff.counts.equal, 1);
    assert.equal(diff.firstDiff, null);
  });

  test('输入变了记为 changed', () => {
    const a = trajectoryOf([ev(0, 'llm', 'x', { p: 'v1' }, 'r')], 'A');
    const b = trajectoryOf([ev(0, 'llm', 'x', { p: 'v2' }, 'r')], 'B');
    const diff = diffTrajectories(a, b);
    assert.equal(diff.counts.changed, 1);
    assert.equal(diff.identical, false);
    assert.equal(diff.firstDiff.index, 0);
    assert.equal(diff.firstDiff.op.detail.inputChanged, true);
    assert.equal(diff.firstDiff.op.detail.outputChanged, false);
  });

  test('输出变了也记为 changed', () => {
    const a = trajectoryOf([ev(0, 'llm', 'x', { p: 1 }, 'r1')]);
    const b = trajectoryOf([ev(0, 'llm', 'x', { p: 1 }, 'r2')]);
    const diff = diffTrajectories(a, b);
    assert.equal(diff.firstDiff.op.detail.outputChanged, true);
  });

  test('多出来的步骤记为 added', () => {
    const a = trajectoryOf([ev(0, 'llm', 'x', {}, 'r')]);
    const b = trajectoryOf([ev(0, 'llm', 'x', {}, 'r'), ev(1, 'tool', 'y', {}, 'r')]);
    const diff = diffTrajectories(a, b);
    assert.equal(diff.counts.added, 1);
    assert.equal(diff.counts.equal, 1);
  });

  test('少掉的步骤记为 removed', () => {
    const a = trajectoryOf([ev(0, 'llm', 'x', {}, 'r'), ev(1, 'tool', 'y', {}, 'r')]);
    const b = trajectoryOf([ev(0, 'llm', 'x', {}, 'r')]);
    const diff = diffTrajectories(a, b);
    assert.equal(diff.counts.removed, 1);
  });

  test('中间插入不会让后面全部飘红', () => {
    const a = trajectoryOf([
      ev(0, 'llm', 'a', {}, '1'),
      ev(1, 'llm', 'b', {}, '2'),
      ev(2, 'llm', 'c', {}, '3'),
    ]);
    const b = trajectoryOf([
      ev(0, 'llm', 'a', {}, '1'),
      ev(1, 'tool', 'inserted', {}, 'x'),
      ev(2, 'llm', 'b', {}, '2'),
      ev(3, 'llm', 'c', {}, '3'),
    ]);
    const diff = diffTrajectories(a, b);
    assert.equal(diff.counts.equal, 3);
    assert.equal(diff.counts.added, 1);
    assert.equal(diff.counts.changed, 0);
  });

  test('统计两条轨迹的熵访问数', () => {
    const header = createHeader({ name: 'x', startedAt: null });
    const items = buildChain(
      [createEvent({ seq: 0, kind: 'llm', name: 'x', inputs: {}, output: 1 })],
      header.hash,
    );
    const diff = diffTrajectories({ header, items }, { header, items });
    assert.equal(diff.entropy.a, 0);
    assert.equal(diff.entropy.b, 0);
  });
});
