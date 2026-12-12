/**
 * 轨迹的数据模型 + 哈希链。
 *
 * 一条轨迹由两类"条目（item）"顺序拼接而成：
 *   - t:'e'  步骤事件（一次 LLM 调用 / 一次工具调用 / 一次 IO）
 *   - t:'x'  熵访问（Date.now / Math.random / crypto.randomUUID ...）
 *
 * 把熵访问也纳入同一条链，是本项目的关键设计：
 * 如果熵记录在链外，它可以被单独篡改而不被发现；而熵恰恰是
 * "同一次运行为什么重放不出来"的第一嫌疑人。链内才有证据价值。
 *
 * 每个条目都带 prevHash / hash，构成一条可验证的哈希链：
 *   hash_i = sha256( canonical(item_i 去掉 hash 字段) + prevHash )
 * 任何一处改动都会让后续所有条目的哈希失配。
 *
 * 本模块是叶子模块：只依赖 canonical.mjs。
 */

import { canonicalize, canonicalJson, hashString, hashValue } from './canonical.mjs';

export const TRAJECTORY_VERSION = 2;

export const ITEM_EVENT = 'e';
export const ITEM_ENTROPY = 'x';

/**
 * 创建一条步骤事件（尚未入链）。
 *
 * v0.2.0 起多记录了三样**时序与结构**信息：
 *   - `t0` / `t1`：步骤开始与结束的时刻（相对录制起点的纳秒，单调时钟）。
 *     有了区间才能判断两个步骤是否并发 —— 时间重叠就意味着没有因果关系。
 *   - `parent`：父步骤的 seq（嵌套调用时才有）。父子关系天然是因果关系。
 *   - `dependsOn`：显式声明的前置步骤 seq 列表。
 *
 * 这三个字段都进哈希链：谁改了时序信息，链立刻断。
 */
export function createEvent({
  seq,
  kind,
  name,
  ok = true,
  inputs = null,
  output = null,
  error = null,
  meta = {},
  t0 = null,
  t1 = null,
  parent = null,
  dependsOn = null,
}) {
  const event = {
    t: ITEM_EVENT,
    seq,
    kind,
    name,
    ok,
    inputs: canonicalize(inputs),
    output: ok ? canonicalize(output) : null,
    error: ok ? null : canonicalize(error),
    meta: canonicalize(meta),
    t0,
    t1,
    parent,
    dependsOn: Array.isArray(dependsOn) ? [...dependsOn] : [],
  };
  // 指纹单独存一份，方便报告里直接读，也避免报告方重复算错
  event.inputHash = hashValue(inputs);
  event.outputHash = ok ? hashValue(output) : hashValue(error);
  return event;
}

/** 创建一条熵访问条目（尚未入链）。 */
export function createEntropyItem({ idx, source, value, step = null }) {
  return {
    t: ITEM_ENTROPY,
    idx,
    source,
    value: canonicalize(value),
    step,
  };
}

/** 计算单个条目的链哈希。 */
export function computeItemHash(item, prevHash) {
  const { hash, prevHash: _ignored, ...rest } = item;
  void hash;
  void _ignored;
  return hashString(canonicalJson(rest) + '|' + prevHash);
}

/**
 * 给条目数组接上哈希链。返回新的数组（不修改入参）。
 * @param {object[]} items
 * @param {string} genesis 链的起点哈希（通常是 header.hash）
 */
export function buildChain(items, genesis) {
  let prev = genesis;
  const out = [];
  for (const item of items) {
    const withPrev = { ...item, prevHash: prev };
    const hash = computeItemHash(withPrev, prev);
    out.push({ ...withPrev, hash });
    prev = hash;
  }
  return out;
}

/**
 * 校验哈希链。
 * @returns {{ok:boolean, brokenAt:number|null, reason:string|null, checked:number, headHash:string|null}}
 */
export function verifyChain(items, genesis) {
  let prev = genesis;
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.prevHash !== prev) {
      return {
        ok: false,
        brokenAt: i,
        reason: `条目 ${i} 的 prevHash 与上一条的 hash 不匹配（链在第 ${i} 项断裂）`,
        checked: i,
        headHash: prev,
      };
    }
    const expected = computeItemHash(item, prev);
    if (item.hash !== expected) {
      return {
        ok: false,
        brokenAt: i,
        reason: `条目 ${i} 的内容与其哈希不符（记录被修改过）`,
        checked: i,
        headHash: prev,
      };
    }
    prev = item.hash;
  }
  return { ok: true, brokenAt: null, reason: null, checked: items.length, headHash: prev };
}

/** 轨迹头：记录元信息，同时作为哈希链的创世哈希。 */
export function createHeader({ name, startedAt, meta = {}, agentVersion = null }) {
  const header = {
    type: 'header',
    version: TRAJECTORY_VERSION,
    name: name ?? null,
    startedAt: startedAt ?? null,
    agentVersion,
    meta: canonicalize(meta),
  };
  header.hash = hashString(canonicalJson(header));
  return header;
}

/** 解析 JSONL 文本为 { header, items }。 */
export function parseTrajectory(text) {
  const lines = String(text)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    throw new Error('轨迹文件为空');
  }

  let header = null;
  const items = [];

  for (let i = 0; i < lines.length; i += 1) {
    let parsed;
    try {
      parsed = JSON.parse(lines[i]);
    } catch (err) {
      throw new Error(`轨迹第 ${i + 1} 行不是合法 JSON：${err.message}`);
    }
    if (parsed && parsed.type === 'header') {
      header = parsed;
      continue;
    }
    if (!parsed || typeof parsed.t !== 'string') {
      throw new Error(`轨迹第 ${i + 1} 行不是合法的条目`);
    }
    items.push(parsed);
  }

  if (!header) {
    throw new Error('轨迹缺少 header 行');
  }
  return { header, items };
}

/** 序列化为 JSONL 文本（确定性：同样的输入产生同样的字节）。 */
export function serializeTrajectory(header, items) {
  const lines = [JSON.stringify(header)];
  for (const item of items) lines.push(JSON.stringify(item));
  return lines.join('\n') + '\n';
}

/** 从条目数组中取出步骤事件。 */
export function selectEvents(items) {
  return items.filter((item) => item.t === ITEM_EVENT);
}

/** 从条目数组中取出熵条目。 */
export function selectEntropy(items) {
  return items.filter((item) => item.t === ITEM_ENTROPY);
}
