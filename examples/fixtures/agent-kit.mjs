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
    concurrentTools = false,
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

    // 两个真正并发的工具调用。
    //
    // 关键点：Promise.all 的两个参数是**先求值再 await**的，
    // 所以两个工具的 t0 都落在对方 t1 之前 —— 时间区间重叠 ⇒ 没有因果关系。
    // 慢的那个故意拖长，让**完成顺序与启动顺序相反**：
    // 录制时 fast_tool 先完成，回放时回放器按启动顺序同步匹配（slow_tool 先），
    // 于是形成一次"并发重排" —— v0.1.0 会误报成 STEP_ORDER_CHANGED，
    // v0.2.0 识别为无因果关系的调度抖动，只记一条 info。
    if (concurrentTools) {
      await Promise.all([
        s.tool('slow_tool', { id: 'slow' }, async () => {
          await new Promise((r) => setTimeout(r, 20));
          return 'slow-result';
        }),
        s.tool('fast_tool', { id: 'fast' }, async () => 'fast-result'),
      ]);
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
