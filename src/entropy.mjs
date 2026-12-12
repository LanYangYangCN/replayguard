/**
 * 熵源接管（entropy interception）。
 *
 * Agent 之所以"重放不出来"，根源在于它从环境里偷走了不可复现的量：
 * 时间、随机数、UUID。任何录制/回放工具如果不把这些量接管下来，
 * 回放就一定会在某一步悄悄漂移。
 *
 * 这里接管五个常见熵源：
 *   Date.now            —— 墙上时钟
 *   Math.random         —— 伪随机数
 *   crypto.randomUUID   —— UUID
 *   performance.now     —— 高精度计时
 *   process.hrtime.bigint —— 进程内计时
 *
 * 未接管的 `new Date()`（无参构造）不在范围内 —— 它直接读系统时钟，
 * 静态审计模块会把它标成未受控时钟（见 audit.mjs）。
 *
 * 本模块是叶子模块：只依赖 canonical.mjs 与 trajectory.mjs。
 */

import { MARK } from './canonical.mjs';

/**
 * 被接管的熵源清单。
 */
export const ENTROPY_SOURCES = Object.freeze([
  'Date.now',
  'Math.random',
  'crypto.randomUUID',
  'performance.now',
  'process.hrtime.bigint',
]);

/**
 * 不受接管影响的高精度时钟（纳秒，单调递增）。
 *
 * 为什么需要它：录制器要测量每个步骤的**起止时刻**，
 * 用来判断两个步骤是否并发（时间区间重叠 ⇒ 没有因果关系）。
 *
 * 这个时钟必须算"元数据"而不是"熵"：
 * 如果它进熵账本，回放时账本会因为多出几次时钟读取而整体错位，
 * 把"时钟读取次数不同"误报成"熵泄漏"。
 *
 * 所以这里在**模块加载时**抓一份原始引用，之后 installEntropy 打的补丁
 * 影响不到它。前提是本模块先于任何第三方时钟补丁加载 ——
 * Node 内置的 process.hrtime 一般不会被第三方替换。
 */
const RAW_HRTIME_BIGINT =
  typeof process !== 'undefined' && process && typeof process.hrtime?.bigint === 'function'
    ? process.hrtime.bigint.bind(process)
    : null;

/** 读取一次不受接管影响的时钟（纳秒）。 */
export function rawNanos() {
  if (RAW_HRTIME_BIGINT) return Number(RAW_HRTIME_BIGINT());
  // 退化路径：process.uptime() 是毫秒精度，且不在接管清单里
  if (typeof process !== 'undefined' && typeof process.uptime === 'function') {
    return Math.round(process.uptime() * 1e6) * 1000;
  }
  return 0;
}

/** 熵源被接管不到时使用的确定性占位值。 */
export function fallbackEntropyValue(source) {  switch (source) {
    case 'Date.now':
      return 0;
    case 'Math.random':
      return 0;
    case 'crypto.randomUUID':
      return '00000000-0000-4000-8000-000000000000';
    case 'performance.now':
      return 0;
    case 'process.hrtime':
      return [0, 0];
    case 'process.hrtime.bigint':
      return 0n;
    default:
      return null;
  }
}

/**
 * 把规范化后的熵值还原成原始 JS 值。
 *
 * 录制时熵值也走了一遍 canonicalize（为了进哈希链），
 * bigint / undefined 这类值被包成了标记对象，这里再还原回去，
 * 否则回放时 `Date.now()` 拿到的东西类型就不对了。
 */
export function restoreEntropyValue(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (value[MARK] === 'bigint') return BigInt(value.value);
    if (value[MARK] === 'undefined') return undefined;
  }
  return value;
}

/**
 * 判断这次熵访问是不是"运行时内部"发起的。
 *
 * 为什么需要它：Node 内部（定时器、http 解析器、GC 计时…）自己也会调用
 * `process.hrtime.bigint()` 和 `Date.now()`。如果不区分，这些调用会被记进
 * 熵账本，等回放时账本对不上，工具就会报一堆假警报。
 *
 * 判定方式：看调用栈里"我们自己那一层之后"的第一个帧 —— 如果它属于
 * `node:` 内建模块，说明是运行时自己发的，不记录；否则是被测代码发的，记录。
 *
 * 代价：每次熵访问要取一次栈。栈深度限制成 3 帧，开销可以接受。
 */
export function isRuntimeInternalCaller(selfLocation = 'entropy.mjs') {
  const prevLimit = Error.stackTraceLimit;
  let stack;
  try {
    Error.stackTraceLimit = 4;
    stack = new Error().stack;
  } catch {
    return false;
  } finally {
    Error.stackTraceLimit = prevLimit;
  }
  if (!stack) return false;

  const frames = stack.split('\n').slice(1);
  for (const raw of frames) {
    const line = raw.trim();
    if (!line.startsWith('at ')) continue;
    const matched = line.match(/\(([^)]*)\)/);
    const location = matched ? matched[1] : line.slice(3).trim();
    // 跳过属于本模块的帧（接管函数自己）
    if (location.includes(selfLocation)) continue;
    return location.startsWith('node:') || location.includes('(node:');
  }
  return false;
}

