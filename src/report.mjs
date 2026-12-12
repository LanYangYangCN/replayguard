/**
 * 报告渲染：终端文本 / JSON / JUnit XML。
 *
 * 文本报告要回答三个问题，顺序不能乱：
 *   1. 这次回放能不能当证据用？（证据层）
 *   2. 行为到底变没变？（行为层）
 *   3. 变在哪儿？（首个偏离 + 逐条发现）
 *
 * 本模块只依赖 verdict.mjs。
 */

import { VERDICTS, EVIDENCE } from './verdict.mjs';

const SEVERITY_MARK = { error: '✗', warn: '⚠', info: '·' };
const SEVERITY_LABEL = { error: '错误', warn: '警告', info: '提示' };

const VERDICT_LABEL = {
  [VERDICTS.FAITHFUL]: '完全一致',
  [VERDICTS.DIVERGED]: '行为已改变',
  [VERDICTS.NON_DETERMINISTIC]: '不可复现',
  [VERDICTS.CONTAMINATED]: '证据污染',
  [VERDICTS.TAMPERED]: '记录被改',
};

const EVIDENCE_LABEL = {
  [EVIDENCE.TRUSTED]: '可信',
  [EVIDENCE.CONDITIONAL]: '有条件可信',
  [EVIDENCE.UNTRUSTED]: '不可信',
};

function pad(text, width) {
  const s = String(text ?? '');
  // 中文字符按 2 列宽计算
  let visual = 0;
  for (const ch of s) {
    visual += /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹯＀-｠￠-￦]/.test(ch) ? 2 : 1;
  }
  return s + ' '.repeat(Math.max(0, width - visual));
}

