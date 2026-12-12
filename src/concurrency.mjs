/**
 * 并发感知的轨迹结构分析（v0.2.0 核心）。
 *
 * ## 为什么需要这个模块
 *
 * v0.1.0 把 agent 的步骤当成一条**线性序列**：
 *   - 录制时，事件按"完成顺序"push 进数组（并发步骤谁先结束谁在前面）；
 *   - 比对时用数组下标 + LCS 对齐；
 *   - 回放时用一个游标 cursor 顺序消费录制事件。
 *
 * 这在有并发时是错的。`Promise.all([toolA(), toolB()])` 里 A 慢 B 快，
 * 录制数组就是 [B, A]；回放时游标期待 B，agent 却先调 A ——
 * v0.1.0 会判成 RG013「步骤顺序变了」→ 证据污染（CONTAMINATED），
 * 而这两次运行跑的是**同一份代码**。实测见 README「已知假阳性」。
 *
 * ## 核心立场
 *
 * **时间区间重叠 ⇒ 没有因果关系 ⇒ 顺序互换不构成违规。**
 *
 * 这就是 happens-before 的经典语义：只有当 A 在 B 开始之前就已经结束，
 * 或者 A 是 B 的父步骤、或者 B 显式声明依赖 A 时，
 * "A 必须先于 B" 才是被证据支持的约束。
 * 仅仅因为 A 排在数组前面（完成得早），不构成约束。
 *
 * ## 本模块提供什么
 *
 *   - `buildPlan(events)`：把一组步骤事件变成一张**执行计划**。
 *     - `order`：规范序（canonical order）—— 并发组内用字典序 tie-break
 *       得到的唯一线性化，对"完成顺序抖动"免疫：同一份代码跑两次，规范序相同。
 *     - `predecessors`：每个事件的**必要前驱**（cover 集）——
 *       判断一个步骤什么时候可以安全执行。
 *     - `concurrent` / `groups`：并发关系与并发簇（报告里展示"哪些步骤其实同时跑"）。
 *
 * 没有时间信息的老轨迹（v1）自动降级为线性链，语义与 v0.1.0 完全一致。
 *
 * 本模块是叶子模块：不 import 任何其他内部模块。
 */

/** 事件是否带有可用的时间区间（v2 起录制器会记录 t0 / t1）。 */
export function hasInterval(event) {
  return (
    event !== null &&
    typeof event === 'object' &&
    typeof event.t0 === 'number' &&
    typeof event.t1 === 'number' &&
    Number.isFinite(event.t0) &&
    Number.isFinite(event.t1)
  );
}

/**
 * 两个时间区间是否重叠（重叠 ⇒ 并发，没有因果关系）。
 *
 * 用半开区间 [t0, t1) 判定：a=[0,10] 与 b=[10,20] 是紧邻的先后关系，
 * 不是并发。零长度区间（瞬时步骤）按一个点处理，落在对方区间内即算重叠。
 */
export function intervalsOverlap(a, b) {
  if (!hasInterval(a) || !hasInterval(b)) return false;
  const aZero = a.t0 === a.t1;
  const bZero = b.t0 === b.t1;
  if (aZero && bZero) return a.t0 === b.t0;
  if (aZero) return a.t0 >= b.t0 && a.t0 <= b.t1;
  if (bZero) return b.t0 >= a.t0 && b.t0 <= a.t1;
  return a.t0 < b.t1 && b.t0 < a.t1;
}

/** a 是否确实发生在 b 之前（a 结束不晚于 b 开始）。 */
function strictlyBefore(a, b) {
  if (!hasInterval(a) || !hasInterval(b)) return false;
  return a.t1 <= b.t0;
}

/** 规范序里的比较键：先按类型、再按名字、最后按序号。 */
function compareEvents(a, b) {
  if (a.kind !== b.kind) return a.kind < b.kind ? -1 : 1;
  if (a.name !== b.name) return a.name < b.name ? -1 : 1;
  return a.seq - b.seq;
}

