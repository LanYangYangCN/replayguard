/**
 * 录制器（Recorder）。
 *
 * 把 agent 的"边界穿越"——一次 LLM 调用、一次工具调用、一次 IO——
 * 记录成不可变的事件；同时把进程里的熵源接管下来，把时间/随机数
 * 也变成可重放的记录。
 *
 * 录制时**不会**改变被录制代码的行为：thunk 正常执行、异常照常抛出，
 * 熵源返回真实值。区别只在于"顺手把看到的东西记下来了"。
 *
 * 本模块依赖 trajectory.mjs / canonical.mjs / entropy.mjs / errors.mjs。
 */

import { installEntropy } from './entropy.mjs';
import { createEntropyItem, createEvent, createHeader, serializeTrajectory, buildChain } from './trajectory.mjs';

export class Recorder {
  /**
   * @param {{name?:string, meta?:object, agentVersion?:string|null, startedAt?:string|null}} [options]
   *   `startedAt` 可显式指定，用于让**头部与创世哈希**可复现（跨次 diff 轨迹时，
   *   不会因为头部时间戳变了而整条链的哈希全变）。显式传 `null` 表示不写时间戳；
   *   不传则用当前时间。
   *
   *   注意：固定 startedAt **不会**让整条轨迹逐字节相同 —— 条目里记的是 agent
   *   真实读到的熵值（时钟/随机数），两次运行本来就不一样，这是设计如此。
   */
  constructor(options = {}) {
    // 注意：不能用 `options.startedAt ?? new Date().toISOString()` ——
    // 那样显式传 null 和不传会混为一谈，无法表达"不要时间戳"。
    const hasStartedAt = Object.prototype.hasOwnProperty.call(options, 'startedAt');
    this.header = createHeader({
      name: options.name ?? null,
      startedAt: hasStartedAt ? options.startedAt : new Date().toISOString(),
      meta: options.meta ?? {},
      agentVersion: options.agentVersion ?? null,
    });

    /** 未入链的条目序列 */
    this.items = [];
    this.stepStack = [];
    this.seqCounter = 0;
    this.entropyCounter = 0;
    this.finished = false;

    this.entropy = installEntropy((source, computeReal) => {
      const real = computeReal();
      const step = this.stepStack.length > 0 ? this.stepStack[this.stepStack.length - 1] : null;
      this.items.push(
        createEntropyItem({ idx: this.entropyCounter++, source, value: real, step }),
      );
      return real;
    });
  }

  /** 当前正在执行的步骤序号（栈顶），没有则 null。 */
  get currentStep() {
    return this.stepStack.length > 0 ? this.stepStack[this.stepStack.length - 1] : null;
  }

  /**
   * 记录并执行一个边界穿越。
   *
   * @param {'llm'|'tool'|'io'|'other'} kind
   * @param {string} name 步骤名（同类步骤需可区分）
   * @param {any} inputs  传给边界另一侧的输入（会被完整记录并算指纹）
   * @param {() => any} fn 真正干活的函数
   * @returns {Promise<any>} fn 的返回值
   */
  async step(kind, name, inputs, fn) {
    if (typeof fn !== 'function') {
      throw new TypeError(`Recorder.step 需要一个函数作为第 4 个参数（步骤 "${name}"）`);
    }
    const seq = this.seqCounter;
    this.seqCounter += 1;
    this.stepStack.push(seq);

    let ok = true;
    let output = null;
    let error = null;
    let thrown = null;

    try {
      output = await fn();
    } catch (err) {
      ok = false;
      thrown = err;
      error = {
        name: err?.name ?? 'Error',
        message: err?.message ?? String(err),
      };
    } finally {
      this.stepStack.pop();
    }

    this.items.push(createEvent({ seq, kind, name, ok, inputs, output, error }));

    if (!ok) throw thrown;
    return output;
  }

  /** 记录一次 LLM 调用。 */
  llm(name, inputs, fn) {
    return this.step('llm', name, inputs, fn);
  }

  /** 记录一次工具调用。 */
  tool(name, inputs, fn) {
    return this.step('tool', name, inputs, fn);
  }

  /** 记录一次 IO 调用。 */
  io(name, inputs, fn) {
    return this.step('io', name, inputs, fn);
  }

  /** 结束录制并返回带哈希链的最终轨迹。 */
  finalize() {
    if (this.finished) return this;
    this.finished = true;
    this.chained = buildChain(this.items, this.header.hash);
    return this;
  }

  /** 序列化为 JSONL 文本。 */
  toJSONL() {
    this.finalize();
    return serializeTrajectory(this.header, this.chained);
  }

  /** 恢复熵源接管（正常情况下由 CLI 在退出时调用）。 */
  dispose() {
    this.entropy.restore();
  }
}

/**
 * 便捷入口：创建一个录制会话并执行 fn。
 * @template T
 * @param {object} options
 * @param {() => Promise<T>} fn
 * @returns {Promise<{result:T, recorder:Recorder}>}
 */
export async function record(options, fn) {
  const recorder = new Recorder(options);
  try {
    const result = await fn(recorder);
    return { result, recorder };
  } finally {
    recorder.dispose();
  }
}
