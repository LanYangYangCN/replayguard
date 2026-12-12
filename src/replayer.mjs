/**
 * 回放器（Replayer）—— 本项目的心脏。
 *
 * 核心立场：**回放的忠实性是一个需要被证明的命题，而不是一个可以假设的前提。**
 *
 * 现有的录制/回放工具（Chronicle / Tapedeck / Retrace / OrcaReplay / AgentTape）
 * 都默认"回放 = 原运行"。这个假设在四种情况下会悄悄失效：
 *
 *   1. 输入漂移（RG010）
 *      你改了 prompt 或工具参数构造，代码现在传给边界另一侧的输入变了。
 *      录制的输出是基于**旧输入**算出来的，继续返回它就是在撒谎。
 *
 *   2. 步骤失配 / 顺序错乱（RG011 / RG013）
 *      回放请求了一个录制里没有的步骤。若放行，程序就会去发起真实调用；
 *      这条轨迹从此混杂了"录制的"和"真实的"数据，结论全部作废。
 *
 *   3. 熵泄漏（RG020）
 *      时间/随机数没有被录制或被绕过使用，同一份代码重放两次结果不同。
 *
 *   4. 记录被改（RG001）
 *      轨迹是证据。被手改过的证据不能用来下结论。
 *
 * 因此 replayguard 的回放**永不执行** thunk：它只做"取出并核对"。
 * 缺失的步骤返回 undefined 并被记为发现，绝不静默降级成 live 调用。
 */

import { canonicalize, hashValue } from './canonical.mjs';
import { installEntropy, fallbackEntropyValue, restoreEntropyValue } from './entropy.mjs';
import { buildPlan } from './concurrency.mjs';
import {
  ReplayDivergenceError,
  ReplayMissingStepError,
  ReplayRecordedError,
} from './errors.mjs';
import {
  ITEM_ENTROPY,
  ITEM_EVENT,
  selectEntropy,
  selectEvents,
  verifyChain,
} from './trajectory.mjs';

export const FINDING_CODES = Object.freeze({
  TAMPERED: 'RG001',
  INPUT_DRIFT: 'RG010',
  STEP_MISSING: 'RG011',
  STEP_UNREACHABLE: 'RG012',
  STEP_ORDER: 'RG013',
  STEP_REPEATED: 'RG014',
  STEP_SKIPPED: 'RG015',
  CONCURRENT_REORDER: 'RG016',
  ENTROPY_LEAK: 'RG020',
});

/** 回放过程中每一步的来源状态。 */
export const STEP_STATUS = Object.freeze({
  REPLAYED: 'replayed', // 输入完全一致，输出来自录制
  DIVERGED: 'diverged', // 输入变了，输出仍取自录制 —— 不可信
  REORDERED: 'reordered', // 顺序变了，输出仍取自录制 —— 不可信
  CONCURRENT: 'concurrent', // 与录制并发的一步换了先后 —— 无害的调度抖动
  MISSING: 'missing', // 录制里没有这一步，无输出
  UNREACHABLE: 'unreachable', // 录制里有这一步但回放没走到
});

/** 这些状态表示"这一步确实被回放出来了"。 */
export function isReplayedStatus(status) {
  return status === STEP_STATUS.REPLAYED || status === STEP_STATUS.CONCURRENT;
}