/** 解析一条显式依赖（数字 = seq，字符串 = 步骤名 → 最近一个同名且更早的步骤）。 */
function resolveDependency(dep, currentSeq, list) {
  if (typeof dep === 'number' && Number.isFinite(dep)) return dep;
  if (typeof dep === 'string') {
    let found = null;
    for (const e of list) {
      if (e.seq < currentSeq && e.name === dep) found = e.seq;
    }
    return found;
  }
  return null;
}

/**
 * 从候选前驱里挑出**极大元**（cover 集）。
 *
 * 为什么需要约简：串行执行的 N 个步骤，第 i 个有 i-1 个前驱，
 * 全存下来是 O(N²) 的内存。而且它们是传递冗余的 ——
 * 只要"最后一个前驱"被正确执行，更早的前驱按归纳法也已被执行。
 *
 * 做法：候选按 t1 升序排列，从后往前扫，维护后缀里出现过的最大 t0。
 * 若后缀最大 t0 >= 当前候选的 t1，说明存在一个更晚的候选与它不重叠，
 * 当前候选被它覆盖（可以丢）；否则它就是极大元。
 */
function coverOf(candidates) {
  const sorted = [...candidates].sort((x, y) => x.t1 - y.t1);
  const cover = [];
  let maxT0 = -Infinity;
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const c = sorted[i];
    if (maxT0 >= c.t1) continue; // 被更晚的候选覆盖
    cover.push(c);
    if (c.t0 > maxT0) maxT0 = c.t0;
  }
  return cover;
}

/** 线性计划：没有时间信息时的降级方案，语义与 v0.1.0 的游标完全一致。 */
function linearPlan(list) {
  const bySeq = new Map(list.map((e) => [e.seq, e]));
  const predecessors = new Map();
  for (let i = 0; i < list.length; i += 1) {
    predecessors.set(list[i].seq, i === 0 ? [] : [list[i - 1].seq]);
  }
  return {
    mode: 'linear',
    events: list,
    recordedEvents: list,
    bySeq,
    order: list.map((e) => e.seq),
    predecessors,
    concurrent: new Map(list.map((e) => [e.seq, []])),
    groups: [],
  };
}

/**
 * 建立执行计划。
 *
 * @param {object[]} events 步骤事件（至少要有 seq / kind / name）
 * @returns {object} plan
 */
export function buildPlan(events) {
  const list = (events ?? []).filter((e) => e && typeof e.seq === 'number');
  if (list.length === 0) {
    return {
      mode: 'empty',
      events: [],
      bySeq: new Map(),
      order: [],
      predecessors: new Map(),
      concurrent: new Map(),
      groups: [],
    };
  }
  // 全部事件都有时间区间才走偏序路径；只要有一个缺，就整体降级为线性链。
  // 混用会让"哪些事件之间有约束"变得不可判定，宁可用旧语义也不要误判。
  const timed = list.every(hasInterval);
  return timed ? timedPlan(list) : linearPlan(list);
}

