/**
 * 回放钩子（`--import` 预加载）。
 *
 * 在被回放的主程序之前运行，负责：
 *   1. 载入录制好的轨迹，建一个 Replayer 并注册成活动会话；
 *   2. 在进程退出时把回放结果（发现、来源、结论）写到磁盘。
 *
 * 关键约束：回放器**永不执行** agent 的 thunk，因此这次运行不会发起
 * 任何真实网络请求，也不会产生任何真实副作用。
 *
 * 环境变量：
 *   RG_REPLAY_TRAJ   轨迹文件路径（必填）
 *   RG_REPLAY_OUT    回放结果输出路径（必填）
 *   RG_REPLAY_POLICY collect | throw（默认 collect）
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { Replayer, isReplayedStatus } from '../replayer.mjs';
import { parseTrajectory } from '../trajectory.mjs';
import { judge } from '../verdict.mjs';
import { setSession } from '../index.mjs';

const trajPath = process.env.RG_REPLAY_TRAJ;
const outPath = process.env.RG_REPLAY_OUT;

if (trajPath && outPath) {
  const policy = process.env.RG_REPLAY_POLICY === 'throw' ? 'throw' : 'collect';

  let trajectory;
  try {
    trajectory = parseTrajectory(readFileSync(trajPath, 'utf8'));
  } catch (err) {
    writeFileSync(
      outPath,
      JSON.stringify({ ok: false, loadError: String(err?.message ?? err) }, null, 2),
      'utf8',
    );
    process.stderr.write(`replayguard: 无法载入轨迹 ${trajPath}：${err?.message ?? err}\n`);
    process.exit(2);
  }

  const replayer = new Replayer({ trajectory, policy });
  setSession(replayer);

  let agentError = null;
  let written = false;

  const flush = () => {
    if (written) return;
    written = true;
    try {
      replayer.finalize();
      const coverage = {
        recorded: replayer.events.length,
        replayed: replayer.provenance.filter((p) => isReplayedStatus(p.status)).length,
      };
      const verdict = judge(replayer.findings, { coverage });
      writeFileSync(
        outPath,
        JSON.stringify(
          {
            ok: agentError === null,
            agentError,
            findings: replayer.findings,
            provenance: replayer.provenance,
            coverage,
            verdict,
            firstDivergence: replayer.firstDivergence(),
            entropy: replayer.ledger.length,
            integrity: replayer.integrity,
          },
          null,
          2,
        ),
        'utf8',
      );
    } catch {
      /* 退出阶段不再抛错 */
    }
  };

  const capture = (err) => {
    const e = err instanceof Error ? err : new Error(String(err));
    agentError = {
      name: e.name,
      message: e.message,
      stack: typeof e.stack === 'string' ? e.stack.split('\n').slice(0, 6).join('\n') : null,
      code: e.code ?? null,
    };
  };

  process.on('uncaughtException', (err) => {
    capture(err);
    process.stderr.write(`replayguard: 被测程序抛出未捕获异常：${err?.message ?? err}\n`);
    flush();
    process.exit(1);
  });

  process.on('unhandledRejection', (reason) => {
    capture(reason);
    process.stderr.write(`replayguard: 被测程序出现未处理的 Promise 拒绝：${reason}\n`);
    flush();
    process.exit(1);
  });

  process.on('exit', flush);

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      flush();
      process.exit(130);
    });
  }
}