/**
 * 安装熵源接管。
 *
 * @param {(source: string, computeReal: () => any) => any} handler
 *   熵源被访问时调用。handler 负责返回"本次访问应该对外暴露的值"。
 *   `computeReal` 是一个惰性求值 thunk：录制模式下调用它拿到真实值；
 *   回放模式下**不要**调用它，否则等于把真实随机性漏回程序里。
 * @param {{ignoreRuntimeInternal?: boolean}} [options]
 *   ignoreRuntimeInternal 默认 true：忽略 Node 运行时自身发起的熵访问。
 * @returns {{restore: () => void, installed: string[]}}
 */
export function installEntropy(handler, options = {}) {
  const ignoreRuntimeInternal = options.ignoreRuntimeInternal !== false;
  const restoreFns = [];
  const installed = [];

  const wrap = (label, target, prop, original) => {
    const patched = function patchedEntropy(...args) {
      if (ignoreRuntimeInternal && isRuntimeInternalCaller()) {
        // 运行时内部调用：原样放行，不进账本
        return original.apply(target, args);
      }
      return handler(label, () => original.apply(target, args));
    };
    try {
      target[prop] = patched;
      restoreFns.push(() => {
        target[prop] = original;
      });
      installed.push(label);
    } catch {
      // 某些运行时把内置对象设成只读；接不上就跳过，由静态审计兜底提示
    }
  };

  // --- Date.now ---
  {
    const original = Date.now;
    wrap('Date.now', Date, 'now', original);
  }

  // --- Math.random ---
  {
    const original = Math.random;
    wrap('Math.random', Math, 'random', original);
  }

  // --- performance.now ---
  if (typeof globalThis.performance === 'object' && globalThis.performance !== null) {
    const original = globalThis.performance.now;
    if (typeof original === 'function') {
      const perf = globalThis.performance;
      wrap('performance.now', perf, 'now', original);
    }
  }

  // --- process.hrtime / process.hrtime.bigint ---
  if (typeof process !== 'undefined' && process && typeof process.hrtime === 'function') {
    const originalHrtime = process.hrtime;
    const originalBigint = originalHrtime.bigint;
    const hrtimeWrapper = function hrtimeWrapper(...args) {
      if (ignoreRuntimeInternal && isRuntimeInternalCaller()) {
        return originalHrtime.apply(process, args);
      }
      return handler('process.hrtime', () => originalHrtime.apply(process, args));
    };
    hrtimeWrapper.bigint = function hrtimeBigintWrapper(...args) {
      if (ignoreRuntimeInternal && isRuntimeInternalCaller()) {
        return originalBigint.apply(originalHrtime, args);
      }
      return handler('process.hrtime.bigint', () => originalBigint.apply(originalHrtime, args));
    };
    hrtimeWrapper.now = originalHrtime.now;
    try {
      process.hrtime = hrtimeWrapper;
      restoreFns.push(() => {
        process.hrtime = originalHrtime;
      });
      installed.push('process.hrtime', 'process.hrtime.bigint');
    } catch {
      /* 只读环境，跳过 */
    }
  }

  // --- crypto.randomUUID ---
  // globalThis.crypto 是"只有 getter"的访问器属性，不能直接赋值，
  // 但它的描述符是 configurable 的，可以用 defineProperty 覆盖。
  {
    const originalCrypto = globalThis.crypto;
    if (originalCrypto && typeof originalCrypto.randomUUID === 'function') {
      const originalUuid = originalCrypto.randomUUID.bind(originalCrypto);
      const proxy = new Proxy(originalCrypto, {
        get(target, prop, receiver) {
          if (prop === 'randomUUID') {
            return function randomUUIDWrapper(...args) {
              if (ignoreRuntimeInternal && isRuntimeInternalCaller()) {
                return originalUuid(...args);
              }
              return handler('crypto.randomUUID', () => originalUuid(...args));
            };
          }
          const value = Reflect.get(target, prop, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
      try {
        Object.defineProperty(globalThis, 'crypto', {
          configurable: true,
          enumerable: true,
          writable: true,
          value: proxy,
        });
        restoreFns.push(() => {
          Object.defineProperty(globalThis, 'crypto', {
            configurable: true,
            enumerable: true,
            writable: true,
            value: originalCrypto,
          });
        });
        installed.push('crypto.randomUUID');
      } catch {
        /* 只读环境，跳过 */
      }
    }
  }

  return {
    installed,
    restore() {
      for (const fn of restoreFns.reverse()) {
        try {
          fn();
        } catch {
          /* 恢复失败不致命 */
        }
      }
    },
  };
}