export class Replayer {
  /**
   * @param {object} options
   * @param {{header:object, items:object[]}} options.trajectory 已解析的轨迹
   * @param {'collect'|'throw'} [options.policy]
   *   collect：跑完整条轨迹，收集全部发现（CI 门禁用）
   *   throw：第一个问题立刻抛错（交互式调试用）
   */
  constructor(options = {}) {
    const { trajectory, policy = 'collect' } = options;
    if (!trajectory || !Array.isArray(trajectory.items)) {
      throw new TypeError('Replayer 需要一个 { header, items } 形式的轨迹对象');
    }
    if (policy !== 'collect' && policy !== 'throw') {
      throw new TypeError(`未知的回放策略 "${policy}"（可选：collect / throw）`);
    }

    this.policy = policy;
    this.header = trajectory.header;
    this.items = trajectory.items;
    this.events = selectEvents(trajectory.items);
    this.ledger = selectEntropy(trajectory.items);

    /**
     * v0.2.0：执行计划。
     *
     * 步骤序列**不是线性的**。并发步骤之间没有因果关系，
     * 谁先结束只取决于调度。因此匹配不能靠"数组下标 + 游标"，
     * 要靠偏序：只有前置步骤都执行完了，这一步才可以被回放。
     *
     * 没有时间信息的老轨迹（v1）会自动降级成线性链，语义与 v0.1.0 一致。
     */
    this.plan = buildPlan(this.events);

    /** 已被回放命中的步骤 seq */
    this.consumed = new Set();
    /** 因顺序错乱被跳过的步骤 seq（之后再出现即视为冲突） */
    this.unreachable = new Set();

    /** 发现的列表 */
    this.findings = [];
    /** 每一步的来源记录 */
    this.provenance = [];
    /** 回放期间对外提供的熵值 */
    this.entropyServed = [];

    this.cursor = 0;
    this.ledgerCursor = 0;
    this.stepStack = [];

    /**
     * 熵账本的消费状态。
     *
     * v0.1.0 用"游标 + 连续跳过"来消费账本：跳过步骤 S 时，
     * 只跳过账本**开头连续**属于 S 的条目。并发下这会错位 ——
     * S 的熵条目可能夹在别的步骤的条目中间（谁先结束谁先进数组），
     * 于是 S 的条目没被跳过，后面步骤的熵就串位了，
     * 回放会误报「熵源换了位置」。
     *
     * v0.2.0 改成**逐条标记**：每个条目各自记是否已被消费，
     * 跳过一个步骤就是把它的所有条目一次性标记掉，与它们在数组里的位置无关。
     */
    this.ledgerConsumed = new Array(this.ledger.length).fill(false);
    this.ledgerPos = 0;

    // 证据链先验一遍：被改过的记录后面的一切结论都不成立
    const integrity = verifyChain(this.items, this.header.hash);
    if (!integrity.ok) {
      this.addFinding({
        code: FINDING_CODES.TAMPERED,
        rule: 'TRAJECTORY_TAMPERED',
        severity: 'error',
        message: integrity.reason,
        details: { brokenAt: integrity.brokenAt },
      });
    }
    this.integrity = integrity;

    this.entropy = installEntropy((source, computeReal) => {
      return this.serveEntropy(source, computeReal);
    });
  }

  // ---------------------------------------------------------------- 内部

  addFinding(finding) {
    this.findings.push({
      severity: 'error',
      ...finding,
    });
    return finding;
  }

  /** 回放期间提供熵值：严格按录制顺序发牌，发完就是泄漏。 */
  serveEntropy(source, computeReal) {
    void computeReal; // 回放模式永远不碰真实熵

    // 跳过已被标记掉的条目（属于已回放步骤内部的熵）
    while (this.ledgerPos < this.ledger.length && this.ledgerConsumed[this.ledgerPos]) {
      this.ledgerPos += 1;
    }
    const entry = this.ledgerPos < this.ledger.length ? this.ledger[this.ledgerPos] : null;

    if (!entry) {
      this.addFinding({
        code: FINDING_CODES.ENTROPY_LEAK,
        rule: 'ENTROPY_LEDGER_EXHAUSTED',
        severity: 'error',
        message: `重放期间读取了 ${source}，但录制里没有可对应的熵记录 —— 回放已不可复现`,
        details: { source, ledgerCursor: this.ledgerCursor },
      });
      return fallbackEntropyValue(source);
    }

    if (entry.step !== null) {
      this.addFinding({
        code: FINDING_CODES.ENTROPY_LEAK,
        rule: 'ENTROPY_MISATTRIBUTED',
        severity: 'error',
        message:
          `录制时 ${entry.source} 是在步骤 ${entry.step} 内部被读取的，` +
          `重放时却在步骤外读取 —— 代码结构已经变了`,
        details: { source: entry.source, requestedSource: source, step: entry.step },
      });
    } else if (entry.source !== source) {
      this.addFinding({
        code: FINDING_CODES.ENTROPY_LEAK,
        rule: 'ENTROPY_SOURCE_MISMATCH',
        severity: 'error',
        message:
          `录制时此处是 ${entry.source}，重放时却读的是 ${source} —— ` +
          '同一位置换了熵源，录制值已失效',
        details: { recordedSource: entry.source, requestedSource: source },
      });
    }

    this.ledgerConsumed[this.ledgerPos] = true;
    this.ledgerPos += 1;
    this.ledgerCursor += 1;
    const value = restoreEntropyValue(entry.value);
    this.entropyServed.push({ source, value, ledgerIndex: entry.idx });
    return value;
  }

