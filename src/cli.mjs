#!/usr/bin/env node
/**
 * replayguard 命令行。
 *
 * 子命令：
 *   record   录制一次 agent 运行 → 轨迹文件
 *   replay   用轨迹回放一次 agent 运行 → 保真性报告
 *   verify   校验轨迹哈希链完整性
 *   audit    确定性审计（轨迹 + 源码）
 *   diff     两条轨迹的差分
 *   show     打印轨迹内容
 *
 * 退出码：0 = 通过 / 1 = 发现问题 / 2 = 用法错误
 */

import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { parseTrajectory, selectEntropy, selectEvents, verifyChain } from './trajectory.mjs';
import { diffTrajectories } from './diff.mjs';
import { buildPlan } from './concurrency.mjs';
import { auditSource, auditTrajectory, mergeFindings } from './audit.mjs';
import { judge } from './verdict.mjs';
import { renderText, renderJson, renderJUnit, renderAuditText, renderDiffText } from './report.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RECORD_HOOK = path.join(HERE, 'hooks', 'record-hook.mjs');
const REPLAY_HOOK = path.join(HERE, 'hooks', 'replay-hook.mjs');

const VERSION = '0.2.0';

/** 用法错误：写到 stderr 后以退出码 2 结束。 */
class UsageError extends Error {}

const USAGE = `replayguard v${VERSION} —— 智能体轨迹回放保真性门禁

用法：
  replayguard record  --agent <entry.mjs> --out <traj.jsonl> [--name <名字>] [--meta <json>] [--started-at <ISO 时间>]
  replayguard replay  --agent <entry.mjs> --traj <traj.jsonl> [--policy collect|throw] [--json] [--junit <out.xml>]
  replayguard verify  <traj.jsonl> [--json]
  replayguard audit   <traj.jsonl> [--src <file> ...] [--json]
  replayguard diff    <a.jsonl> <b.jsonl> [--json]
  replayguard show    <traj.jsonl>

退出码：0 通过 · 1 发现问题 · 2 用法错误
`;

function parseArgs(argv) {
  const args = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) {
        args.flags[key] = true;
      } else {
        args.flags[key] = next;
        i += 1;
      }
    } else {
      args._.push(token);
    }
  }
  return args;
}

/**
 * 报告用法错误。
 *
 * 注意：这里抛异常而不是直接 process.exit()。
 * process.exit() 会在管道场景下截断尚未 flush 的 stdout，
 * 对一个输出要被 CI 脚本 `JSON.parse` 的 CLI 来说是不能接受的。
 * 统一用 process.exitCode + 自然退出，退出码语义完全一样。
 */
function fail(message) {
  process.stderr.write(`replayguard: ${message}\n\n${USAGE}`);
  process.exitCode = 2;
  throw new UsageError(message);
}

function readTrajectory(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new Error(`无法读取轨迹文件 ${file}：${err.message}`);
  }
  return parseTrajectory(text);
}

function shortHash(hash) {
  return typeof hash === 'string' ? hash.slice(0, 10) : String(hash);
}

// ---------------------------------------------------------------- 子命令

function cmdRecord(args) {
  const agent = args.flags.agent;
  const out = args.flags.out;
  if (!agent || out === true) fail('record 需要 --agent <entry.mjs> 与 --out <traj.jsonl>');

  const env = { ...process.env };
  env.RG_RECORD_OUT = path.resolve(String(out));
  if (args.flags.name && args.flags.name !== true) env.RG_RECORD_NAME = String(args.flags.name);
  if (args.flags.meta && args.flags.meta !== true) env.RG_RECORD_META = String(args.flags.meta);
  // 固定时间戳 → 头部与创世哈希可复现（跨次 diff 轨迹时哈希链不会整体位移）
  if (args.flags['started-at'] && args.flags['started-at'] !== true) {
    env.RG_RECORD_STARTED_AT = String(args.flags['started-at']);
  }

  const result = spawnSync(
    process.execPath,
    ['--import', RECORD_HOOK, path.resolve(String(agent))],
    { stdio: 'inherit', env },
  );

  if (result.status !== 0) {
    process.stderr.write(`replayguard: 被录制程序以退出码 ${result.status} 结束\n`);
    // status 为 null 表示被信号杀死，此时没有可用的退出码，回落到 1。
    process.exitCode = result.status === 0 ? 1 : result.status ?? 1;
    return;
  }
  process.stdout.write(`轨迹已写入 ${env.RG_RECORD_OUT}\n`);
}

