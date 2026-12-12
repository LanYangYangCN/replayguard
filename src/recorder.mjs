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

import { AsyncLocalStorage } from 'node:async_hooks';

import { installEntropy, rawNanos } from './entropy.mjs';
import {
  createEntropyItem,
  createEvent,
  createHeader,
  serializeTrajectory,
  buildChain,
  ITEM_EVENT,
} from './trajectory.mjs';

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
    this.seqCounter = 0;
    this.entropyCounter = 0;
    this.finished = false;

    /**
     * 异步上下文。用来回答两个问题：
     *   1. 这一步是**嵌套**在别的步骤里，还是和别的步骤**并发**？
     *   2. 这次熵访问发生在哪个步骤内部？
     *
     * 为什么不能用同步栈（v0.1.0 的做法）：
     *   `Promise.all([rec.tool('a'), rec.tool('b')])` 里，
     *   调用 `rec.tool('b')` 时 `a` 的 thunk 还挂着 ——
     *   同步栈顶仍然是 `a`，于是 `b` 被误判成 `a` 的子步骤，
     *   两个本该并发的步骤被写成了父子关系。
     *   AsyncLocalStorage 跟着**异步调用链**走：
     *   只有真正在 `a` 的 thunk 里调用的步骤才算 `a` 的孩子，
     *   并发发起的兄弟步骤上下文是空的。
     *
     * Node 内置（node:async_hooks），不引入任何三方依赖。
     */
    this.als = new AsyncLocalStorage();

    /**
     * 时序测量的零点。步骤的 t0 / t1 都是相对它的纳秒偏移。
     * 用的是不受接管影响的单调时钟（见 entropy.mjs 的 rawNanos）——
     * 时序是元数据，不能进熵账本，否则回放时账本会整体错位。
     */
    this.originNanos = rawNanos();

    this.entropy = installEntropy((source, computeReal) => {
      const real = computeReal();
      const step = this.currentStep;
      this.items.push(
        createEntropyItem({ idx: this.entropyCounter++, source, value: real, step }),
      );
      return real;
    });
  }

  /** 当前正在执行的步骤序号（异步上下文里的），没有则 null。 */
  get currentStep() {
    const store = this.als.getStore();
    return store && typeof store.step === 'number' ? store.step : null;
  }

  /**
   * 记录并执行一个边界穿越。
   *
   * @param {'llm'|'tool'|'io'|'other'} kind
   * @param {string} name 步骤名（同类步骤需可区分）
   * @param {any} inputs  传给边界另一侧的输入（会被完整记录并算指纹）
   * @param {() => any} fn 真正干活的函数
   * @param {{dependsOn?: Array<string|number>}} [options]
   *   `dependsOn` 显式声明本步骤依赖哪些前置步骤（步骤名或 seq）。
   *   时间区间能推断出大部分依赖，但两件事**同时开始**（比如同一个 tick 里
   *   发起的两个请求）时区间重叠、看不出先后，这时可以用它补一刀。
   * @returns {Promise<any>} fn 的返回值
   */
  async step(kind, name, inputs, fn, options = {}) {
    if (typeof fn !== 'function') {
      throw new TypeError(`Recorder.step 需要一个函数作为第 4 个参数（步骤 "${name}"）`);
    }
    const seq = this.seqCounter;
    this.seqCounter += 1;
    // 父步骤 = 当前异步上下文里的步骤（真嵌套才有，并发发起的兄弟是 null）
    const parent = this.currentStep;
    const dependsOn = this.resolveDependsOn(options?.dependsOn, seq);
    const t0 = rawNanos() - this.originNanos;

    let ok = true;
    let output = null;
    let error = null;
    let thrown = null;

    try {
      // 在异步上下文里执行 thunk：thunk 内部（含 await 之后）再发起的步骤
      // 会被认作本步骤的孩子，熵访问也会被归到本步骤名下。
      output = await this.als.run({ step: seq }, () => fn());
    } catch (err) {
      ok = false;
      thrown = err;
      error = {
        name: err?.name ?? 'Error',
        message: err?.message ?? String(err),
      };
    }

    const t1 = rawNanos() - this.originNanos;
    this.items.push(
      createEvent({ seq, kind, name, ok, inputs, output, error, t0, t1, parent, dependsOn }),
    );

    if (!ok) throw thrown;
    return output;
  }

  /**
   * 把 `dependsOn` 声明解析成具体的 seq 列表。
   *
   * 数字直接当 seq 用；字符串当步骤名，解析成**最近一个同名且更早**的步骤。
   * 只能引用已经完成的步骤 —— 并发中还没结束的步骤此刻还没有 seq。
   */
  resolveDependsOn(deps, currentSeq) {
    if (deps === null || deps === undefined) return [];
    const list = Array.isArray(deps) ? deps : [deps];
    const out = new Set();
    for (const dep of list) {
      if (typeof dep === 'number' && Number.isFinite(dep)) {
        out.add(dep);
        continue;
      }
      if (typeof dep === 'string') {
        let found = null;
        for (const item of this.items) {
          if (item.t === ITEM_EVENT && item.seq < currentSeq && item.name === dep) {
            found = item.seq;
          }
        }
        if (found !== null) out.add(found);
      }
    }
    return [...out].sort((a, b) => a - b);
  }

  /** 记录一次 LLM 调用。 */
  llm(name, inputs, fn, options) {
    return this.step('llm', name, inputs, fn, options);
  }

  /** 记录一次工具调用。 */
  tool(name, inputs, fn, options) {
    return this.step('tool', name, inputs, fn, options);
  }

  /** 记录一次 IO 调用。 */
  io(name, inputs, fn, options) {
    return this.step('io', name, inputs, fn, options);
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
