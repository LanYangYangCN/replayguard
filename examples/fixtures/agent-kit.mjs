/**
 * 示例 Agent 的"内核"。
 *
 * 把 agent 的行为抽成一个工厂函数，好处是：
 *   - demo 可以用不同的 options 造出各种"变体"，演示不同结论；
 *   - 测试可以精确控制输入漂移、缺失步骤、熵泄漏这些场景；
 *   - 录制与回放跑的是同一份代码逻辑，差异只来自 options。
 *
 * 这个 agent 刻意包含了几种真实存在的非确定性来源：
 *   - 步骤外读 Date.now()      —— 靠全局熵账本对齐
 *   - 步骤内读 Date.now()      —— 靠步骤归属对齐
 *   - mock 工具返回固定内容    —— 完全可以复现
 */

export function createAgent(options = {}) {
  const {
    promptVersion = 'v1',
    includeNotesTool = true,
    extraClockReads = 0,
    callUnknownTool = false,
    failSummarize = false,
  } = options;

  const messages = [
    { role: 'system', content: `你是笔记助手（提示词版本 ${promptVersion}）` },
    { role: 'user', content: '请总结 /notes.txt 的内容' },
  ];

  return async function run(s) {
    // 步骤外读时钟：录制时进全局账本，回放时按序发牌
    const started = Date.now();

    const plan = await s.llm('plan', { messages, temperature: 0 }, async () => {
      // 步骤内读时钟：录制时归属于这一步
      const ts = Date.now();
      return { next: 'read_notes', plannedAt: ts };
    });

    let notes = '';
    if (includeNotesTool) {
      notes = await s.tool('read_notes', { path: '/notes.txt' }, async () => {
        return 'alpha\nbeta\ngamma\n';
      });
    }

    if (callUnknownTool) {
      await s.tool('unknown_tool', { probe: true }, async () => 'never-in-recording');
    }

    for (let i = 0; i < extraClockReads; i += 1) {
      Date.now(); // 额外的步骤外读时钟：用来演示熵泄漏
    }

    const summary = await s.llm(
      'summarize',
      { messages: [...messages, { role: 'user', content: notes }], temperature: 0 },
      async () => {
        if (failSummarize) throw new Error('摘要步骤失败（录制时就是这样）');
        return 'alpha, beta, gamma';
      },
    );

    return { plan, summary, elapsed: Date.now() - started };
  };
}

/** 供 CLI 子进程入口使用：跑一次默认 agent。 */
export async function runAgent(session, options = {}) {
  const agent = createAgent(options);
  const result = await agent(session);
  return result;
}