function cmdReplay(args) {
  const agent = args.flags.agent;
  const traj = args.flags.traj;
  if (!agent || !traj || traj === true) fail('replay 需要 --agent <entry.mjs> 与 --traj <traj.jsonl>');

  const policy = args.flags.policy === 'throw' ? 'throw' : 'collect';
  const tmp = mkdtempSync(path.join(tmpdir(), 'replayguard-'));
  const resultPath = path.join(tmp, 'result.json');

  const env = { ...process.env };
  env.RG_REPLAY_TRAJ = path.resolve(String(traj));
  env.RG_REPLAY_OUT = resultPath;
  env.RG_REPLAY_POLICY = policy;

  // --json 时 stdout 必须只有 JSON：被测程序自己的输出改道到 stderr，
  // 否则调用方（CI 脚本）解析 JSON 会直接失败。
  const wantsJson = Boolean(args.flags.json);
  const run = spawnSync(
    process.execPath,
    ['--import', REPLAY_HOOK, path.resolve(String(agent))],
    {
      stdio: wantsJson ? ['inherit', 'pipe', 'inherit'] : 'inherit',
      env,
      encoding: 'utf8',
    },
  );
  if (wantsJson && run.stdout) {
    process.stderr.write(run.stdout);
  }

  let payload;
  try {
    payload = JSON.parse(readFileSync(resultPath, 'utf8'));
  } catch {
    rmSync(tmp, { recursive: true, force: true });
    process.stderr.write(
      `replayguard: 回放过程没有产出结果文件（被测程序退出码 ${run.status}）\n`,
    );
    process.exitCode = run.status === 0 ? 1 : run.status ?? 1;
    return;
  }
  rmSync(tmp, { recursive: true, force: true });

  if (payload.loadError) {
    process.stderr.write(`replayguard: ${payload.loadError}\n`);
    process.exitCode = 2;
    return;
  }

  const verdict = payload.verdict;
  const report = {
    ...verdict,
    trajectoryName: null,
    firstDivergence: payload.firstDivergence ?? null,
    steps: {
      recorded: payload.coverage?.recorded ?? 0,
      entropy: payload.entropy ?? 0,
    },
  };

  if (args.flags.json) {
    process.stdout.write(renderJson(report) + '\n');
  } else {
    process.stdout.write(renderText(report) + '\n');
  }

  if (args.flags.junit && args.flags.junit !== true) {
    writeFileSync(String(args.flags.junit), renderJUnit(report), 'utf8');
    process.stdout.write(`JUnit 报告已写入 ${args.flags.junit}\n`);
  }

  if (payload.agentError) {
    process.stderr.write(`\n被测程序在回放中出错：${payload.agentError.message}\n`);
  }

  process.exitCode = verdict.exitCode === 0 && !payload.agentError ? 0 : 1;
}

function cmdVerify(args) {
  const file = args._[0];
  if (!file) fail('verify 需要一个轨迹文件路径');
  const trajectory = readTrajectory(file);
  const integrity = verifyChain(trajectory.items, trajectory.header.hash);
  const events = selectEvents(trajectory.items);
  const entropy = selectEntropy(trajectory.items);

  const payload = {
    file,
    name: trajectory.header.name,
    ok: integrity.ok,
    brokenAt: integrity.brokenAt,
    reason: integrity.reason,
    checked: integrity.checked,
    headHash: integrity.headHash,
    steps: events.length,
    entropy: entropy.length,
  };

  if (args.flags.json) {
    process.stdout.write(renderJson(payload) + '\n');
  } else if (integrity.ok) {
    process.stdout.write(
      `✓ 哈希链完整：${integrity.checked} 个条目全部校验通过\n` +
        `  步骤 ${events.length} 个 · 熵访问 ${entropy.length} 次\n` +
        `  链头 ${shortHash(integrity.headHash)}…\n`,
    );
  } else {
    process.stdout.write(
      `✗ 哈希链断裂：${integrity.reason}\n` +
        `  断点位于第 ${integrity.brokenAt} 项（共 ${trajectory.items.length} 项）\n`,
    );
  }
  process.exitCode = integrity.ok ? 0 : 1;
}

