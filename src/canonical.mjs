/**
 * 规范化序列化 + 内容哈希。
 *
 * 这是整个工具的"证据底座"：输入指纹、输出指纹、哈希链全部依赖这里的
 * canonicalJson()。如果它不稳定，同样的两次运行会算出不同的指纹，
 * 那么"回放是否保真"的判断就无从谈起。
 *
 * 设计要点：
 *  1. 递归排序对象键 —— 保证 {"a":1,"b":2} 与 {"b":2,"a":1} 指纹相同。
 *  2. 非 JSON 值显式打标签 —— Error / Date / Buffer / BigInt / Map / Set
 *     都有确定性的表示，不丢信息也不抛异常。
 *  3. 循环引用降级为标记而不是抛错 —— 代理对象（Proxy）在真实 agent 里很常见，
 *     直接崩掉会让人放弃使用这个工具。
 *
 * 本模块是叶子模块：不 import 任何其他内部模块。
 */

import { createHash } from 'node:crypto';

/** 规范化标记字段名。特殊值统一用 {"__rg": "..."} 包裹。 */
export const MARK = '__rg';

function isPlainObjectLike(value) {
  if (value === null || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function tag(type, extra = {}) {
  return { [MARK]: type, ...extra };
}

/**
 * 把任意 JS 值转成"确定性的、JSON 可表示的"结构。
 * 同一逻辑值无论以何种键序 / 包装形式出现，都得到同一个结果。
 */
export function canonicalize(value, seen = new WeakSet()) {
  // --- 基本类型 ---
  if (value === null) return null;

  const type = typeof value;

  if (type === 'undefined') return tag('undefined');
  if (type === 'boolean' || type === 'string') return value;
  if (type === 'number') {
    if (Number.isNaN(value)) return tag('number', { value: 'NaN' });
    if (value === Infinity) return tag('number', { value: 'Infinity' });
    if (value === -Infinity) return tag('number', { value: '-Infinity' });
    // -0 与 0 在 JSON 里无法区分，但它们在 === 下也不同。统一成 0。
    return value === 0 ? 0 : value;
  }
  if (type === 'bigint') return tag('bigint', { value: value.toString() });
  if (type === 'symbol') return tag('symbol', { description: value.description ?? null });
  if (type === 'function') {
    return tag('function', { name: value.name || null, arity: value.length });
  }

  // --- 对象 ---
  if (seen.has(value)) return tag('circular');
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      // 稀疏数组的空洞按 JSON 语义变成 null。
      // 注意不能用 value.map()：map 会保留空洞，规范化结果就不再是密数组，
      // 后续 JSON.stringify 出来的字符串与原数组对不上。
      const out = new Array(value.length);
      for (let i = 0; i < value.length; i += 1) {
        out[i] = value[i] === undefined ? null : canonicalize(value[i], seen);
      }
      return out;
    }

    if (value instanceof Date) {
      const time = value.getTime();
      return tag('Date', { value: Number.isNaN(time) ? 'Invalid Date' : value.toISOString() });
    }

    if (value instanceof RegExp) return tag('RegExp', { value: String(value) });

    if (value instanceof Error) {
      return tag('Error', {
        name: value.name,
        message: value.message,
        // stack 里带绝对路径，跨机器不稳定，只保留首行
        stack: typeof value.stack === 'string' ? value.stack.split('\n')[0] : null,
      });
    }

    if (value instanceof Uint8Array) {
      return tag('Bytes', { base64: Buffer.from(value).toString('base64') });
    }

    if (value instanceof Map) {
      return tag('Map', {
        entries: Array.from(value.entries(), ([k, v]) => [
          canonicalize(k, seen),
          canonicalize(v, seen),
        ]),
      });
    }

    if (value instanceof Set) {
      return tag('Set', { values: Array.from(value.values(), (v) => canonicalize(v, seen)) });
    }

    if (typeof value.then === 'function') {
      return tag('Promise');
    }

    if (isPlainObjectLike(value)) {
      const out = {};
      for (const key of Object.keys(value).sort()) {
        const v = value[key];
        // 与 JSON.stringify 一致：值为 undefined 的属性直接丢弃
        if (v === undefined) continue;
        out[key] = canonicalize(v, seen);
      }
      return out;
    }

    // 其他内建对象（如 URL、Buffer 的父类）：按自有可枚举属性处理
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const v = value[key];
      if (v === undefined) continue;
      out[key] = canonicalize(v, seen);
    }
    return Object.keys(out).length > 0 ? out : tag('Object', { ctor: value.constructor?.name ?? 'Object' });
  } finally {
    seen.delete(value);
  }
}

/** 规范化后的 JSON 字符串。 */
export function canonicalJson(value) {
  return JSON.stringify(canonicalize(value));
}

/** 对任意值取稳定的内容指纹（sha256，十六进制）。 */
export function hashValue(value) {
  return createHash('sha256').update(canonicalJson(value)).digest('hex');
}

/** 对已经规范化的字符串取哈希，用于哈希链。 */
export function hashString(text) {
  return createHash('sha256').update(text).digest('hex');
}

/** 短指纹，用于人读的输出。 */
export function shortHash(hash, len = 12) {
  return typeof hash === 'string' ? hash.slice(0, len) : String(hash);
}
