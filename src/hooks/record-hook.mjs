/**
 * 录制钩子（`--import` 预加载）。
 *
 * 在被录制的主程序之前运行，负责：
 *   1. 建一个 Recorder 并注册成活动会话；
 *   2. 在进程退出时把轨迹写到磁盘（同步写，确保一定落盘）。
 *
 * 环境变量：
 *   RG_RECORD_OUT   轨迹输出路径（必填）
 *   RG_RECORD_NAME  轨迹名
 *   RG_RECORD_META  JSON 字符串形式的元信息
 */

import { writeFileSync } from 'node:fs';
import { Recorder } from '../recorder.mjs';
import { setSession } from '../index.mjs';

const out = process.env.RG_RECORD_OUT;

if (out) {
  let meta = {};
  if (process.env.RG_RECORD_META) {
    try {
      meta = JSON.parse(process.env.RG_RECORD_META);
    } catch {
      meta = { raw: process.env.RG_RECORD_META };
    }
  }

  // startedAt 只有在显式提供时才带上这个键 —— 传 undefined 也会被
  // Recorder 当成"显式指定"，那会让轨迹丢掉时间戳而不是用当前时间。
  const recorderOptions = {
    name: process.env.RG_RECORD_NAME ?? null,
    meta,
    agentVersion: process.env.RG_RECORD_AGENT_VERSION ?? null,
  };
  if (process.env.RG_RECORD_STARTED_AT !== undefined) {
    // 固定时间戳 → 头部与创世哈希可复现
    recorderOptions.startedAt = process.env.RG_RECORD_STARTED_AT;
  }
  const recorder = new Recorder(recorderOptions);

  setSession(recorder);

  let written = false;
  const flush = () => {
    if (written) return;
    written = true;
    try {
      recorder.finalize();
      writeFileSync(out, recorder.toJSONL(), 'utf8');
    } catch {
      /* 退出阶段不再抛错 */
    }
  };

  process.on('exit', flush);

  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      flush();
      process.exit(130);
    });
  }
}
