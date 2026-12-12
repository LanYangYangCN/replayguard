/**
 * CLI 入口：并发工具调用的 agent。
 *
 * 用法：
 *   node --import ../src/hooks/record-hook.mjs examples/fixtures/agent-concurrent.mjs
 *   node --import ../src/hooks/replay-hook.mjs examples/fixtures/agent-concurrent.mjs
 *
 * 这个 agent 演示 v0.2.0 的核心能力：**两个并发工具调用的完成顺序抖动，
 * 不应该被当成"步骤顺序被破坏"**。
 *
 * 录制时 slow_tool 比 fast_tool 慢，完成顺序与启动顺序相反；
 * 回放时回放器按启动顺序同步匹配，于是形成一次"并发重排"。
 * 时间区间重叠意味着两者之间没有因果关系 —— 这属于调度抖动，不影响保真性。
 */

import { session } from '../../src/index.mjs';
import { createAgent } from './agent-kit.mjs';

const s = session();
const agent = createAgent({ concurrentTools: true });

try {
  const result = await agent(s);
  console.log('[agent-concurrent] 完成：', JSON.stringify(result));
} catch (err) {
  console.error('[agent-concurrent] 失败：', err?.message ?? err);
  process.exitCode = 1;
}
