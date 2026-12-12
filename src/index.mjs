/**
 * replayguard —— 智能体轨迹回放保真性门禁。
 *
 * 公开 API 汇总。核心心智模型见 README「它解决什么痛点」。
 */

export { Recorder, record } from './recorder.mjs';
import { isReplayedStatus } from './replayer.mjs';
export {
  Replayer,
  replay,
  FINDING_CODES,
  STEP_STATUS,
  isReplayedStatus,
} from './replayer.mjs';
export { judge, VERDICTS, EVIDENCE, exitCodeFor } from './verdict.mjs';
export { diffTrajectories, formatDiff, lcsAlign } from './diff.mjs';
export {
  buildPlan,
  summarizePlan,
  hasInterval,
  intervalsOverlap,
} from './concurrency.mjs';
export {
  auditSource,
  auditTrajectory,
  mergeFindings,
  stripLiterals,
  AUDIT_CODES,
} from './audit.mjs';
export {
  parseTrajectory,
  serializeTrajectory,
  verifyChain,
  buildChain,
  createHeader,
  selectEvents,
  selectEntropy,
  TRAJECTORY_VERSION,
} from './trajectory.mjs';
export { canonicalize, canonicalJson, hashValue, shortHash } from './canonical.mjs';
export {
  renderText,
  renderJson,
  renderJUnit,
  renderAuditText,
  renderDiffText,
} from './report.mjs';
export {
  installEntropy,
  ENTROPY_SOURCES,
  restoreEntropyValue,
  rawNanos,
} from './entropy.mjs';
export {
  ReplayGuardError,
  ReplayDivergenceError,
  ReplayMissingStepError,
  ReplayRecordedError,
  TrajectoryIntegrityError,
  ERROR_CODES,
} from './errors.mjs';

/** 活动会话在全局对象上的键。用 Symbol.for 保证跨模块实例可见。 */
export const SESSION_KEY = Symbol.for('replayguard.session');

/**
 * 取得当前进程的录制/回放会话。
 *
 * 由 `replayguard record` / `replayguard replay` 的 --import 钩子注入；
 * 在纯库用法里不会存在。
 */
export function session() {
  const active = globalThis[SESSION_KEY];
  if (!active) {
    throw new Error(
      '当前进程没有活动的 replayguard 会话。' +
        '请用 `replayguard record` / `replayguard replay` 启动，或在代码里直接 new Recorder()/new Replayer()。',
    );
  }
  return active;
}

/** 注册活动会话（供钩子与集成方使用）。 */
export function setSession(value) {
  globalThis[SESSION_KEY] = value;
  return value;
}

/**
 * 一步到位的"回放并判定"封装。
 *
 * @param {{header:object, items:object[]}} trajectory
 * @param {(replayer: Replayer) => Promise<any>} fn
 * @param {{policy?:'collect'|'throw'}} [options]
 */
export async function verifyReplay(trajectory, fn, options = {}) {
  const replayer = new Replayer({ trajectory, policy: options.policy ?? 'collect' });
  let agentError = null;
  try {
    await fn(replayer);
  } catch (err) {
    agentError = err;
  } finally {
    replayer.finalize();
  }
  const coverage = {
    recorded: replayer.events.length,
    replayed: replayer.provenance.filter((p) => isReplayedStatus(p.status)).length,
  };
  const verdict = judge(replayer.findings, { coverage });
  return { replayer, verdict, agentError, coverage };
}
