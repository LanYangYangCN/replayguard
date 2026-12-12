import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  buildChain,
  computeItemHash,
  createEntropyItem,
  createEvent,
  createHeader,
  parseTrajectory,
  selectEntropy,
  selectEvents,
  serializeTrajectory,
  verifyChain,
} from '../src/trajectory.mjs';

function makeHeader() {
  return createHeader({ name: 'test', startedAt: '2026-01-01T00:00:00.000Z' });
}

function makeItems() {
  return [
    createEvent({ seq: 0, kind: 'llm', name: 'plan', inputs: { q: 'a' }, output: { r: 1 } }),
    createEntropyItem({ idx: 0, source: 'Date.now', value: 123, step: null }),
    createEvent({ seq: 1, kind: 'tool', name: 'read', inputs: { p: '/x' }, output: 'data' }),
  ];
}

describe('事件与熵条目', () => {
  test('事件带有输入与输出指纹', () => {
    const ev = createEvent({ seq: 0, kind: 'llm', name: 'x', inputs: { a: 1 }, output: { b: 2 } });
    assert.match(ev.inputHash, /^[0-9a-f]{64}$/);
    assert.match(ev.outputHash, /^[0-9a-f]{64}$/);
  });

  test('失败事件的输出为空、错误被记录', () => {
    const ev = createEvent({
      seq: 0,
      kind: 'llm',
      name: 'x',
      ok: false,
      error: { name: 'Error', message: 'boom' },
    });
    assert.equal(ev.ok, false);
    assert.equal(ev.output, null);
    assert.equal(ev.error.message, 'boom');
  });
});

describe('哈希链', () => {
  test('建链后校验通过', () => {
    const header = makeHeader();
    const chain = buildChain(makeItems(), header.hash);
    const result = verifyChain(chain, header.hash);
    assert.equal(result.ok, true);
    assert.equal(result.checked, 3);
    assert.equal(result.brokenAt, null);
  });

  test('改动条目内容会被发现', () => {
    const header = makeHeader();
    const chain = buildChain(makeItems(), header.hash);
    chain[0].output = { r: 999 };
    const result = verifyChain(chain, header.hash);
    assert.equal(result.ok, false);
    assert.equal(result.brokenAt, 0);
    assert.match(result.reason, /内容与其哈希不符/);
  });

  test('删掉中间条目会被发现', () => {
    const header = makeHeader();
    const chain = buildChain(makeItems(), header.hash);
    chain.splice(1, 1);
    const result = verifyChain(chain, header.hash);
    assert.equal(result.ok, false);
    assert.equal(result.brokenAt, 1);
  });

  test('调换条目顺序会被发现', () => {
    const header = makeHeader();
    const chain = buildChain(makeItems(), header.hash);
    [chain[0], chain[2]] = [chain[2], chain[0]];
    const result = verifyChain(chain, header.hash);
    assert.equal(result.ok, false);
  });

  test('改创世哈希会被发现', () => {
    const header = makeHeader();
    const chain = buildChain(makeItems(), header.hash);
    const result = verifyChain(chain, 'deadbeef');
    assert.equal(result.ok, false);
    assert.equal(result.brokenAt, 0);
  });

  test('链条头哈希等于最后一条的哈希', () => {
    const header = makeHeader();
    const chain = buildChain(makeItems(), header.hash);
    const result = verifyChain(chain, header.hash);
    assert.equal(result.headHash, chain[chain.length - 1].hash);
  });

  test('单个条目哈希与整链无关', () => {
    const header = makeHeader();
    const chain = buildChain(makeItems(), header.hash);
    const single = { ...chain[0] };
    assert.equal(computeItemHash(single, chain[0].prevHash), chain[0].hash);
  });
});

describe('序列化与解析', () => {
  test('往返一致', () => {
    const header = makeHeader();
    const chain = buildChain(makeItems(), header.hash);
    const text = serializeTrajectory(header, chain);
    const parsed = parseTrajectory(text);
    assert.equal(parsed.header.hash, header.hash);
    assert.equal(parsed.items.length, 3);
  });

  test('同样的内容产生同样的字节', () => {
    const header = makeHeader();
    const chain = buildChain(makeItems(), header.hash);
    const a = serializeTrajectory(header, chain);
    const b = serializeTrajectory(header, chain);
    assert.equal(a, b);
  });

  test('非法 JSON 报出具体行号', () => {
    assert.throws(() => parseTrajectory('{"type":"header"}\nnot json'), /第 2 行/);
  });

  test('缺少 header 会报错', () => {
    assert.throws(() => parseTrajectory('{"t":"e"}\n'), /缺少 header/);
  });

  test('空文件报错', () => {
    assert.throws(() => parseTrajectory(''), /为空/);
  });

  test('可以按类型挑出步骤与熵条目', () => {
    const header = makeHeader();
    const chain = buildChain(makeItems(), header.hash);
    assert.equal(selectEvents(chain).length, 2);
    assert.equal(selectEntropy(chain).length, 1);
  });
});
