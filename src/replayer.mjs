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
  ENTROPY_LEAK: 'RG020',
});

/** 回放过程中每一步的来源状态。 */
export const STEP_STATUS = Object.freeze({
  REPLAYED: 'replayed', // 输入完全一致，输出来自录制
  DIVERGED: 'diverged', // 输入变了，输出仍取自录制 —— 不可信
  REORDERED: 'reordered', // 顺序变了，输出仍取自录制 —— 不可信
  MISSING: 'missing', // 录制里没有这一步，无输出
  UNREACHABLE: 'unreachable', // 录制里有这一步但回放没走到
});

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

    /** 发现的列表 */
    this.findings = [];
    /** 每一步的来源记录 */
    this.provenance = [];
    /** 回放期间对外提供的熵值 */
    this.entropyServed = [];

    this.cursor = 0;
    this.ledgerCursor = 0;
    this.stepStack = [];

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
    const entry = this.ledger[this.ledgerCursor];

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

    this.ledgerCursor += 1;
    const value = restoreEntropyValue(entry.value);
    this.entropyServed.push({ source, value, ledgerIndex: entry.idx });
    return value;
  }

  /** 跳过归属于某个步骤的熵记录（它们在录制时是 thunk 内部消费的）。 */
  skipEntropyOfStep(seq) {
    while (this.ledgerCursor < this.ledger.length && this.ledger[this.ledgerCursor].step === seq) {
      this.ledgerCursor += 1;
    }
  }

  /** 在 cursor 之后找到第一个 (kind, name) 匹配的事件。 */
  findMatchAfter(cursor, kind, name) {
    for (let i = cursor; i < this.events.length; i += 1) {
      const ev = this.events[i];
      if (ev.kind === kind && ev.name === name) return i;
    }
    return -1;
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

    const expected = this.events[this.cursor];
    let matchedIndex = -1;
    let status = STEP_STATUS.MISSING;

    if (!expected) {
      this.addFinding({
        code: FINDING_CODES.STEP_MISSING,
        rule: 'STEP_MISSING',
        severity: 'error',
        message: `录制在第 ${this.cursor} 步就结束了，重放却还要执行 "${name}"`,
        details: { kind, name, cursor: this.cursor },
      });
      if (this.policy === 'throw') {
        throw new ReplayMissingStepError(
          `录制已结束，重放却请求了步骤 "${name}"（不会发起真实调用）`,
          { kind, name, cursor: this.cursor },
        );
      }
      this.provenance.push({
        index: this.provenance.length,
        seq: null,
        kind,
        name,
        status,
        inputHash: hashValue(inputs),
        recordedInputHash: null,
        recordedOutputHash: null,
        recordedInputs: null,
        actualInputs: canonicalize(inputs),
      });
      this.cursor += 1;
      return undefined;
    }

    if (expected.kind === kind && expected.name === name) {
      matchedIndex = this.cursor;
      status = STEP_STATUS.REPLAYED;
    } else {
      const later = this.findMatchAfter(this.cursor + 1, kind, name);
      if (later >= 0) {
        matchedIndex = later;
        status = STEP_STATUS.REORDERED;
        this.addFinding({
          code: FINDING_CODES.STEP_ORDER,
          rule: 'STEP_ORDER_CHANGED',
          severity: 'error',
          message:
            `步骤顺序变了：录制里第 ${this.cursor} 步是 "${expected.kind}:${expected.name}"，` +
            `重放却先执行了 "${kind}:${name}"`,
          details: {
            expected: { seq: expected.seq, kind: expected.kind, name: expected.name },
            actual: { kind, name },
            fromIndex: this.cursor,
            toIndex: later,
          },
        });
        if (this.policy === 'throw') {
          throw new ReplayDivergenceError(
            `步骤顺序变了：录制第 ${this.cursor} 步应为 "${expected.name}"，实际执行了 "${name}"`,
            { kind, name },
          );
        }
        // 被跳过的录制步骤记为不可达
        for (let i = this.cursor; i < later; i += 1) {
          const skipped = this.events[i];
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
      } else {
        this.addFinding({
          code: FINDING_CODES.STEP_MISSING,
          rule: 'STEP_MISSING',
          severity: 'error',
          message:
            `录制里没有 "${kind}:${name}" 这一步（录制第 ${this.cursor} 步是 ` +
            `"${expected.kind}:${expected.name}"）—— 若放行就会发起真实调用`,
          details: { kind, name, cursor: this.cursor, expectedName: expected.name },
        });
        if (this.policy === 'throw') {
          throw new ReplayMissingStepError(
            `录制里没有 "${kind}:${name}" 这一步（不会发起真实调用）`,
            { kind, name },
          );
        }
        this.provenance.push({
          index: this.provenance.length,
          seq: null,
          kind,
          name,
          status,
          inputHash: hashValue(inputs),
          recordedInputHash: null,
          recordedOutputHash: null,
          recordedInputs: null,
          actualInputs: canonicalize(inputs),
        });
        this.cursor += 1;
        return undefined;
      }
    }

    const matched = this.events[matchedIndex];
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

    this.cursor = matchedIndex + 1;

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
    while (this.cursor < this.events.length) {
      const ev = this.events[this.cursor];
      this.provenance.push({
        index: this.provenance.length,
        seq: ev.seq,
        kind: ev.kind,
        name: ev.name,
        status: STEP_STATUS.UNREACHABLE,
        inputHash: null,
        recordedInputHash: ev.inputHash,
        recordedOutputHash: ev.outputHash,
        recordedInputs: ev.inputs,
        actualInputs: null,
      });
      this.addFinding({
        code: FINDING_CODES.STEP_UNREACHABLE,
        rule: 'STEP_UNREACHABLE',
        severity: 'warn',
        message: `录制的步骤 "${ev.name}" 在重放中没有被执行`,
        details: { seq: ev.seq, kind: ev.kind, name: ev.name },
      });
      this.skipEntropyOfStep(ev.seq);
      this.cursor += 1;
    }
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