  /**
   * 跳过归属于某个步骤的熵记录（它们在录制时是 thunk 内部消费的）。
   *
   * 逐条标记而不是"跳过开头连续的一段" —— 并发步骤的熵条目在数组里是交错的，
   * 连续跳会漏掉夹在中间的条目。
   */
  skipEntropyOfStep(seq) {
    for (let i = 0; i < this.ledger.length; i += 1) {
      if (this.ledger[i].step === seq) this.ledgerConsumed[i] = true;
    }
  }

  // ---------------------------------------------------------------- 偏序匹配

  /** 某个步骤的前置步骤是否都已执行。 */
  predecessorsSatisfied(event) {
    const preds = this.plan.predecessors.get(event.seq) ?? [];
    for (const p of preds) {
      if (!this.consumed.has(p)) return false;
    }
    return true;
  }

  /** 某个步骤还有哪些前置步骤没被执行（传递闭包）。 */
  unmetPredecessors(event) {
    const seen = new Set();
    const stack = [...(this.plan.predecessors.get(event.seq) ?? [])];
    while (stack.length > 0) {
      const seq = stack.pop();
      if (seen.has(seq)) continue;
      seen.add(seq);
      for (const p of this.plan.predecessors.get(seq) ?? []) stack.push(p);
    }
    return [...seen].filter((s) => !this.consumed.has(s)).sort((a, b) => a - b);
  }

  /** 两个步骤是不是在同一并发簇里（录制时它们之间就没有因果关系）。 */
  sameCluster(seqA, seqB) {
    for (const group of this.plan.groups ?? []) {
      if (group.includes(seqA) && group.includes(seqB)) return true;
    }
    return false;
  }

  /** 把被越过的前置步骤标记为不可达。 */
  markUnreachable(seqList) {
    for (const seq of seqList) {
      const skipped = this.plan.bySeq.get(seq);
      if (!skipped) continue;
      this.unreachable.add(seq);
      this.provenance.push({
        index: this.provenance.length,
        seq: skipped.seq,
        kind: skipped.kind,
        name: skipped.name,
        status: STEP_STATUS.UNREACHABLE,
        inputHash: null,
        recordedInputHash: skipped.inputHash,
        recordedOutputHash: skipped.outputHash,
        recordedInputs: skipped.inputs,
        actualInputs: null,
      });
      this.addFinding({
        code: FINDING_CODES.STEP_UNREACHABLE,
        rule: 'STEP_UNREACHABLE',
        severity: 'warn',
        message: `录制的步骤 "${skipped.name}" 在重放中没有被执行`,
        details: { seq: skipped.seq, kind: skipped.kind, name: skipped.name },
      });
      this.skipEntropyOfStep(skipped.seq);
    }
  }

  // ---------------------------------------------------------------- 公开

