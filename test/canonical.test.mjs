import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { canonicalize, canonicalJson, hashValue, MARK } from '../src/canonical.mjs';

describe('canonicalize', () => {
  test('对象键按字典序排序', () => {
    const out = canonicalize({ b: 2, a: 1, c: 3 });
    assert.deepEqual(Object.keys(out), ['a', 'b', 'c']);
  });

  test('不同键序得到同一个规范化结果', () => {
    assert.equal(canonicalJson({ a: 1, b: 2 }), canonicalJson({ b: 2, a: 1 }));
  });

  test('值为 undefined 的属性被丢弃（与 JSON.stringify 一致）', () => {
    assert.deepEqual(canonicalize({ a: 1, b: undefined }), { a: 1 });
  });

  test('数组元素顺序保留', () => {
    assert.deepEqual(canonicalize([3, 1, 2]), [3, 1, 2]);
  });

  test('稀疏数组的空洞变成 null', () => {
    const sparse = [1, , 3];
    assert.deepEqual(canonicalize(sparse), [1, null, 3]);
  });

  test('NaN 与 Infinity 被显式标记', () => {
    assert.equal(canonicalize(NaN)[MARK], 'number');
    assert.equal(canonicalize(NaN).value, 'NaN');
    assert.equal(canonicalize(Infinity).value, 'Infinity');
    assert.equal(canonicalize(-Infinity).value, '-Infinity');
  });

  test('-0 归一化为 0', () => {
    assert.equal(Object.is(canonicalize(-0), 0), true);
  });

  test('bigint 被标记且可还原', () => {
    const out = canonicalize(123n);
    assert.equal(out[MARK], 'bigint');
    assert.equal(out.value, '123');
  });

  test('Date 被转成 ISO 字符串', () => {
    const out = canonicalize(new Date('2026-01-02T03:04:05.000Z'));
    assert.equal(out[MARK], 'Date');
    assert.equal(out.value, '2026-01-02T03:04:05.000Z');
  });

  test('非法日期不会抛错', () => {
    assert.equal(canonicalize(new Date('nope')).value, 'Invalid Date');
  });

  test('Error 被标记，stack 只保留首行', () => {
    const err = new Error('boom');
    const out = canonicalize(err);
    assert.equal(out[MARK], 'Error');
    assert.equal(out.message, 'boom');
    assert.equal(out.stack.includes('\n'), false);
  });

  test('Uint8Array 转成 base64', () => {
    const out = canonicalize(new Uint8Array([104, 105]));
    assert.equal(out[MARK], 'Bytes');
    assert.equal(out.base64, Buffer.from('hi').toString('base64'));
  });

  test('Map 与 Set 保留内容', () => {
    const m = canonicalize(new Map([['a', 1]]));
    assert.equal(m[MARK], 'Map');
    assert.deepEqual(m.entries, [['a', 1]]);
    const s = canonicalize(new Set([1, 2]));
    assert.equal(s[MARK], 'Set');
    assert.deepEqual(s.values, [1, 2]);
  });

  test('循环引用降级为标记而不是抛错', () => {
    const obj = { name: 'x' };
    obj.self = obj;
    const out = canonicalize(obj);
    assert.equal(out.self[MARK], 'circular');
  });

  test('函数被标记', () => {
    const out = canonicalize(function foo(a, b) {});
    assert.equal(out[MARK], 'function');
    assert.equal(out.name, 'foo');
    assert.equal(out.arity, 2);
  });

  test('Symbol 被标记', () => {
    assert.equal(canonicalize(Symbol('x'))[MARK], 'symbol');
  });
});

describe('hashValue', () => {
  test('同一内容得到同一哈希', () => {
    assert.equal(hashValue({ a: 1, b: [2, 3] }), hashValue({ b: [2, 3], a: 1 }));
  });

  test('内容不同哈希不同', () => {
    assert.notEqual(hashValue({ a: 1 }), hashValue({ a: 2 }));
  });

  test('哈希是 64 位十六进制', () => {
    assert.match(hashValue(1), /^[0-9a-f]{64}$/);
  });

  test('嵌套结构的键序不影响哈希', () => {
    const x = { outer: { p: 1, q: 2 } };
    const y = { outer: { q: 2, p: 1 } };
    assert.equal(hashValue(x), hashValue(y));
  });

  test('数组顺序影响哈希', () => {
    assert.notEqual(hashValue([1, 2]), hashValue([2, 1]));
  });
});