/** 带时间信息的偏序计划。 */
function timedPlan(list) {
  const bySeq = new Map(list.map((e) => [e.seq, e]));

  // --- 声明过的依赖（显式 dependsOn + 父子关系） ---
  const declared = new Map(list.map((e) => [e.seq, new Set()]));
  for (const e of list) {
    for (const dep of e.dependsOn ?? []) {
      const depSeq = resolveDependency(dep, e.seq, list);
      if (depSeq !== null && bySeq.has(depSeq)) declared.get(e.seq).add(depSeq);
    }
    if (e.parent !== null && e.parent !== undefined && bySeq.has(e.parent)) {
      declared.get(e.seq).add(e.parent);
    }
  }
  // 反向也查一遍：父子关系是双向可判的
  for (const e of list) {
    if (e.parent !== null && e.parent !== undefined && bySeq.has(e.parent)) {
      declared.get(e.parent).add(e.seq);
    }
  }

  // --- 并发关系：时间重叠，且没有任何声明过的依赖 ---
  const concurrent = new Map(list.map((e) => [e.seq, new Set()]));
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const a = list[i];
      const b = list[j];
      if (declared.get(a.seq).has(b.seq) || declared.get(b.seq).has(a.seq)) continue;
      if (!intervalsOverlap(a, b)) continue;
      concurrent.get(a.seq).add(b.seq);
      concurrent.get(b.seq).add(a.seq);
    }
  }

  // --- 必要前驱：时间上确实在前的事件（取极大元）+ 声明过的依赖 ---
  const predecessors = new Map();
  for (const e of list) {
    const timeCandidates = list.filter((f) => f.seq !== e.seq && strictlyBefore(f, e));
    const cover = coverOf(timeCandidates);
    const preds = new Set(cover.map((c) => c.seq));
    for (const dep of declared.get(e.seq)) preds.add(dep);
    predecessors.set(e.seq, [...preds].sort((x, y) => x - y));
  }

  // --- 规范序：拓扑排序，并发组内用字典序 tie-break ---
  const order = topoOrder(list, bySeq, predecessors);
  if (order === null) {
    // 理论上不该有环（时间序 + 父子 + 显式依赖都是 DAG）。
    // 真出现环说明数据异常，降级为线性链而不是产出错误结论。
    return linearPlan(list);
  }

  // --- 并发簇：并发关系的连通分量，仅用于报告展示 ---
  const groups = clusterBy(list, concurrent);

  return {
    mode: 'partial-order',
    events: order.map((seq) => bySeq.get(seq)),
    // 录制时的**完成顺序**（数组序）。规范序是分析用的归一化结果，
    // 只有完成顺序才是"录制当时实际发生了什么"的忠实记录 ——
    // 判断"回放有没有换顺序"要跟它比，不是跟规范序比。
    recordedEvents: list,
    bySeq,
    order,
    predecessors,
    concurrent,
    groups,
  };
}

/**
 * 拓扑排序。同一时刻就绪的节点里取字典序最小者，
 * 保证并发组内的线性化是唯一的、可复现的。
 * @returns {number[]|null} 有环时返回 null
 */
function topoOrder(list, bySeq, predecessors) {
  const indegree = new Map();
  const dependents = new Map(list.map((e) => [e.seq, []]));
  for (const e of list) {
    const preds = predecessors.get(e.seq) ?? [];
    indegree.set(e.seq, preds.length);
    for (const p of preds) dependents.get(p).push(e.seq);
  }

  const ready = list.filter((e) => indegree.get(e.seq) === 0).map((e) => e.seq);
  const result = [];
  while (ready.length > 0) {
    ready.sort((a, b) => compareEvents(bySeq.get(a), bySeq.get(b)));
    const seq = ready.shift();
    result.push(seq);
    for (const dep of dependents.get(seq)) {
      const left = indegree.get(dep) - 1;
      indegree.set(dep, left);
      if (left === 0) ready.push(dep);
    }
  }
  return result.length === list.length ? result : null;
}

/** 并发关系的连通分量（并发簇）。 */
function clusterBy(list, concurrent) {
  const parent = new Map(list.map((e) => [e.seq, e.seq]));
  const find = (x) => {
    let root = x;
    while (parent.get(root) !== root) root = parent.get(root);
    let cur = x;
    while (parent.get(cur) !== root) {
      const next = parent.get(cur);
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(ra, rb);
  };
  for (const e of list) {
    for (const other of concurrent.get(e.seq) ?? []) union(e.seq, other);
  }
  const buckets = new Map();
  for (const e of list) {
    const root = find(e.seq);
    if (!buckets.has(root)) buckets.set(root, []);
    buckets.get(root).push(e.seq);
  }
  // 只保留真正并发（两个及以上成员）的簇，单点不算
  return [...buckets.values()]
    .filter((g) => g.length > 1)
    .map((g) => g.sort((a, b) => a - b));
}

/**
 * 计划的可读摘要，用于报告与 JSON 输出。
 */
export function summarizePlan(plan) {
  if (!plan) return null;
  const concurrentPairs = [];
  for (const [seq, others] of plan.concurrent ?? new Map()) {
    for (const other of others) {
      if (seq < other) concurrentPairs.push([seq, other]);
    }
  }
  return {
    mode: plan.mode,
    steps: plan.events.length,
    concurrentPairs: concurrentPairs.length,
    groups: (plan.groups ?? []).map((g) => [...g].sort((a, b) => a - b)),
  };
}
