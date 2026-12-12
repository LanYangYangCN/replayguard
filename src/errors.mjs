/**
 * 统一异常类型。
 *
 * 单独成文件是为了避免 recorder / replayer 互相 import 形成环。
 * 本模块是叶子模块。
 */

export class ReplayGuardError extends Error {
  constructor(message, code = 'RG000', details = {}) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.details = details;
  }
}

/** 回放时输入与录制不一致 —— 代码已经改了，录制的输出不再适用。 */
export class ReplayDivergenceError extends ReplayGuardError {
  constructor(message, details = {}) {
    super(message, 'RG010', details);
  }
}

/** 回放请求了一个录制里不存在的步骤 —— 若放行就会静默走真实调用。 */
export class ReplayMissingStepError extends ReplayGuardError {
  constructor(message, details = {}) {
    super(message, 'RG011', details);
  }
}

/** 录制时这个步骤就是失败的，回放如实重放这次异常。 */
export class ReplayRecordedError extends ReplayGuardError {
  constructor(message, details = {}) {
    super(message, 'RG002', details);
  }
}

/** 轨迹被篡改或格式非法。 */
export class TrajectoryIntegrityError extends ReplayGuardError {
  constructor(message, details = {}) {
    super(message, 'RG001', details);
  }
}
