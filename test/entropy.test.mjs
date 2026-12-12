import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  ENTROPY_SOURCES,
  fallbackEntropyValue,
  installEntropy,
  restoreEntropyValue,
} from '../src/entropy.mjs';

describe('熵源接管', () => {
  test('接管 Date.now 并记录调用', () => {
    const seen = [];
    const original = Date.now;
    const handle = installEntropy((source, computeReal) => {
      seen.push(source);
      return computeReal();
    });
    try {
      Date.now();
    } finally {
      handle.restore();
    }
    assert.deepEqual(seen, ['Date.now']);
    assert.equal(typeof Date.now, 'function');
    assert.equal(Date.now.length, original.length);
  });

  test('接管 Math.random', () => {
    const seen = [];
    const handle = installEntropy((source, computeReal) => {
      seen.push(source);
      return computeReal();
    });
    try {
      Math.random();
    } finally {
      handle.restore();
    }
    assert.deepEqual(seen, ['Math.random']);
  });

  test('接管 crypto.randomUUID', () => {
    const seen = [];
    const handle = installEntropy((source, computeReal) => {
      seen.push(source);
      return computeReal();
    });
    let uuid;
    try {
      uuid = globalThis.crypto.randomUUID();
    } finally {
      handle.restore();
    }
    assert.deepEqual(seen, ['crypto.randomUUID']);
    assert.match(uuid, /^[0-9a-f-]{36}$/);
  });

  test('接管 performance.now', () => {
    const seen = [];
    const handle = installEntropy((source, computeReal) => {
      seen.push(source);
      return computeReal();
    });
    try {
      performance.now();
    } finally {
      handle.restore();
    }
    assert.deepEqual(seen, ['performance.now']);
  });

  test('接管 process.hrtime.bigint', () => {
    const seen = [];
    const handle = installEntropy((source, computeReal) => {
      seen.push(source);
      return computeReal();
    });
    try {
      process.hrtime.bigint();
    } finally {
      handle.restore();
    }
    assert.deepEqual(seen, ['process.hrtime.bigint']);
  });

  test('接管后可以对外返回伪造值', () => {
    const handle = installEntropy(() => 42);
    let value;
    try {
      value = Date.now();
    } finally {
      handle.restore();
    }
    assert.equal(value, 42);
  });

  test('restore 之后熵源恢复原状', () => {
    const before = Date.now();
    const handle = installEntropy(() => 1);
    handle.restore();
    const after = Date.now();
    assert.ok(after >= before);
  });

  test('crypto 恢复后仍是可用的 WebCrypto 对象', () => {
    const handle = installEntropy(() => 'x');
    handle.restore();
    assert.equal(typeof globalThis.crypto.getRandomValues, 'function');
    assert.equal(typeof globalThis.crypto.randomUUID, 'function');
  });

  test('报告已接管的熵源清单', () => {
    const handle = installEntropy(() => 0);
    try {
      for (const source of ENTROPY_SOURCES) {
        assert.ok(
          handle.installed.includes(source),
          `期望接管 ${source}，实际：${handle.installed.join(',')}`,
        );
      }
    } finally {
      handle.restore();
    }
  });

  test('restore 可重复调用而不报错', () => {
    const handle = installEntropy(() => 0);
    handle.restore();
    handle.restore();
  });
});

describe('熵值还原', () => {
  test('普通值原样返回', () => {
    assert.equal(restoreEntropyValue(123), 123);
    assert.equal(restoreEntropyValue('abc'), 'abc');
  });

  test('bigint 标记被还原成 BigInt', () => {
    assert.equal(restoreEntropyValue({ __rg: 'bigint', value: '42' }), 42n);
  });

  test('undefined 标记被还原成 undefined', () => {
    assert.equal(restoreEntropyValue({ __rg: 'undefined' }), undefined);
  });

  test('占位值覆盖全部熵源', () => {
    for (const source of ENTROPY_SOURCES) {
      const value = fallbackEntropyValue(source);
      assert.notEqual(value, undefined, `${source} 应当有占位值`);
    }
  });
});
