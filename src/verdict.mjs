/**
 * 回放结论判定（verdict）。
 *
 * 判定分两层，这个分层是本项目最重要的设计决策：
 *
 *   第一层 · 证据可信性 —— 这份回放能不能当证据用？
 *     TAMPERED        记录被改过 → 什么都不用谈了
 *     CONTAMINATED    回放里混进了录制之外的数据（缺步骤/顺序乱）
 *     NON_DETERMINISTIC 熵泄漏，同一份代码重放两次结果会不同
 *
 *   第二层 · 行为结论 —— 在证据可信的前提下，行为到底变没变？
 *     DIVERGED        输入变了 → 行为确实变了（这才是开发者想知道的）
 *     FAITHFUL        与录制完全一致
 *
 * 为什么必须分层：把 DIVERGED 和 TAMPERED 混在一个"红/绿"里，
 * 会让人把"证据无效"误读成"行为变了"，然后去修一个根本不存在的问题。
 *
 * 本模块是叶子模块：不 import 任何其他内部模块。
 */

import { FINDING_CODES } from './replayer.mjs';

export const VERDICTS = Object.freeze({
  FAITHFUL: 'FAITHFUL',
  DIVERGED: 'DIVERGED',
  NON_DETERMINISTIC: 'NON_DETERMINISTIC',
  CONTAMINATED: 'CONTAMINATED',
  TAMPERED: 'TAMPERED',
});

/** 证据可信性：TRUSTED / CONDITIONAL / UNTRUSTED。 */
export const EVIDENCE = Object.freeze({
  TRUSTED: 'TRUSTED',
  CONDITIONAL: 'CONDITIONAL',
  UNTRUSTED: 'UNTRUSTED',
});

const CODE_TO_VERDICT = {
  [FINDING_CODES.TAMPERED]: VERDICTS.TAMPERED,
  [FINDING_CODES.STEP_MISSING]: VERDICTS.CONTAMINATED,
  [FINDING_CODES.STEP_ORDER]: VERDICTS.CONTAMINATED,
  [FINDING_CODES.ENTROPY_LEAK]: VERDICTS.NON_DETERMINISTIC,
  [FINDING_CODES.INPUT_DRIFT]: VERDICTS.DIVERGED,
};

/** 证据层优先级：越靠前越严重。 */
const EVIDENCE_PRIORITY = [
  VERDICTS.TAMPERED,
  VERDICTS.CONTAMINATED,
  VERDICTS.NON_DETERMINISTIC,
];

/**
 * 根据发现列表判定回放结论。
 *
 * @param {object[]} findings
 * @param {object} [options]
 * @param {{replayed:number, recorded:number}} [options.coverage]
 * @returns {object} verdict
 */
export function judge(findings = [], options = {}) {
  const list = Array.isArray(findings) ? findings : [];

  const byRule = {};
  const bySeverity = { error: 0, warn: 0, info: 0 };
  for (const f of list) {
    const rule = f.rule ?? f.code ?? 'UNKNOWN';
    byRule[rule] = (byRule[rule] ?? 0) + 1;
    const sev = f.severity ?? 'info';
    bySeverity[sev] = (bySeverity[sev] ?? 0) + 1;
  }

  // 证据层：取最严重的
  let evidenceVerdict = null;
  for (const candidate of EVIDENCE_PRIORITY) {
    if (list.some((f) => CODE_TO_VERDICT[f.code] === candidate)) {
      evidenceVerdict = candidate;
      break;
    }
  }

  const hasDrift = list.some((f) => f.code === FINDING_CODES.INPUT_DRIFT);

  let verdict;
  if (evidenceVerdict) {
    verdict = evidenceVerdict;
  } else if (hasDrift) {
    verdict = VERDICTS.DIVERGED;
  } else {
    verdict = VERDICTS.FAITHFUL;
  }

  const evidence =
    verdict === VERDICTS.TAMPERED || verdict === VERDICTS.CONTAMINATED
      ? EVIDENCE.UNTRUSTED
      : verdict === VERDICTS.NON_DETERMINISTIC
        ? EVIDENCE.CONDITIONAL
        : EVIDENCE.TRUSTED;

  const summary = summarize(verdict, evidence, list, options);

  return {
    verdict,
    evidence,
    /** 证据可信时，才可以据此下"行为变了"的结论 */
    trustworthy: evidence === EVIDENCE.TRUSTED,
    summary,
    counts: {
      findings: list.length,
      errors: bySeverity.error ?? 0,
      warnings: bySeverity.warn ?? 0,
      infos: bySeverity.info ?? 0,
    },
    byRule,
    coverage: options.coverage ?? null,
    findings: list,
    exitCode: list.some((f) => (f.severity ?? 'info') === 'error') ? 1 : 0,
  };
}

function summarize(verdict, evidence, findings, options) {
  const cov = options.coverage;
  const covText =
    cov && typeof cov.recorded === 'number'
      ? `（覆盖 ${cov.replayed}/${cov.recorded} 步）`
      : '';
  switch (verdict) {
    case VERDICTS.FAITHFUL:
      return `回放与录制的每一步输入输出一致${covText}：证据可信，行为未改变。`;
    case VERDICTS.DIVERGED:
      return `步骤输入发生变化${covText}：证据可信，Agent 行为确实改变了。`;
    case VERDICTS.NON_DETERMINISTIC:
      return `存在熵泄漏${covText}：回放结果不可复现，请勿据此下行为结论。`;
    case VERDICTS.CONTAMINATED:
      return `回放与录制对不上${covText}：轨迹已混入录制之外的数据，证据不可用。`;
    case VERDICTS.TAMPERED:
      return `轨迹哈希链已断裂${covText}：记录被修改过，全部结论作废。`;
    default:
      return `共 ${findings.length} 条发现。`;
  }
}

/** 供 CLI 直接使用的退出码。 */
export function exitCodeFor(verdict) {
  return verdict === VERDICTS.FAITHFUL ? 0 : 1;
}