  /**
   * 回放一个边界穿越。
   *
   * @param {'llm'|'tool'|'io'|'other'} kind
   * @param {string} name
   * @param {any} inputs 本次运行真正产生的输入
   * @param {() => any} fn 真实实现 —— **回放时永远不会被执行**
   */
  async step(kind, name, inputs, fn) {
    void fn;

    const pending = this.plan.events.filter((e) => !this.consumed.has(e.seq));
    const candidates = pending.filter(
      (e) => e.kind === kind && e.name === name && !this.unreachable.has(e.seq),
    );

    if (candidates.length === 0) {
      this.reportUnmatchable(kind, name, pending, inputs);
      return undefined;
    }

    const ready = candidates.filter((e) => this.predecessorsSatisfied(e));

    let matched;
    let status;

    if (ready.length === 0) {
      // 候选都还有没走完的前置步骤 —— 依赖顺序真的被破坏了。
      // 注意这和"并发重排"是两回事：并发重排的前置步骤是**已满足**的。
      matched = candidates[0];
      status = STEP_STATUS.REORDERED;
      const unmet = this.unmetPredecessors(matched);
      const expected = unmet.length > 0 ? this.plan.bySeq.get(unmet[0]) : null;
      const expectedLabel = expected
        ? `${expected.kind}:${expected.name}`
        : `${matched.kind}:${matched.name}`;
      this.addFinding({
        code: FINDING_CODES.STEP_ORDER,
        rule: 'STEP_ORDER_CHANGED',
        severity: 'error',
        message:
          `步骤顺序变了：录制要求先执行 "${expectedLabel}"，` +
          `重放却先执行了 "${kind}:${name}"`,
        details: {
          expected: expected
            ? { seq: expected.seq, kind: expected.kind, name: expected.name }
            : { seq: matched.seq, kind: matched.kind, name: matched.name },
          actual: { kind, name },
          matched: { seq: matched.seq, kind: matched.kind, name: matched.name },
          unmetPredecessors: unmet,
        },
      });
      if (this.policy === 'throw') {
        throw new ReplayDivergenceError(
          `步骤顺序变了：录制要求先执行 "${expectedLabel}"，实际先执行了 "${name}"`,
          { kind, name },
        );
      }
      this.markUnreachable(unmet);
    } else {
      matched = ready[0];
      // 是不是一次"并发重排"？
      // 基准是**录制的完成顺序**（录制当时实际发生的先后），
      // 不是内部归一化用的规范序 —— 后者是分析产物，拿它当基准会得出
      // "什么都没变"的假象。
      const recordedPending = this.plan.recordedEvents.filter(
        (e) => !this.consumed.has(e.seq) && !this.unreachable.has(e.seq),
      );
      const expectedFirst = recordedPending[0];
      if (
        expectedFirst &&
        expectedFirst.seq !== matched.seq &&
        this.sameCluster(expectedFirst.seq, matched.seq)
      ) {
        // 录制时它们本来就并发（时间区间重叠，没有因果关系）——
        // 顺序抖动不影响保真性，只记一条提示，不阻断。
        status = STEP_STATUS.CONCURRENT;
        this.addFinding({
          code: FINDING_CODES.CONCURRENT_REORDER,
          rule: 'CONCURRENT_REORDER',
          severity: 'info',
          message:
            `步骤 "${name}" 与 "${expectedFirst.name}" 在录制时是并发的（时间区间重叠，没有因果关系），` +
            '回放里换了先后顺序 —— 属于调度抖动，不影响保真性',
          details: {
            first: {
              seq: expectedFirst.seq,
              kind: expectedFirst.kind,
              name: expectedFirst.name,
            },
            second: { seq: matched.seq, kind: matched.kind, name: matched.name },
          },
        });
      } else {
        status = STEP_STATUS.REPLAYED;
      }
    }

    const actualInputHash = hashValue(inputs);
    const inputHash = matched.inputHash;

    if (actualInputHash !== inputHash) {
      status = status === STEP_STATUS.REORDERED ? STEP_STATUS.REORDERED : STEP_STATUS.DIVERGED;
      this.addFinding({
        code: FINDING_CODES.INPUT_DRIFT,
        rule: 'INPUT_DRIFT',
        severity: 'error',
        message:
          `步骤 "${name}" 的输入与录制不一致 —— 录制的输出对应的是旧输入，` +
          '继续返回它等同于伪造证据',
        details: {
          seq: matched.seq,
          kind,
          name,
          recordedInputHash: inputHash,
          actualInputHash,
        },
      });
      if (this.policy === 'throw') {
        throw new ReplayDivergenceError(
          `步骤 "${name}" 的输入已改变（录制 ${inputHash.slice(0, 8)} → 现在 ${actualInputHash.slice(0, 8)}）`,
          { seq: matched.seq, kind, name, recordedInputHash: inputHash, actualInputHash },
        );
      }
    }

    this.skipEntropyOfStep(matched.seq);

    this.provenance.push({
      index: this.provenance.length,
      seq: matched.seq,
      kind,
      name,
      status,
      inputHash: actualInputHash,
      recordedInputHash: inputHash,
      recordedOutputHash: matched.outputHash,
      recordedInputs: matched.inputs,
      actualInputs: canonicalize(inputs),
    });

    this.consumed.add(matched.seq);
    this.cursor = this.consumed.size;

    if (!matched.ok) {
      const err = new ReplayRecordedError(
        `录制的步骤 "${name}" 当时就是失败的：${matched.error?.message ?? '未知错误'}`,
        { seq: matched.seq, kind, name, recordedError: matched.error },
      );
      err.recordedError = matched.error;
      throw err;
    }

    return matched.output;
  }

