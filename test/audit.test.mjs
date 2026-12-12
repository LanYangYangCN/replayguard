import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import {
  AUDIT_CODES,
  auditSource,
  auditTrajectory,
  mergeFindings,
  stripLiterals,
} from '../src/audit.mjs';
import { buildChain, createEntropyItem, createEvent, createHeader } from '../src/trajectory.mjs';

function rulesOf(findings) {
  return findings.map((f) => f.rule);
}

describe('stripLiterals', () => {
  test('注释里的内容被抹掉', () => {
    const out = stripLiterals('// Date.now()\nconst a = 1;');
    assert.equal(out.includes('Date.now'), false);
    assert.equal(out.includes('const a = 1;'), true);
  });

  test('块注释里的内容被抹掉', () => {
    const out = stripLiterals('/* fetch("x") */ const a = 1;');
    assert.equal(out.includes('fetch'), false);
  });

  test('字符串字面量里的内容被抹掉', () => {
    const out = stripLiterals('const s = "new Date()"; const t = 2;');
    assert.equal(out.includes('new Date'), false);
    assert.equal(out.includes('const t = 2;'), true);
  });

  test('模板字符串里的内容被抹掉', () => {
    const out = stripLiterals('const s = `Math.random()`; const t = 2;');
    assert.equal(out.includes('Math.random'), false);
  });

  test('转义引号不会让抹除跑偏', () => {
    const out = stripLiterals('const s = "a\\"b"; const t = 2;');
    assert.equal(out.includes('const t = 2;'), true);
  });

  test('行号信息保持正确', () => {
    const out = stripLiterals('// c\n// c\nnew Date()');
    const idx = out.indexOf('new Date');
    assert.equal(out.slice(0, idx).split('\n').length, 3);
  });
});

describe('auditSource', () => {
  test('无参 new Date() 被判为未受控时钟', () => {
    const findings = auditSource('const t = new Date();');
    const hit = findings.find((f) => f.rule === 'UNCONTROLLED_CLOCK');
    assert.ok(hit);
    assert.equal(hit.severity, 'error');
    assert.equal(hit.code, AUDIT_CODES.UNCONTROLLED_CLOCK);
    assert.equal(hit.details.line, 1);
  });

  test('有参 new Date(x) 不算未受控时钟', () => {
    const findings = auditSource('const t = new Date(1700000000000);');
    assert.equal(findings.some((f) => f.rule === 'UNCONTROLLED_CLOCK'), false);
  });

  test('裸 fetch 被判为未受控网络', () => {
    const findings = auditSource('const r = await fetch("https://x");');
    assert.ok(findings.some((f) => f.rule === 'UNCONTROLLED_NETWORK'));
  });

  test('注释里的 fetch 不算', () => {
    const findings = auditSource('// const r = await fetch("https://x");');
    assert.equal(findings.some((f) => f.rule === 'UNCONTROLLED_NETWORK'), false);
  });

  test('字符串里的 fetch 不算', () => {
    const findings = auditSource('const msg = "call fetch() later";');
    assert.equal(findings.some((f) => f.rule === 'UNCONTROLLED_NETWORK'), false);
  });

  test('fs 读取被判为未受控 IO', () => {
    const findings = auditSource('import fs from "node:fs";\nfs.readFileSync("./a.json");');
    assert.ok(findings.some((f) => f.rule === 'UNCONTROLLED_IO'));
  });

  test('Math.random 被判为受控熵（提示级）', () => {
    const findings = auditSource('const j = Math.random();');
    const hit = findings.find((f) => f.rule === 'CONTROLLED_ENTROPY');
    assert.ok(hit);
    assert.equal(hit.severity, 'info');
    assert.equal(hit.details.text.includes('Math.random'), true);
  });

  test('Date.now 是受控熵，不算错误', () => {
    const findings = auditSource('const t = Date.now();');
    assert.equal(findings.filter((f) => f.severity === 'error').length, 0);
    assert.ok(findings.some((f) => f.rule === 'CONTROLLED_ENTROPY'));
  });

  test('子进程被判为未受控', () => {
    const findings = auditSource('const { execSync } = require("node:child_process");');
    assert.ok(findings.some((f) => f.rule === 'UNCONTROLLED_PROCESS'));
  });

  test('干净的代码没有错误级发现', () => {
    const findings = auditSource('export function add(a, b) { return a + b; }');
    assert.equal(findings.filter((f) => f.severity === 'error').length, 0);
  });

  test('文件名被带进结果', () => {
    const findings = auditSource('new Date();', { filename: 'agent.mjs' });
    assert.equal(findings[0].details.filename, 'agent.mjs');
  });
});

describe('auditTrajectory', () => {
  function traj(items) {
    const header = createHeader({ name: 't', startedAt: null });
    return { header, items: buildChain(items, header.hash) };
  }

  test('步骤外的熵被判为全局熵', () => {
    const t = traj([
      createEntropyItem({ idx: 0, source: 'Date.now', value: 1, step: null }),
      createEvent({ seq: 0, kind: 'llm', name: 'x', inputs: {}, output: 1 }),
    ]);
    const findings = auditTrajectory(t);
    const hit = findings.find((f) => f.rule === 'GLOBAL_ENTROPY');
    assert.ok(hit);
    assert.equal(hit.details.count, 1);
    assert.equal(hit.details.sources['Date.now'], 1);
  });

  test('步骤内的熵不算全局熵', () => {
    const t = traj([
      createEntropyItem({ idx: 0, source: 'Date.now', value: 1, step: 0 }),
      createEvent({ seq: 0, kind: 'llm', name: 'x', inputs: {}, output: 1 }),
    ]);
    const findings = auditTrajectory(t);
    assert.equal(findings.some((f) => f.rule === 'GLOBAL_ENTROPY'), false);
  });

  test('录制里失败的步骤被记为提示', () => {
    const t = traj([
      createEvent({
        seq: 0,
        kind: 'llm',
        name: 'x',
        ok: false,
        error: { name: 'Error', message: 'boom' },
      }),
    ]);
    const findings = auditTrajectory(t);
    assert.ok(rulesOf(findings).includes('RECORDED_FAILURE'));
    assert.equal(findings[0].severity, 'info');
  });

  test('干净的轨迹没有发现', () => {
    const t = traj([createEvent({ seq: 0, kind: 'llm', name: 'x', inputs: {}, output: 1 })]);
    assert.deepEqual(auditTrajectory(t), []);
  });
});

describe('mergeFindings', () => {
  test('按严重度排序：错误在前', () => {
    const merged = mergeFindings([
      [{ code: 'RG034', rule: 'a', severity: 'info', message: '' }],
      [{ code: 'RG030', rule: 'b', severity: 'error', message: '' }],
      [{ code: 'RG031', rule: 'c', severity: 'warn', message: '' }],
    ]);
    assert.deepEqual(
      merged.map((f) => f.severity),
      ['error', 'warn', 'info'],
    );
  });
});
