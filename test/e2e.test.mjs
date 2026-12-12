import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Recorder } from '../src/recorder.mjs';
import { Replayer, FINDING_CODES } from '../src/replayer.mjs';
import { judge } from '../src/verdict.mjs';
import { AUDIT_CODES } from '../src/audit.mjs';
import { parseTrajectory, verifyChain } from '../src/trajectory.mjs';
import { createAgent } from '../examples/fixtures/agent-kit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'src', 'cli.mjs');
const AGENT = path.join(ROOT, 'examples', 'fixtures', 'agent.mjs');
const AGENT_V2 = path.join(ROOT, 'examples', 'fixtures', 'agent-modified.mjs');

let tmp;
before(() => {
  tmp = mkdtempSync(path.join(tmpdir(), 'replayguard-e2e-'));
});
after(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function runCli(args, options = {}) {
  return spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    cwd: ROOT,
    ...options,
  });
}

describe('端到端 · 库用法', () => {
  test('录制 → 回放 → 结论为 FAITHFUL', async () => {
    const recorder = new Recorder({ name: 'e2e' });
    await createAgent()(recorder);
    recorder.dispose();
    recorder.finalize();

    const trajectory = parseTrajectory(recorder.toJSONL());
    assert.equal(verifyChain(trajectory.items, trajectory.header.hash).ok, true);

    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await createAgent()(replayer);
    replayer.finalize();

    const verdict = judge(replayer.findings, {
      coverage: {
        recorded: replayer.events.length,
        replayed: replayer.provenance.filter((p) => p.status === 'replayed').length,
      },
    });
    assert.equal(verdict.verdict, 'FAITHFUL');
    assert.equal(verdict.findings.length, 0);
    assert.equal(verdict.coverage.replayed, verdict.coverage.recorded);
    replayer.dispose();
  });

  test('改了提示词 → 结论为 DIVERGED 且证据可信', async () => {
    const recorder = new Recorder({ name: 'e2e' });
    await createAgent()(recorder);
    recorder.dispose();
    recorder.finalize();
    const trajectory = parseTrajectory(recorder.toJSONL());

    const replayer = new Replayer({ trajectory, policy: 'collect' });
    await createAgent({ promptVersion: 'v2' })(replayer);
    replayer.finalize();

    const verdict = judge(replayer.findings);
    assert.equal(verdict.verdict, 'DIVERGED');
    assert.equal(verdict.evidence, 'TRUSTED');
    assert.ok(replayer.firstDivergence());
    replayer.dispose();
  });
});