function cmdAudit(args) {
  const file = args._[0];
  if (!file) fail('audit 需要一个轨迹文件路径');

  const trajectory = readTrajectory(file);
  const groups = [auditTrajectory(trajectory)];

  const srcFlags = args.flags.src;
  const sources = srcFlags === undefined || srcFlags === true ? [] : [srcFlags].flat();
  for (const src of sources) {
    let code;
    try {
      code = readFileSync(String(src), 'utf8');
    } catch (err) {
      fail(`无法读取源码文件 ${src}：${err.message}`);
    }
    groups.push(auditSource(code, { filename: String(src) }));
  }

  const findings = mergeFindings(groups);
  const errors = findings.filter((f) => f.severity === 'error').length;

  if (args.flags.json) {
    process.stdout.write(
      renderJson({ file, name: trajectory.header.name, findings, errors }) + '\n',
    );
  } else {
    process.stdout.write(
      renderAuditText(findings, {
        sources,
        trajectoryName: trajectory.header.name,
      }) + '\n',
    );
  }
  process.exitCode = errors > 0 ? 1 : 0;
}

function cmdDiff(args) {
  const [fileA, fileB] = args._;
  if (!fileA || !fileB) fail('diff 需要两个轨迹文件路径');
  const trajA = readTrajectory(fileA);
  const trajB = readTrajectory(fileB);
  const diff = diffTrajectories(trajA, trajB);

  if (args.flags.json) {
    process.stdout.write(renderJson(diff) + '\n');
  } else {
    process.stdout.write(renderDiffText(diff) + '\n');
  }
  process.exitCode = diff.identical ? 0 : 1;
}

function cmdShow(args) {
  const file = args._[0];
  if (!file) fail('show 需要一个轨迹文件路径');
  const trajectory = readTrajectory(file);
  const events = selectEvents(trajectory.items);
  const entropy = selectEntropy(trajectory.items);

  // 并发簇：同一簇里的步骤在录制时是同时跑的，它们之间没有因果关系
  const plan = buildPlan(events);
  const clusterOf = new Map();
  (plan.groups ?? []).forEach((group, i) => {
    for (const seq of group) clusterOf.set(seq, i + 1);
  });

  const lines = [];
  lines.push(`轨迹：${trajectory.header.name ?? '(未命名)'}   起点 ${trajectory.header.startedAt}`);
  lines.push(`步骤 ${events.length} 个 · 熵访问 ${entropy.length} 次`);
  if (plan.groups?.length) {
    lines.push(
      `并发簇 ${plan.groups.length} 组：` + plan.groups.map((g) => `#${g.join(',')}`).join(' '),
    );
  }
  lines.push('');
  for (const item of trajectory.items) {
    if (item.t === 'x') {
      lines.push(`  ·  熵 ${item.source} = ${JSON.stringify(item.value)}  (${item.step === null ? '步骤外' : `步骤 ${item.step}`})`);
    } else {
      const status = item.ok ? '' : '  [失败]';
      const cluster = clusterOf.get(item.seq);
      const conc = cluster ? `  ‖并发#${cluster}` : '';
      const span =
        typeof item.t0 === 'number' && typeof item.t1 === 'number'
          ? `  ${((item.t1 - item.t0) / 1e6).toFixed(2)}ms`
          : '';
      lines.push(
        `  ${String(item.seq).padStart(3)}  ${item.kind}:${item.name}${status}${conc}${span}  ` +
          `in ${shortHash(item.inputHash)}… out ${shortHash(item.outputHash)}…`,
      );
    }
  }
  process.stdout.write(lines.join('\n') + '\n');
}

// ---------------------------------------------------------------- 入口

const argv = process.argv.slice(2);
const command = argv[0];
const args = parseArgs(argv.slice(1));

try {
  switch (command) {
    case 'record':
      cmdRecord(args);
      break;
    case 'replay':
      cmdReplay(args);
      break;
    case 'verify':
      cmdVerify(args);
      break;
    case 'audit':
      cmdAudit(args);
      break;
    case 'diff':
      cmdDiff(args);
      break;
    case 'show':
      cmdShow(args);
      break;
    case 'version':
    case '--version':
    case '-v':
      process.stdout.write(`${VERSION}\n`);
      break;
    case 'help':
    case '--help':
    case '-h':
    case undefined:
      process.stdout.write(USAGE);
      break;
    default:
      fail(`未知子命令 "${command}"`);
  }
} catch (err) {
  // UsageError 的信息已经由 fail() 写过（含用法说明），这里只保留退出码，
  // 避免同一条错误在 stderr 里出现两遍。
  if (!(err instanceof UsageError)) {
    process.stderr.write(`replayguard: ${err?.message ?? err}\n`);
    process.exitCode = 2;
  }
}

export { judge, renderText };
