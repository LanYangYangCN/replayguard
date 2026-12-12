/**
 * "改过代码"的同一个 agent —— 提示词版本从 v1 变成 v2。
 *
 * 用法（演示输入漂移检测）：
 *   node --import ../src/hooks/replay-hook.mjs examples/fixtures/agent-modified.mjs
 *
 * 回放时这一步的输入指纹必然与录制不一致，replayguard 会立刻报出
 * "输入漂移"，而不是把旧输出冒充成新结果。
 */

import { session } from '../../src/index.mjs';
import { createAgent } from './agent-kit.mjs';

const s = session();
const agent = createAgent({ promptVersion: 'v2' });

try {
  const result = await agent(s);
  console.log('[agent-v2] 完成：', JSON.stringify(result));
} catch (err) {
  console.error('[agent-v2] 失败：', err?.message ?? err);
  process.exitCode = 1;
}
