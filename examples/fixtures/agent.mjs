/**
 * CLI 入口：录制用 / 回放用。
 *
 * 用法：
 *   node --import ../src/hooks/record-hook.mjs examples/fixtures/agent.mjs
 *   node --import ../src/hooks/replay-hook.mjs examples/fixtures/agent.mjs
 *
 * 注意：这里的 mock "LLM" 与 mock "工具" 都不打任何网络，
 * 整套流程可以完全离线跑。
 */

import { session } from '../../src/index.mjs';
import { createAgent } from './agent-kit.mjs';

const s = session();
const agent = createAgent();

try {
  const result = await agent(s);
  console.log('[agent] 完成：', JSON.stringify(result));
} catch (err) {
  console.error('[agent] 失败：', err?.message ?? err);
  process.exitCode = 1;
}