describe('端到端 · CLI', () => {
  test('record 产出轨迹文件', () => {
    const out = path.join(tmp, 'cli-traj.jsonl');
    const res = runCli(['record', '--agent', AGENT, '--out', out, '--name', 'cli']);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(readFileSync(out, 'utf8').includes('"type":"header"'));
  });

  test('record --started-at 产出可复现的头部与创世哈希', () => {
    const a = path.join(tmp, 'repro-a.jsonl');
    const b = path.join(tmp, 'repro-b.jsonl');
    const stamp = '2026-01-01T00:00:00.000Z';
    assert.equal(runCli(['record', '--agent', AGENT, '--out', a, '--started-at', stamp]).status, 0);
    assert.equal(runCli(['record', '--agent', AGENT, '--out', b, '--started-at', stamp]).status, 0);

    const head = (file) => readFileSync(file, 'utf8').split('\n')[0];
    // 头部（含创世哈希）逐字节相同 —— 这正是 startedAt 可复现的部分。
    // 注意：条目里的熵值是 agent 真实读到的时钟，两次运行本来就不一样，
    // 所以整条轨迹**不**逐字节相同，这是设计如此，不是缺陷。
    assert.equal(head(a), head(b));

    // 条目的结构（类型、步骤名、熵来源）必须一致
    const shape = (file) =>
      readFileSync(file, 'utf8')
        .split('\n')
        .filter(Boolean)
        .slice(1)
        .map((l) => {
          const it = JSON.parse(l);
          return it.t === 'e' ? `e:${it.kind}:${it.name}` : `x:${it.source}`;
        });
    assert.deepEqual(shape(a), shape(b));
  });

  test('replay 对同一份代码判定为 FAITHFUL，退出码 0', () => {
    const out = path.join(tmp, 'cli-traj2.jsonl');
    assert.equal(runCli(['record', '--agent', AGENT, '--out', out]).status, 0);

    const res = runCli(['replay', '--agent', AGENT, '--traj', out]);
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(res.stdout, /FAITHFUL/);
    assert.match(res.stdout, /TRUSTED/);
  });

  test('replay 对改过的代码判定为 DIVERGED，退出码 1', () => {
    const out = path.join(tmp, 'cli-traj3.jsonl');
    assert.equal(runCli(['record', '--agent', AGENT, '--out', out]).status, 0);

    const res = runCli(['replay', '--agent', AGENT_V2, '--traj', out]);
    assert.equal(res.status, 1, res.stdout + res.stderr);
    assert.match(res.stdout, /DIVERGED/);
  });

  test('replay --json 输出机器可读结果', () => {
    const out = path.join(tmp, 'cli-traj4.jsonl');
    assert.equal(runCli(['record', '--agent', AGENT, '--out', out]).status, 0);

    const res = runCli(['replay', '--agent', AGENT, '--traj', out, '--json']);
    assert.equal(res.status, 0);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.verdict, 'FAITHFUL');
    assert.ok(Array.isArray(payload.findings));
    assert.equal(payload.coverage.recorded, payload.coverage.replayed);
  });

  test('replay --junit 产出 CI 可用的 XML', () => {
    const out = path.join(tmp, 'cli-traj5.jsonl');
    const xml = path.join(tmp, 'report.xml');
    assert.equal(runCli(['record', '--agent', AGENT, '--out', out]).status, 0);

    const res = runCli(['replay', '--agent', AGENT, '--traj', out, '--junit', xml]);
    assert.equal(res.status, 0);
    const content = readFileSync(xml, 'utf8');
    assert.match(content, /<testsuites name="replayguard"/);
    assert.match(content, /<testcase name="verdict"/);
  });

  test('verify 校验通过；被改过则失败', () => {
    const out = path.join(tmp, 'cli-traj6.jsonl');
    assert.equal(runCli(['record', '--agent', AGENT, '--out', out]).status, 0);

    const ok = runCli(['verify', out]);
    assert.equal(ok.status, 0);
    assert.match(ok.stdout, /哈希链完整/);

    const lines = readFileSync(out, 'utf8').trim().split('\n');
    const target = JSON.parse(lines[1]);
    target.output = '被改过';
    lines[1] = JSON.stringify(target);
    writeFileSync(out, lines.join('\n') + '\n', 'utf8');

    const bad = runCli(['verify', out]);
    assert.equal(bad.status, 1);
    assert.match(bad.stdout, /哈希链断裂/);
  });

  test('diff 两条轨迹：相同退出 0，不同退出 1', () => {
    const a = path.join(tmp, 'diff-a.jsonl');
    const b = path.join(tmp, 'diff-b.jsonl');
    assert.equal(runCli(['record', '--agent', AGENT, '--out', a]).status, 0);
    assert.equal(runCli(['record', '--agent', AGENT_V2, '--out', b]).status, 0);

    const same = runCli(['diff', a, a]);
    assert.equal(same.status, 0);
    assert.match(same.stdout, /两条轨迹完全一致/);

    const diff = runCli(['diff', a, b]);
    assert.equal(diff.status, 1);
    assert.match(diff.stdout, /变更/);
  });

  test('audit 能查出源码里的未受控时钟', () => {
    const out = path.join(tmp, 'cli-traj7.jsonl');
    assert.equal(runCli(['record', '--agent', AGENT, '--out', out]).status, 0);

    const badSource = path.join(tmp, 'bad-agent.mjs');
    writeFileSync(badSource, 'const t = new Date();\nexport default t;\n', 'utf8');

    const res = runCli(['audit', out, '--src', badSource]);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /UNCONTROLLED_CLOCK/);
  });

  test('未知子命令返回用法错误退出码 2', () => {
    const res = runCli(['nope']);
    assert.equal(res.status, 2);
  });

  test('缺少参数时返回用法错误退出码 2', () => {
    const res = runCli(['verify']);
    assert.equal(res.status, 2);
  });

  test('help 与 version 可用', () => {
    const help = runCli(['help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /replayguard/);

    const version = runCli(['version']);
    assert.equal(version.status, 0);
    assert.match(version.stdout, /\d+\.\d+\.\d+/);
  });

  test('show 打印轨迹内容', () => {
    const out = path.join(tmp, 'cli-traj8.jsonl');
    assert.equal(runCli(['record', '--agent', AGENT, '--out', out]).status, 0);
    const res = runCli(['show', out]);
    assert.equal(res.status, 0);
    assert.match(res.stdout, /llm:plan/);
  });
});

describe('端到端 · 规则码一致性', () => {
  test('回放规则码与审计规则码互不冲突', () => {
    // 审计码占了 RG030–RG036；回放码必须避开。
    // 这条断言是被真实踩出来的：v0.2.0 一度把并发重排写成 RG030，
    // 与 UNCONTROLLED_CLOCK 撞号 —— 同一个码在两份报告里含义不同，
    // CI 面板上根本分不清。
    const replayCodes = Object.values(FINDING_CODES);
    const auditCodes = Object.values(AUDIT_CODES);
    const overlap = replayCodes.filter((c) => auditCodes.includes(c));
    assert.deepEqual(overlap, [], `规则码冲突：${overlap.join(', ')}`);
  });

  test('回放规则码内部没有重复', () => {
    const codes = Object.values(FINDING_CODES);
    assert.equal(new Set(codes).size, codes.length, '同一个码不能对应两条规则');
  });
});
