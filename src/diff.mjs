/**
 * 轨迹差分（diff）。
 *
 * 两条轨迹不能简单地按下标逐个比 —— Agent 的一次工具调用被跳过之后，
 * 后面所有步骤都错位了，逐下标比对会把"一处改动"报成"全线飘红"。
 *
 * 这里用 LCS（最长公共子序列）对齐两条轨迹的步骤序列：
 * 对齐后的每一对要么 equal（输入输出一致）、要么 changed（同名但输入变了），
 * 要么 added / removed（一边有、另一边没有）。
 *
 * LCS 的经典实现是 O(n·m) 的 DP 表。轨迹动辄几百上千步，
 * 所以这里：n·m 超过阈值时降级为贪心锚点对齐，保证不炸内存。
 *
 * 本模块依赖 trajectory.mjs。
 */

import { selectEntropy, selectEvents } from './trajectory.mjs';
import { buildPlan, summarizePlan } from './concurrency.mjs';

/** LCS DP 表的单元格上限，超出则降级。 */
const MAX_LCS_CELLS = 4_000_000;

/** 对齐用的键：同名同类型的步骤视为同一个步骤。 */
function alignKey(event) {
  return `${event.kind}\x00${event.name}`;
}

/**
 * 最长公共子序列对齐。
 * @param {object[]} a
 * @param {object[]} b
 * @returns {Array<[number|null, number|null]>} 对齐对
 */
export function lcsAlign(a, b) {
  const n = a.length;
  const m = b.length;

  if (n === 0 || m === 0) {
    const pairs = [];
    for (let i = 0; i < n; i += 1) pairs.push([i, null]);
    for (let j = 0; j < m; j += 1) pairs.push([null, j]);
    return pairs;
  }

  if (n * m > MAX_LCS_CELLS) {
    return greedyAlign(a, b);
  }

  // dp[i][j] = a[i..] 与 b[j..] 的 LCS 长度
  const dp = new Int32Array((n + 1) * (m + 1));
  const width = m + 1;
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i * width + j] =
        alignKey(a[i]) === alignKey(b[j])
          ? dp[(i + 1) * width + (j + 1)] + 1
          : Math.max(dp[(i + 1) * width + j], dp[i * width + (j + 1)]);
    }
  }

  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (alignKey(a[i]) === alignKey(b[j])) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[(i + 1) * width + j] >= dp[i * width + (j + 1)]) {
      pairs.push([i, null]);
      i += 1;
    } else {
      pairs.push([null, j]);
      j += 1;
    }
  }
  while (i < n) {
    pairs.push([i, null]);
    i += 1;
  }
  while (j < m) {
    pairs.push([null, j]);
    j += 1;
  }
  return pairs;
}

/** 降级方案：贪心地把同键的步骤依次配对。 */
function greedyAlign(a, b) {
  const usedB = new Set();
  const pairs = [];
  let j = 0;
  for (let i = 0; i < a.length; i += 1) {
    let found = -1;
    for (let k = j; k < b.length; k += 1) {
      if (!usedB.has(k) && alignKey(b[k]) === alignKey(a[i])) {
        found = k;
        break;
      }
    }
    if (found >= 0) {
      usedB.add(found);
      for (let k = j; k < found; k += 1) pairs.push([null, k]);
      pairs.push([i, found]);
      j = found + 1;
    } else {
      pairs.push([i, null]);
    }
  }
  for (let k = j; k < b.length; k += 1) pairs.push([null, k]);
  return pairs;
}

/**
 * 比较两条轨迹。
 *
 * v0.2.0：两条轨迹都先转成**规范序**再对齐。
 *
 * 为什么不能直接按数组序对齐：数组序是**完成序**。并发步骤谁先结束谁在前面，
 * 同一份代码跑两次，完成序可能不同 —— 按数组序比对会把"完成顺序抖动"
 * 报成"步骤顺序变了"，把真正的差异淹没在噪声里。
 * 规范序把并发组内的顺序固定下来（字典序 tie-break），
 * 于是"完成顺序抖动"不再产生差异，真正的差异照样浮出来。
 *
 * @param {{header:object, items:object[]}} trajA
 * @param {{header:object, items:object[]}} trajB
 * @returns {object} diff 结果
 */
export function diffTrajectories(trajA, trajB) {
  const planA = buildPlan(selectEvents(trajA.items));
  const planB = buildPlan(selectEvents(trajB.items));
  const eventsA = planA.events;
  const eventsB = planB.events;

  const pairs = lcsAlign(eventsA, eventsB);
  const ops = [];

  for (const [ia, ib] of pairs) {
    const a = ia === null ? null : eventsA[ia];
    const b = ib === null ? null : eventsB[ib];
    if (a && b) {
      const changed = a.inputHash !== b.inputHash || a.outputHash !== b.outputHash;
      ops.push({
        type: changed ? 'changed' : 'equal',
        a,
        b,
        detail: changed
          ? {
              inputChanged: a.inputHash !== b.inputHash,
              outputChanged: a.outputHash !== b.outputHash,
            }
          : null,
      });
    } else if (a) {
      ops.push({ type: 'removed', a, b: null, detail: null });
    } else {
      ops.push({ type: 'added', a: null, b, detail: null });
    }
  }

  const counts = { equal: 0, changed: 0, added: 0, removed: 0 };
  for (const op of ops) counts[op.type] += 1;

  const firstDiffIndex = ops.findIndex((op) => op.type !== 'equal');
  const firstDiff = firstDiffIndex === -1 ? null : { index: firstDiffIndex, op: ops[firstDiffIndex] };

  const entropyA = selectEntropy(trajA.items);
  const entropyB = selectEntropy(trajB.items);

  return {
    ops,
    counts,
    firstDiff,
    identical: firstDiffIndex === -1,
    entropy: {
      a: entropyA.length,
      b: entropyB.length,
      sourcesA: countSources(entropyA),
      sourcesB: countSources(entropyB),
    },
    header: {
      a: trajA.header?.name ?? null,
      b: trajB.header?.name ?? null,
    },
    concurrency: {
      a: summarizePlan(planA),
      b: summarizePlan(planB),
      mode: planA.mode === planB.mode ? planA.mode : 'mixed',
    },
  };
}

function countSources(entropyItems) {
  const out = {};
  for (const item of entropyItems) {
    out[item.source] = (out[item.source] ?? 0) + 1;
  }
  return out;
}

/** 人类可读的差分文本。 */
export function formatDiff(diff) {
  const lines = [];
  for (const op of diff.ops) {
    const label = op.a ?? op.b;
    const title = `${label.kind}:${label.name}`;
    switch (op.type) {
      case 'equal':
        lines.push(`  =  ${title}`);
        break;
      case 'changed': {
        const what = [];
        if (op.detail.inputChanged) what.push('输入');
        if (op.detail.outputChanged) what.push('输出');
        lines.push(`  ~  ${title}  (${what.join('+')}变了)`);
        break;
      }
      case 'added':
        lines.push(`  +  ${title}`);
        break;
      case 'removed':
        lines.push(`  -  ${title}`);
        break;
      default:
        break;
    }
  }
  return lines.join('\n');
}
