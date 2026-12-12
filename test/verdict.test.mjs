import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { judge, VERDICTS, EVIDENCE, exitCodeFor } from '../src/verdict.mjs';

const f = (code, rule, severity = 'error') => ({ code, rule, severity, message: rule });

describe('judge · 基本判定', () => {
  test('没有发现就是 FAITHFUL', () => {
    const v = judge([]);
    assert.equal(v.verdict, VERDICTS.FAITHFUL);
    assert.equal(v.evidence, EVIDENCE.TRUSTED);
    assert.equal(v.trustworthy, true);
    assert.equal(v.exitCode, 0);
  });

  test('输入漂移判为 DIVERGED', () => {
    const v = judge([f('RG010', 'INPUT_DRIFT')]);
    assert.equal(v.verdict, VERDICTS.DIVERGED);
    assert.equal(v.evidence, EVIDENCE.TRUSTED);
    assert.equal(v.trustworthy, true);
    assert.equal(v.exitCode, 1);
  });

  test('步骤缺失判为 CONTAMINATED', () => {
    const v = judge([f('RG011', 'STEP_MISSING')]);
    assert.equal(v.verdict, VERDICTS.CONTAMINATED);
    assert.equal(v.evidence, EVIDENCE.UNTRUSTED);
    assert.equal(v.trustworthy, false);
  });

  test('顺序错乱也判为 CONTAMINATED', () => {
    const v = judge([f('RG013', 'STEP_ORDER_CHANGED')]);
    assert.equal(v.verdict, VERDICTS.CONTAMINATED);
  });

  test('熵泄漏判为 NON_DETERMINISTIC', () => {
    const v = judge([f('RG020', 'ENTROPY_LEDGER_EXHAUSTED')]);
    assert.equal(v.verdict, VERDICTS.NON_DETERMINISTIC);
    assert.equal(v.evidence, EVIDENCE.CONDITIONAL);
    assert.equal(v.trustworthy, false);
  });

  test('记录被改判为 TAMPERED', () => {
    const v = judge([f('RG001', 'TRAJECTORY_TAMPERED')]);
    assert.equal(v.verdict, VERDICTS.TAMPERED);
    assert.equal(v.evidence, EVIDENCE.UNTRUSTED);
  });
});

describe('judge · 优先级', () => {
  test('篡改优先于一切', () => {
    const v = judge([f('RG010', 'INPUT_DRIFT'), f('RG001', 'TRAJECTORY_TAMPERED')]);
    assert.equal(v.verdict, VERDICTS.TAMPERED);
  });

  test('污染优先于漂移', () => {
    const v = judge([f('RG010', 'INPUT_DRIFT'), f('RG011', 'STEP_MISSING')]);
    assert.equal(v.verdict, VERDICTS.CONTAMINATED);
  });

  test('污染优先于熵泄漏', () => {
    const v = judge([f('RG020', 'ENTROPY_LEAK'), f('RG011', 'STEP_MISSING')]);
    assert.equal(v.verdict, VERDICTS.CONTAMINATED);
  });

  test('熵泄漏优先于漂移', () => {
    const v = judge([f('RG010', 'INPUT_DRIFT'), f('RG020', 'ENTROPY_LEAK')]);
    assert.equal(v.verdict, VERDICTS.NON_DETERMINISTIC);
  });

  test('不可达步骤只是警告，不影响 FAITHFUL', () => {
    const v = judge([f('RG012', 'STEP_UNREACHABLE', 'warn')]);
    assert.equal(v.verdict, VERDICTS.FAITHFUL);
    assert.equal(v.exitCode, 0);
  });
});

describe('judge · 统计', () => {
  test('按规则与严重度分桶', () => {
    const v = judge([
      f('RG010', 'INPUT_DRIFT'),
      f('RG010', 'INPUT_DRIFT'),
      f('RG012', 'STEP_UNREACHABLE', 'warn'),
      f('RG036', 'RECORDED_FAILURE', 'info'),
    ]);
    assert.equal(v.counts.findings, 4);
    assert.equal(v.counts.errors, 2);
    assert.equal(v.counts.warnings, 1);
    assert.equal(v.counts.infos, 1);
    assert.equal(v.byRule.INPUT_DRIFT, 2);
  });

  test('覆盖率会写进摘要', () => {
    const v = judge([], { coverage: { recorded: 10, replayed: 7 } });
    assert.match(v.summary, /覆盖 7\/10 步/);
  });

  test('摘要区分结论类型', () => {
    assert.match(judge([]).summary, /行为未改变/);
    assert.match(judge([f('RG010', 'INPUT_DRIFT')]).summary, /行为确实改变了/);
    assert.match(judge([f('RG020', 'ENTROPY_LEAK')]).summary, /请勿据此下行为结论/);
    assert.match(judge([f('RG001', 'TRAJECTORY_TAMPERED')]).summary, /全部结论作废/);
  });

  test('非数组输入不炸', () => {
    assert.equal(judge(undefined).verdict, VERDICTS.FAITHFUL);
  });
});

describe('exitCodeFor', () => {
  test('只有 FAITHFUL 是 0', () => {
    assert.equal(exitCodeFor(VERDICTS.FAITHFUL), 0);
    assert.equal(exitCodeFor(VERDICTS.DIVERGED), 1);
    assert.equal(exitCodeFor(VERDICTS.TAMPERED), 1);
  });
});