  /**
   * 报告"这一步在录制里对不上"。
   *
   * 分三种情形，不能混成一条消息 —— 混了就没法判断是代码改了还是工具错了：
   *   - 录制里根本没有这一步（RG011）
   *   - 录制里有，但已经回放过了（RG014，同一步执行了两次）
   *   - 录制里有，但因顺序错乱被跳过（RG015）
   */
  reportUnmatchable(kind, name, pending, inputs) {
    const alreadyUsed = this.plan.events.find(
      (e) => this.consumed.has(e.seq) && e.kind === kind && e.name === name,
    );
    const skipped = this.plan.events.find(
      (e) => this.unreachable.has(e.seq) && e.kind === kind && e.name === name,
    );

    let code = FINDING_CODES.STEP_MISSING;
    let rule = 'STEP_MISSING';
    let message;

    if (alreadyUsed) {
      code = FINDING_CODES.STEP_REPEATED;
      rule = 'STEP_REPEATED';
      message =
        `步骤 "${kind}:${name}" 在录制里只出现过一次（seq=${alreadyUsed.seq}），` +
        '回放却执行了第二次';
    } else if (skipped) {
      code = FINDING_CODES.STEP_SKIPPED;
      rule = 'STEP_SKIPPED';
      message =
        `步骤 "${kind}:${name}" 在录制里存在（seq=${skipped.seq}），` +
        '但前面发生了顺序错乱、它已经被跳过，回放却又执行了它';
    } else if (pending.length > 0) {
      message =
        `录制里没有 "${kind}:${name}" 这一步（录制接下来是 ` +
        `"${pending[0].kind}:${pending[0].name}"）—— 若放行就会发起真实调用`;
    } else {
      message =
        `录制在走完 ${this.plan.events.length} 步后就结束了，` +
        `重放却还要执行 "${name}"`;
    }

    this.addFinding({
      code,
      rule,
      severity: 'error',
      message,
      details: { kind, name },
    });
    if (this.policy === 'throw') {
      throw new ReplayMissingStepError(`${message}（不会发起真实调用）`, { kind, name });
    }

    this.provenance.push({
      index: this.provenance.length,
      seq: null,
      kind,
      name,
      status: STEP_STATUS.MISSING,
      inputHash: hashValue(inputs),
      recordedInputHash: null,
      recordedOutputHash: null,
      recordedInputs: null,
      actualInputs: canonicalize(inputs),
    });
  }

  llm(name, inputs, fn) {
    return this.step('llm', name, inputs, fn);
  }

  tool(name, inputs, fn) {
    return this.step('tool', name, inputs, fn);
  }

  io(name, inputs, fn) {
    return this.step('io', name, inputs, fn);
  }

  /** 回放结束后的收尾检查：录制里还有没走到的步骤。 */
  finalize() {
    const remaining = this.plan.events.filter(
      (e) => !this.consumed.has(e.seq) && !this.unreachable.has(e.seq),
    );
    this.markUnreachable(remaining.map((e) => e.seq));
    return this;
  }

  /** 第一个发生偏离的步骤（按重放顺序）。 */
  firstDivergence() {
    return (
      this.provenance.find(
        (p) => p.status === STEP_STATUS.DIVERGED || p.status === STEP_STATUS.REORDERED,
      ) ?? null
    );
  }

  dispose() {
    this.entropy.restore();
  }
}

/**
 * 便捷入口：创建回放器并执行 fn。
 * @template T
 * @param {object} options
 * @param {(replayer: Replayer) => Promise<T>} fn
 * @returns {Promise<{result:T, replayer:Replayer}>}
 */
export async function replay(options, fn) {
  const replayer = new Replayer(options);
  try {
    const result = await fn(replayer);
    return { result, replayer };
  } finally {
    replayer.dispose();
  }
}
