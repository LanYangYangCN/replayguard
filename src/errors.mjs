/**
 * 统一异常类型。
 *
 * 单独成文件是为了避免 recorder / replayer 互相 import 形成环。
 * 本模块是叶子模块。
 */

/**
 * 异常码登记表。
 *
 * 为什么要单独列一张表：异常码散落在各个类的构造器里，
 * 文档对账脚本就没法机械核对「README 里写的码 == 代码里真有的码」。
 * 把它们收进一张表，脚本才能直接读 —— 免得靠人记。
 */
export const ERROR_CODES = Object.freeze({
  GENERIC: 'RG000',
  TAMPERED: 'RG001',
  RECORDED_FAILURE: 'RG002',
  DIVERGED: 'RG010',
  MISSING_STEP: 'RG011',
});

/**
 * 不对应任何「发现」的异常码。
 *
 * 为什么需要单独列：绝大多数异常码都**指向一条真实存在的发现**
 * （ReplayDivergenceError.code === 'RG010' === FINDING_CODES.INPUT_DRIFT），
 * 文档对账脚本据此核查「有没有异常在指空气」。但有两个例外：
 *
 *   - `RG000` 是通用基类的兜底码，本来就不对应任何具体规则；
 *   - `RG002` 表示「录制时这一步就是失败的，回放如实重抛」——
 *     这是**正确行为**，不是一条「发现」。它若被当成发现报出来，
 *     反而会把「如实重抛失败」说成「出了个问题」。
 */
export const STANDALONE_ERROR_CODES = Object.freeze([
  ERROR_CODES.GENERIC,
  ERROR_CODES.RECORDED_FAILURE,
]);

export class ReplayGuardError extends Error {
  constructor(message, code = ERROR_CODES.GENERIC, details = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

/** 回放时输入与录制不一致 —— 代码已经改了，录制的输出不再适用。 */
export class ReplayDivergenceError extends ReplayGuardError {
  constructor(message, details = {}) {
    super(message, ERROR_CODES.DIVERGED, details);
  }
}

/** 回放请求了一个录制里不存在的步骤 —— 若放行就会静默走真实调用。 */
export class ReplayMissingStepError extends ReplayGuardError {
  constructor(message, details = {}) {
    super(message, ERROR_CODES.MISSING_STEP, details);
  }
}

/** 录制时这个步骤就是失败的，回放如实重放这次异常。 */
export class ReplayRecordedError extends ReplayGuardError {
  constructor(message, details = {}) {
    super(message, ERROR_CODES.RECORDED_FAILURE, details);
  }
}

/** 轨迹被篡改或格式非法。 */
export class TrajectoryIntegrityError extends ReplayGuardError {
  constructor(message, details = {}) {
    super(message, ERROR_CODES.TAMPERED, details);
  }
}