/** 终端文本报告。 */
export function renderText(result) {
  const { verdict, evidence, summary, findings = [], coverage = null, steps = null } = result;
  const lines = [];

  lines.push('replayguard · 回放保真性报告');
  if (result.trajectoryName) lines.push(`轨迹：${result.trajectoryName}`);
  if (steps) {
    const cov = coverage ? ` · 覆盖 ${coverage.replayed}/${coverage.recorded} 步` : '';
    lines.push(`规模：${steps.recorded} 个录制步骤 · ${steps.entropy} 次熵访问${cov}`);
  }
  lines.push('');

  lines.push(`  结论    ${verdict}  ${VERDICT_LABEL[verdict] ?? ''}`);
  lines.push(`  证据    ${evidence}  ${EVIDENCE_LABEL[evidence] ?? ''}`);
  lines.push(`  说明    ${summary}`);
  lines.push('');

  if (findings.length > 0) {
    lines.push(`发现（${findings.length}）`);
    for (const f of findings) {
      const mark = SEVERITY_MARK[f.severity] ?? '·';
      lines.push(`  ${mark} [${f.code}] ${pad(f.rule ?? '', 26)} ${f.message}`);
      const d = f.details ?? {};
      if (f.rule === 'INPUT_DRIFT') {
        lines.push(
          `      步骤 seq=${d.seq}  录制 ${String(d.recordedInputHash ?? '').slice(0, 10)}… → ` +
            `现在 ${String(d.actualInputHash ?? '').slice(0, 10)}…`,
        );
      } else if (f.rule === 'STEP_ORDER_CHANGED') {
        lines.push(
          `      录制要求先执行 ${d.expected?.kind}:${d.expected?.name}，` +
            `实际先执行了 ${d.actual?.kind}:${d.actual?.name}`,
        );
      } else if (f.rule === 'CONCURRENT_REORDER') {
        lines.push(
          `      ${d.first?.kind}:${d.first?.name}（seq=${d.first?.seq}）与 ` +
            `${d.second?.kind}:${d.second?.name}（seq=${d.second?.seq}）在录制时并发`,
        );
      } else if (f.rule === 'STEP_UNREACHABLE') {
        lines.push(`      录制里的 seq=${d.seq} 步骤 "${d.name}" 没有被回放执行`);
      } else if (f.rule === 'UNCONTROLLED_CLOCK' || f.rule === 'UNCONTROLLED_NETWORK') {
        lines.push(`      ${d.filename}:${d.line}  ${d.text}`);
      } else if (d.filename) {
        lines.push(`      ${d.filename}:${d.line}`);
      }
    }
    lines.push('');
  } else {
    lines.push('发现（0）：没有任何问题。');
    lines.push('');
  }

  if (result.firstDivergence) {
    const fd = result.firstDivergence;
    lines.push('首个偏离');
    lines.push(`  第 ${(fd.index ?? 0) + 1} 步  ${fd.kind}:${fd.name}  (seq=${fd.seq})`);
    if (fd.recordedInputs !== undefined) {
      lines.push(`  录制输入  ${truncate(JSON.stringify(fd.recordedInputs))}`);
    }
    if (fd.actualInputs !== undefined && fd.actualInputs !== null) {
      lines.push(`  现在输入  ${truncate(JSON.stringify(fd.actualInputs))}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

function truncate(text, max = 160) {
  const s = String(text ?? '');
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/** JSON 报告（机器可读）。 */
export function renderJson(result) {
  return JSON.stringify(result, null, 2);
}

function escapeXml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** JUnit XML 报告（CI 用）。 */
export function renderJUnit(result) {
  const findings = result.findings ?? [];
  const errors = findings.filter((f) => f.severity === 'error');
  const warnings = findings.filter((f) => f.severity === 'warn');

  const lines = [];
  lines.push('<?xml version="1.0" encoding="UTF-8"?>');
  lines.push(
    `<testsuites name="replayguard" tests="${findings.length + 1}" failures="${errors.length}">`,
  );

  lines.push(
    `  <testsuite name="replay-fidelity" tests="${findings.length + 1}" failures="${errors.length}">`,
  );

  // 总判定
  const failed = errors.length > 0;
  lines.push(
    `    <testcase name="verdict" classname="replayguard">` +
      (failed ? '<failure message="' + escapeXml(result.verdict + '：' + result.summary) + '">' : '') +
      (failed ? escapeXml(renderText(result)) : '') +
      (failed ? '</failure>' : '') +
      '</testcase>',
  );

  for (const f of findings) {
    const isError = f.severity === 'error';
    lines.push(
      `    <testcase name="${escapeXml(f.rule ?? f.code)}" classname="replayguard">` +
        (isError
          ? `<failure message="${escapeXml(f.message)}" type="${escapeXml(f.code)}">${escapeXml(
              JSON.stringify(f.details ?? {}),
            )}</failure>`
          : `<system-out>${escapeXml(f.message)}</system-out>`) +
        '</testcase>',
    );
  }

  lines.push('  </testsuite>');
  lines.push('</testsuites>');
  void warnings;
  return lines.join('\n');
}

/** 审计报告（文本）。 */
export function renderAuditText(findings, options = {}) {
  const lines = [];
  lines.push('replayguard · 确定性审计');
  if (options.sources?.length) {
    lines.push(`源码：${options.sources.join('、')}`);
  }
  if (options.trajectoryName) {
    lines.push(`轨迹：${options.trajectoryName}`);
  }
  lines.push('');

  if (findings.length === 0) {
    lines.push('发现（0）：没有发现不受控的非确定性来源。');
    return lines.join('\n');
  }

  const counts = { error: 0, warn: 0, info: 0 };
  for (const f of findings) counts[f.severity] = (counts[f.severity] ?? 0) + 1;
  lines.push(
    `发现（${findings.length}）：错误 ${counts.error} · 警告 ${counts.warn} · 提示 ${counts.info}`,
  );
  lines.push('');
  for (const f of findings) {
    const mark = SEVERITY_MARK[f.severity] ?? '·';
    lines.push(`  ${mark} [${f.code}] ${pad(f.rule ?? '', 26)} ${f.message}`);
    const d = f.details ?? {};
    if (d.filename) {
      lines.push(`      ${d.filename}:${d.line}${d.text ? `  ${d.text}` : ''}`);
    } else if (d.count !== undefined) {
      lines.push(`      数量 ${d.count}  ${JSON.stringify(d.sources ?? {})}`);
    }
  }
  return lines.join('\n');
}

/** 差分报告（文本）。 */
export function renderDiffText(diff) {
  const lines = [];
  lines.push('replayguard · 轨迹差分');
  lines.push(
    `  A：${diff.header.a ?? '(未命名)'}   B：${diff.header.b ?? '(未命名)'}`,
  );
  lines.push(
    `  相同 ${diff.counts.equal} · 变更 ${diff.counts.changed} · 新增 ${diff.counts.added} · 移除 ${diff.counts.removed}`,
  );
  lines.push(`  熵访问 A=${diff.entropy.a} B=${diff.entropy.b}`);
  const conc = diff.concurrency;
  if (conc) {
    const modeLabel =
      conc.mode === 'partial-order'
        ? '偏序（已按规范序对齐）'
        : conc.mode === 'linear'
          ? '线性（轨迹没有时序信息，按数组序对齐）'
          : '混合（两侧模式不同）';
    lines.push(`  比对模式 ${modeLabel}`);
    if (conc.a?.concurrentPairs || conc.b?.concurrentPairs) {
      lines.push(
        `  并发关系 A=${conc.a?.concurrentPairs ?? 0} 对 · B=${conc.b?.concurrentPairs ?? 0} 对`,
      );
    }
  }
  lines.push('');
  if (diff.identical) {
    lines.push('两条轨迹完全一致。');
    return lines.join('\n');
  }
  for (const op of diff.ops) {
    const label = op.a ?? op.b;
    const title = `${label.kind}:${label.name}`;
    if (op.type === 'equal') lines.push(`  =  ${title}`);
    else if (op.type === 'changed') {
      const what = [];
      if (op.detail.inputChanged) what.push('输入');
      if (op.detail.outputChanged) what.push('输出');
      lines.push(`  ~  ${title}  (${what.join('+')}变了)`);
    } else if (op.type === 'added') lines.push(`  +  ${title}`);
    else if (op.type === 'removed') lines.push(`  -  ${title}`);
  }
  lines.push('');
  if (diff.firstDiff) {
    lines.push(`首个差异位于第 ${diff.firstDiff.index + 1} 步`);
  }
  return lines.join('\n');
}
