# replayguard

> **v0.2.0** · 智能体轨迹回放保真性门禁 —— **证明这次回放真的复现了原始运行，而不是编了一个故事**。

一个零依赖的 Node.js 工具：把 Agent 的每一次 LLM 调用、工具调用记录成带哈希链的轨迹，
在回放时**逐项核对**这次回放是否忠实 —— 然后给出**分层的结论**：
这次失败到底是「证据不可用」还是「行为真的变了」。

```
零依赖 · 无第三方包 · Node ≥ 20.6 · **164** 个测试用例 · 全程离线可演示
```

---

## 目录

- [它解决什么痛点](#它解决什么痛点)
- [核心洞察：两层结论](#核心洞察两层结论)
- [并发不是违规](#并发不是违规)
- [和现有工具的区别](#和现有工具的区别)
- [快速开始](#快速开始)
- [它到底做了什么](#它到底做了什么)
- [规则码表](#规则码表)
- [CLI 参考](#cli-参考)
- [库用法](#库用法)
- [依赖清单与运行方式](#依赖清单与运行方式)
- [示例输出](#示例输出)
- [接入 CI](#接入-ci)
- [已知局限](#已知局限)

---

## 它解决什么痛点

调研（GitHub API 检索 + Hacker News + 开源社区）时发现一件事：
**Agent 的「录制 / 回放」赛道已经很挤，但「回放是否忠实」几乎没人管。**

| 现有工具 | 星数 | 它解决的问题 | 它**没有**解决的问题 |
|---|---|---|---|
| [OrcaReplay](https://github.com/Continuum-AI-Corp/OrcaReplay) | 1302★ | 录制 / 回放 / 分叉 | 回放的保真性没有被验证 |
| [ATaC](https://github.com/ATaC-team/ATaC) | 299★ | Agent 轨迹录制回放 | 同上 |
| [reeltime / tapedeck](https://github.com/vedanth2406/reeltime) | 0★ | 确定性录制回放、fork、diff | 同上（设计文档里明确要求"响亮失败而非静默分歧"，但没实现校验） |
| [agent-replay](https://github.com/thehypewipe/agent-replay) | 1★ | 本地记录 + 成本统计 | 同上 |
| [agent-trace](https://github.com/hsooligan95/agent-trace) | 0★ | 防篡改哈希链 | 只有链，没有回放保真性判定 |
| [causal-agent-replay](https://github.com/jaineet17/causal-agent-replay) | 18★ | 反事实回放与因果归因 | 不校验回放本身是否成立 |

用 GitHub 搜索 API 检索本项目的三个核心关键词，结果是空白的：

| 检索词 | 仓库总数 | 相关命中 |
|---|---|---|
| `replay fidelity verification agent` | 1 | 0 |
| `replay divergence detection trajectory` | 0 | 0 |
| `determinism audit agent trace` | 4 | 0 |

**这个空缺是有代价的。** 现有工具都默认「回放 = 原运行」。而这个假设在五种情况下会悄悄失效：

1. **输入漂移**
   你改了 prompt 或工具参数的构造方式，代码现在传给边界另一侧的输入变了。
   录制的输出是基于**旧输入**算出来的 —— 工具却照样把旧输出返回给你。
   于是你看着一条「从未发生过」的轨迹，得出一个关于修复效果的结论。

2. **步骤失配**
   回放请求了录制里没有的步骤。若放行，程序就会发起**真实调用**（真扣钱、真写库、真发邮件）。
   这条轨迹从此混杂了「录制的」和「真实的」数据，全部结论作废。

3. **熵泄漏**
   时间、随机数、UUID 没有被接管，或被绕过使用。同一份代码重放两次，结果不一样。

4. **记录被改**
   轨迹是证据。被手改过的证据不能用来下结论 —— 但没有任何工具会告诉你这件事。

5. **并发顺序抖动被误判**（v0.2.0 新增修掉的）
   两个互不依赖的工具并发调用，完成顺序每次都可能不同。
   线性比对会把它判成「步骤顺序被破坏」——**一个假阳性**，
   而假阳性会训练用户忽略这条告警，等真违规来的时候也一起忽略。

第 1 条最要命。**这是 Agent 开发里的「海森堡 bug」**：你观察它的时候，它就变了。
开发者盯着一条看似正常的回放轨迹，修改代码，再回放一次 —— 轨迹变了，
于是他确信「我的修复起作用了」。但他其实不知道，轨迹之所以变，
可能只是因为**录制的输出早就跟当前代码对不上了**。

replayguard 的立场：**回放的忠实性是一个需要被证明的命题，不是一个可以假设的前提。**

---

## 核心洞察：两层结论

绝大多数工具只有一个「红 / 绿」信号。这在 Agent 场景下会误导人：

```
录制回放失败
   ├─ 证据不可信（记录被改 / 轨迹混入真实调用 / 熵泄漏）
   │     → 你看到的差异说明不了任何问题，得多跑几次
   └─ 证据可信（输入确实变了）
         → Agent 行为真的改变了，这就是你要的信号
```

把这两件事混在一个红/绿里，开发者会去修一个根本不存在的问题。
所以 replayguard 的结论是**两层**的：

| 层 | 结论 | 含义 | 能否据此下行为结论 |
|---|---|---|---|
| 证据层 | `TAMPERED` | 记录被改过 | ❌ 全部作废 |
| 证据层 | `CONTAMINATED` | 回放混入了录制之外的数据 | ❌ 证据不可用 |
| 证据层 | `NON_DETERMINISTIC` | 熵泄漏，回放不可复现 | ❌ 请勿下结论 |
| 行为层 | `DIVERGED` | 输入变了 → 行为确实变了 | ✅ 这正是你要的信号 |
| 行为层 | `FAITHFUL` | 每一步输入输出一致 | ✅ 行为未改变 |

证据层优先于行为层。**证据不可信时，工具会明说「别下结论」**，而不是给你一个红色的 CI。

---

## 并发不是违规

这是 v0.2.0 的核心，也是 v0.1.0 最大的一个坑。

**问题**：两个互不依赖的工具并发调用。`Promise.all([fetch_a(), fetch_b()])` ——
`fetch_b` 抢在 `fetch_a` 之前完成，是完全正常的、**与正确性无关**的事。
但线性比对会把完成顺序的差异当成「步骤顺序被破坏」。

v0.1.0 实测：3 步的并发 agent 回放后得到 **4 条发现 / 2 条 error / `CONTAMINATED` / 覆盖 0/3**。
全是假阳性。

**解法**：不再用「线性序列」思考并发，而是用 **happens-before 偏序**。

```
时间区间重叠  ⇒  没有因果关系  ⇒  顺序互换不构成违规
```

具体做法：

1. **录制时记下每一步的时间区间** `[t0, t1]`（单调时钟，纳秒级）。
2. **回放时从区间推出偏序**：
   - `a.t1 <= b.t0` ⇒ `a` happens-before `b` ⇒ `a` 是 `b` 的前驱；
   - 区间重叠 ⇒ 两者并发，**没有**先后关系。
3. **匹配时只从「前驱已满足」的候选里选**（ready-set 匹配），
   而不是按顺序硬对。
4. **并发步骤换了先后 ⇒ 记一条 `RG016`（info 级），不阻断**。
   真正的前驱被破坏 ⇒ `RG013`（error 级），照旧阻断。

```
v0.1.0：并发回放 → 4 条发现 / 2 error / CONTAMINATED / 覆盖 0/3   ← 全是假阳性
v0.2.0：并发回放 → 1 条 info  / FAITHFUL   / TRUSTED  / 覆盖 3/3   ← 正确
```

上面这组数字是**真跑出来的**，复现脚本在仓库里：

```bash
npm run repro    # examples/repro-concurrency.mjs
```

它跑的是同一份 agent 代码两次 —— 行为完全一致，只是完成顺序不同。
在 v0.1.0 的代码上跑它，你会看到上面那行 `CONTAMINATED`。

**前驱集合用极大元约简**：串行 N 步里第 i 步有 i-1 个前驱，全存是 O(N²)。
但传递性保证只存「极大元」（传递冗余的那些可省）就够 ——
线性算法即可，与偏序语义完全等价。

**父子关系用 `AsyncLocalStorage` 推断，不用同步栈**：
同步栈分不清「嵌套在 a 里」和「与 a 并发」——
`Promise.all([rec.tool('a'), rec.tool('b')])` 里调用 b 时 a 的 thunk 还挂在栈上，
栈顶仍是 a，b 会被误判成 a 的子步骤，导致前驱成环、整体退化成线性链。
`AsyncLocalStorage` 跟随异步调用链，只有真在 a 的 thunk 里调用的才算孩子。

> 这三条（偏序 / 极大元约简 / ALS）也是本项目与所有竞品最实在的差别 ——
> Day 12 检索的 5 组并发机制词全部 0 命中，竞品只记线性序列。

---

## 和现有工具的区别

| | replayguard | 录制/回放类工具 | 传统 trace/eval 平台 |
|---|---|---|---|
| 记录轨迹 | ✅ | ✅ | ✅ |
| 回放轨迹 | ✅ | ✅ | 部分 |
| **验证回放是否忠实** | ✅ **这是核心** | ❌ 默认假设忠实 | ❌ |
| **区分"证据无效"与"行为变了"** | ✅ 两层结论 | ❌ 单一红绿 | ❌ |
| **并发顺序抖动不误判** | ✅ 偏序 + ready-set | ❌ 线性序列比对 | — |
| **回放时永不发起真实调用** | ✅ 强制 | 部分（静默降级是常见坑） | — |
| 篡改检测 | ✅ 哈希链 | ❌ | ❌ |
| 确定性静态审计 | ✅ 源码级 | ❌ | ❌ |
| 结论可复现 | ✅ 离线零成本 | 视工具而定 | 常常要调 API |
| 需要额外 API 成本 | **0** | 0~取决于模型 | 常常有 |

**一句话区别**：它们负责**产生**回放，replayguard 负责**检验**回放。

---

## 快速开始

```bash
git clone <this-repo> && cd replayguard
node examples/demo.mjs        # 一次跑完五种结论 + 并发场景，全程离线
npm test                      # **164** 个测试用例
```

### 30 秒上手

把你的 Agent 的「边界穿越」包一层 `session.step()`，其余什么都不用改：

```js
import { session } from 'replayguard';

const s = session();                    // 由 CLI 注入；库用法里自己 new Recorder()

const plan = await s.llm('plan', { messages }, async () => api.chat(messages));
const notes = await s.tool('read_notes', { path }, async () => fs.readFile(path, 'utf8'));
```

然后：

```bash
# 录制
replayguard record --agent ./my-agent.mjs --out traj.jsonl

# 回放并判定
replayguard replay --agent ./my-agent.mjs --traj traj.jsonl
```

### 并发步骤

并发调用**不用做任何特殊处理**——包一层就行，偏序是自动推出来的：

```js
// 这两个调用的完成顺序每次都可能不同，但它们之间没有因果关系。
// replayguard 认得出这是并发，不会报"顺序被破坏"。
const [a, b] = await Promise.all([
  s.tool('fetch_a', { id: 1 }, async () => api.get('/a')),
  s.tool('fetch_b', { id: 2 }, async () => api.get('/b')),
]);
```

---

## 它到底做了什么

### 1. 录制：把边界穿越变成证据

`session.step(kind, name, inputs, fn)` 记录六样东西：**输入**（含内容指纹）、
**输出**（含内容指纹）、**成败**、**时间区间** `[t0, t1]`、**父步骤**、**显式依赖**。
thunk 正常执行、异常照常抛出 —— 录制不改变被录制代码的行为。

同时接管五个熵源，把「不可复现的量」也变成记录：

```
Date.now · Math.random · crypto.randomUUID · performance.now · process.hrtime.bigint
```

熵访问会按「归属」分类：**步骤内**的熵算步骤的账，**步骤外**的熵进全局账本。
这一步很关键 —— 它让回放可以逐字节复现原始运行，而不只是「差不多」。

> 实现细节：Node 运行时自身（定时器、http 解析器）也会调用 `process.hrtime.bigint()`。
> replayguard 通过调用栈判定「这次熵访问是不是被测代码发起的」，避免把运行时噪声记进账本
> 导致假警报。
>
> v0.2.0 新增：步骤的**时间区间**用另一条时钟测 —— 模块加载时就抓好的
> `process.hrtime.bigint` 原始引用（不受熵接管补丁影响）。
> 否则时间读数会进熵账本，导致回放时账本错位。

### 2. 回放：只核对，不执行

回放器**永不执行**你的 thunk。它只做三件事：

- 取出录制的输出；
- **重新计算**当前代码产出的输入指纹，与录制值比对；
- 检查步骤的存在性、顺序、熵账本是否对得上。

缺失的步骤返回 `undefined` 并被记为发现 —— **绝不静默降级成真实调用**。
这是从 tapedeck 的设计文档里抄来的一条铁律：

> *Loud failure over silent divergence. Never quietly fall through to a live request —
> that's how a debugger lies to you.*

### 3. 判定：先看证据，再看行为

见[上文两层结论](#核心洞察两层结论)。

### 4. 差分：规范序对齐，不是按下标硬比

一次工具调用被跳过之后，后面所有步骤都错位了。逐下标比对会把「一处改动」报成「全线飘红」。

v0.2.0 的做法是：先把两条轨迹各自映射到**规范序**（偏序的拓扑排序，同层按 seq 字典序打破平局），
再在规范序上做**最长公共子序列**对齐，输出 `equal / changed / added / removed`，
并精确指出**首个差异**。

规范序保证「完成顺序翻转但语义相同」的两份轨迹比对结果仍然是 `identical`。

### 5. 审计：静态扫源码，揪出没被接管的非确定性

回放能不能忠实，取决于源码里有没有「漏网」的随机性来源。replayguard 会静态扫描源码：

| 规则 | 例子 | 级别 |
|---|---|---|
| `RG030 UNCONTROLLED_CLOCK` | `new Date()`（无参） | ❌ 错误 |
| `RG031 UNCONTROLLED_NETWORK` | 裸 `fetch(...)` | ⚠️ 警告 |
| `RG032 UNCONTROLLED_IO` | 裸 `fs.readFileSync(...)` | ⚠️ 警告 |
| `RG035 UNCONTROLLED_PROCESS` | `execSync` / `spawn` | ⚠️ 警告 |
| `RG034 CONTROLLED_ENTROPY` | `Math.random()`（已被接管，但要放在步骤外） | · 提示 |

> `new Date()` 是特例：`Date.now` 被接管了，但**无参构造**直接读系统时钟，接管不到。
> 这是真实项目里最常见的漏网点。

扫描前会先用一个手写的小词法器把注释和字符串字面量抹掉（保持字符位置不变），
所以注释里的 `Date.now()` 不会被误报。

---

## 规则码表

回放码（`FINDING_CODES`）、异常码（`ERROR_CODES`）、审计码（`AUDIT_CODES`）三套互不重叠。
异常对象的 `code` 字段携带的就是**导致它的那条发现的码**——
所以 `catch (e) { if (e.code === 'RG010') ... }` 就能直接分流。

| 码 | 规则 | 含义 | 级别 / 结论 |
|---|---|---|---|
| `RG000` | `ReplayGuardError` | 通用异常基类 | — |
| `RG001` | `TRAJECTORY_TAMPERED` | 哈希链断裂，记录被改过 | ❌ `TAMPERED` |
| `RG002` | `RECORDED_FAILURE` | 录制时这一步就是失败的，回放如实重抛 | ❌ 错误 |
| `RG010` | `INPUT_DRIFT` | 步骤输入与录制不一致 | ❌ `DIVERGED` |
| `RG011` | `STEP_MISSING` | 录制里没有这一步 | ❌ `CONTAMINATED` |
| `RG012` | `STEP_UNREACHABLE` | 录制里有这一步，回放没走到 | ⚠️ 警告 |
| `RG013` | `STEP_ORDER_CHANGED` | **真正的依赖顺序**被破坏 | ❌ `CONTAMINATED` |
| `RG014` | `STEP_REPEATED` | 同一步骤回放时执行了第二次 | ❌ `CONTAMINATED` |
| `RG015` | `STEP_SKIPPED` | 因前面顺序错乱被跳过的步骤又出现了 | ❌ `CONTAMINATED` |
| `RG016` | `CONCURRENT_REORDER` | 并发步骤换了先后 —— 无害的调度抖动 | · 信息（**不阻断**） |
| `RG020` | `ENTROPY_*` | 熵账本对不上（三个变体，见下） | ❌ `NON_DETERMINISTIC` |
| `RG030` | `UNCONTROLLED_CLOCK` | 无参 `new Date()` | ❌ 错误 |
| `RG031` | `UNCONTROLLED_NETWORK` | 裸 `fetch(...)` | ⚠️ 警告 |
| `RG032` | `UNCONTROLLED_IO` | 裸 `fs.readFileSync(...)` | ⚠️ 警告 |
| `RG033` | `GLOBAL_ENTROPY` | 步骤外的熵访问 | ⚠️ 警告 |
| `RG034` | `CONTROLLED_ENTROPY` | `Math.random()` 位置不对 | · 提示 |
| `RG035` | `UNCONTROLLED_PROCESS` | `execSync` / `spawn` | ⚠️ 警告 |
| `RG036` | `RECORDED_FAILURE` | 录制时这一步就是失败的（轨迹侧） | · 提示 |

`RG020` 的三个变体共用一个码，靠 `rule` 区分：

| `rule` | 触发条件 |
|---|---|
| `ENTROPY_LEDGER_EXHAUSTED` | 回放期间读了熵，但录制里没有对应记录 |
| `ENTROPY_MISATTRIBUTED` | 录制时在步骤**内**读的熵，回放时在步骤**外**读 |
| `ENTROPY_SOURCE_MISMATCH` | 同一位置的熵源被换掉了 |

---

## CLI 参考

```
replayguard record  --agent <entry.mjs> --out <traj.jsonl> [--name <名字>] [--meta <json>] [--started-at <ISO 时间>]
replayguard replay  --agent <entry.mjs> --traj <traj.jsonl> [--policy collect|throw] [--json] [--junit <out.xml>]
replayguard verify  <traj.jsonl> [--json]
replayguard audit   <traj.jsonl> [--src <file> ...] [--json]
replayguard diff    <a.jsonl> <b.jsonl> [--json]
replayguard show    <traj.jsonl>
replayguard version
replayguard help
```

| 子命令 | 作用 | 退出码 |
|---|---|---|
| `record` | 录制一次运行，产出轨迹文件 | 0 = 正常，2 = 用法错误 |
| `replay` | 回放并判定保真性 | 0 = `FAITHFUL`，1 = 有发现，2 = 用法错误 |
| `verify` | 校验哈希链完整性 | 0 = 完整，1 = 断裂 |
| `audit` | 确定性审计（轨迹 + 源码） | 0 = 无错误级发现，1 = 有 |
| `diff` | 两条轨迹的差分 | 0 = 完全一致，1 = 有差异 |
| `show` | 打印轨迹内容 | 0 = 正常 |
| `version` | 打印版本号 | 0 = 正常 |
| `--version` | 同 `version` | 0 = 正常 |
| `-v` | 同 `version` | 0 = 正常 |
| `help` | 打印帮助 | 0 = 正常 |
| `--help` | 同 `help` | 0 = 正常 |
| `-h` | 同 `help` | 0 = 正常 |

**退出码**：0 = 通过、1 = 发现问题、2 = 用法错误。
2 与 1 分开，是为了让 CI 能区分「代码有问题」和「你命令敲错了」——
全红一片但看不出是哪一类，是排查时最烦的事。

**`--policy`**：`collect`（默认）跑完整条轨迹、收集全部发现，适合 CI 门禁；
`throw` 在第一个问题处立刻抛异常，适合交互式调试。

**`--json`**：stdout 只有 JSON（被测程序自己的输出自动改道 stderr），可直接喂给脚本。
**`--junit`**：输出 JUnit XML，CI 面板能直接渲染。

**`--started-at`**：固定头部时间戳。头部哈希（创世哈希）是整条哈希链的起点，
不固定的话，两次录制的链上每一环都会因为它而不同 —— 跨次 diff 轨迹时看到的是
"整条都变了"，而不是"到底哪一步变了"。固定后头部与创世哈希可复现。

> 注意：固定 `--started-at` **不会**让整条轨迹逐字节相同。条目里记的是 agent
> 真实读到的熵值（时钟、随机数）和**真实耗时**，两次运行本来就不一样 —— 那是设计如此，
> 不是缺陷。要做 golden file，比对的是**步骤结构与回放结论**，不是原始字节。

---

## 库用法

```js
import { Recorder, Replayer, judge, diffTrajectories, auditSource } from 'replayguard';

// —— 录制 ——
const rec = new Recorder({ name: 'run-1', meta: { build: 'abc123' } });
await agent(rec);                    // agent 里用 rec.llm(...) / rec.tool(...)
rec.dispose();
const trajText = rec.toJSONL();       // JSONL 文本，含哈希链

// —— 回放并判定 ——
const { parseTrajectory } = await import('replayguard');
const trajectory = parseTrajectory(trajText);

const replayer = new Replayer({ trajectory, policy: 'collect' });
await agent(replayer);                // 同一个 agent，thunk 不会被执行
replayer.finalize();

const verdict = judge(replayer.findings, {
  coverage: {
    recorded: replayer.events.length,
    // 注意：用 isReplayedStatus，不要写 `status === 'replayed'`。
    // 并发步的状态是 'concurrent'，只认 'replayed' 会把并发步漏出覆盖数，
    // 让「明明全部回放出来了」显示成覆盖不全 —— v0.1.0 踩过这个坑。
    replayed: replayer.provenance.filter((p) => isReplayedStatus(p.status)).length,
  },
});

console.log(verdict.verdict);        // FAITHFUL | DIVERGED | ...
console.log(verdict.trustworthy);     // 证据能不能当证据用
console.log(verdict.summary);         // 一句话结论
console.log(replayer.firstDivergence());  // 首个偏离（含录制输入 vs 现在输入）
```

想直接看并发关系长什么样：

```js
import { buildPlan, summarizePlan } from 'replayguard';

const plan = buildPlan(replayer.events);
console.log(summarizePlan(plan));
// { mode: 'partial-order', steps: 5, concurrentPairs: 1, groups: [[2, 3]] }
```

---

## 依赖清单与运行方式

### 依赖

**运行时依赖：0 个。** 不装任何 npm 包。

用到的东西全部来自 Node 内置：

| 用途 | 内置模块 |
|---|---|
| 内容哈希 | `node:crypto` |
| 测试框架 | `node:test` + `node:assert` |
| 子进程（CLI 拉起被测程序） | `node:child_process` |
| 异步上下文（父子步骤推断） | `node:async_hooks`（`AsyncLocalStorage`） |
| 预加载钩子（`--import`） | Node ≥ 20.6 内置，无需 loader 库 |

### 环境要求

- **Node.js ≥ 20.6**（`--import` 预加载钩子 + `node:test` 稳定版）
- 无需网络、无需 Docker、无需 Python
- 跨平台：Windows / macOS / Linux 均可

### 运行

```bash
npm test                 # 全部测试
npm run demo             # 离线演示（五种结论 + 并发场景）
npm run repro            # 复现 v0.1.0 的并发假阳性，并展示修复后的结论
npm run lint             # 语法检查
npm run sync             # 文档与实现对账（README ↔ 代码）

node src/cli.mjs --help          # 直接跑
npm link && replayguard --help   # 安装成全局命令
```

### 代码规模

- src/ 下 **13** 个模块（单向外向 DAG，无循环依赖）
- 公开导出 **54** 个

### 作为库使用

```bash
npm install replayguard
```

```js
import { Recorder, Replayer, judge } from 'replayguard';
```

---

## 示例输出

> 以下全部是 `node examples/demo.mjs` 与 CLI 的**真实输出**，直接复制自运行结果。
>
> 其中**耗时、时钟读数、轨迹起点**每次运行都会不同（那是真实时间，不是缺陷），
> 其余部分（结论、发现、规则码、哈希前缀）是稳定的。

### 回放判定：完全一致

```
replayguard · 回放保真性报告
规模：3 个录制步骤 · 3 次熵访问 · 覆盖 3/3 步

  结论    FAITHFUL  完全一致
  证据    TRUSTED  可信
  说明    回放与录制的每一步输入输出一致（覆盖 3/3 步）：证据可信，行为未改变。

发现（0）：没有任何问题。
```

### 回放判定：输入漂移

```
replayguard · 回放保真性报告
规模：3 个录制步骤 · 3 次熵访问 · 覆盖 1/3 步

  结论    DIVERGED  行为已改变
  证据    TRUSTED  可信
  说明    步骤输入发生变化（覆盖 1/3 步）：证据可信，Agent 行为确实改变了。

发现（2）
  ✗ [RG010] INPUT_DRIFT                步骤 "plan" 的输入与录制不一致 —— 录制的输出对应的是旧输入，继续返回它等同于伪造证据
      步骤 seq=0  录制 1c1cd54992… → 现在 1f7da9aae3…
  ✗ [RG010] INPUT_DRIFT                步骤 "summarize" 的输入与录制不一致 —— 录制的输出对应的是旧输入，继续返回它等同于伪造证据
      步骤 seq=2  录制 2393ae60d6… → 现在 8c131262eb…

首个偏离
  第 1 步  llm:plan  (seq=0)
  录制输入  {"messages":[{"content":"你是笔记助手（提示词版本 v1）","role":"system"},{"content":"请总结 /notes.txt 的内容","role":"user"}],"temperature":0}
  现在输入  {"messages":[{"content":"你是笔记助手（提示词版本 v2）","role":"system"},{"content":"请总结 /notes.txt 的内容","role":"user"}],"temperature":0}
```

### 回放判定：并发顺序抖动（v0.2.0 新增）

```
replayguard · 回放保真性报告
规模：5 个录制步骤 · 3 次熵访问 · 覆盖 5/5 步

  结论    FAITHFUL  完全一致
  证据    TRUSTED  可信
  说明    回放与录制的每一步输入输出一致（覆盖 5/5 步）：证据可信，行为未改变。

发现（1）
  · [RG016] CONCURRENT_REORDER         步骤 "slow_tool" 与 "fast_tool" 在录制时是并发的（时间区间重叠，没有因果关系），回放里换了先后顺序 —— 属于调度抖动，不影响保真性
      tool:fast_tool（seq=3）与 tool:slow_tool（seq=2）在录制时并发
```

> 对照 v0.1.0：同样的场景会得到 **2 条 error + `CONTAMINATED` + 覆盖 0/5**。
> 那两条「错误」说的其实是「你这次的网络返回得快一点」。

### 查看轨迹：并发簇与耗时

```
$ replayguard show conc.jsonl
轨迹：agent-concurrent   起点 2026-12-12T02:59:15.424Z
步骤 5 个 · 熵访问 3 次
并发簇 1 组：#2,3

  ·  熵 Date.now = 1797044355427  (步骤外)
  ·  熵 Date.now = [CARD]  (步骤 0)
    0  llm:plan  0.25ms  in 1c1cd54992… out d2bdf77747…
    1  tool:read_notes  0.08ms  in 03eea150f3… out 473e981f12…
    3  tool:fast_tool  ‖并发#1  0.02ms  in e5848d1167… out 77a1cef7a2…
    2  tool:slow_tool  ‖并发#1  20.40ms  in e3960cb90a… out 92a132e6da…
    4  llm:summarize  0.07ms  in 2393ae60d6… out 7b9f410371…
  ·  熵 Date.now = 1797044355449  (步骤外)
```

注意 `3` 排在 `2` 前面 —— 那是**完成顺序**。
`‖并发#1` 标出它们属于同一个并发簇。

### 确定性审计

```
replayguard · 确定性审计
源码：./examples/fixtures/sample-agent.mjs
轨迹：agent-v1

发现（5）：错误 1 · 警告 3 · 提示 1

  ✗ [RG030] UNCONTROLLED_CLOCK         无参 new Date() 直接读系统时钟，未被回放接管 —— 每次运行结果都不同
      ./examples/fixtures/sample-agent.mjs:2  new Date()
  ⚠ [RG033] GLOBAL_ENTROPY             有 2 次熵访问发生在录制步骤之外 —— 回放时靠全局账本对齐，代码结构一变就会整体错位
      数量 2  {"Date.now":2}
  ⚠ [RG031] UNCONTROLLED_NETWORK       直接调用 fetch —— 必须包在录制步骤里，否则回放会发起真实请求
      ./examples/fixtures/sample-agent.mjs:4  fetch(
  ⚠ [RG032] UNCONTROLLED_IO            直接读取文件系统 —— 必须包在录制步骤里，否则回放会读到变化的数据
      ./examples/fixtures/sample-agent.mjs:5  readFileSync(
  · [RG034] CONTROLLED_ENTROPY         Math.random 已被回放接管，但必须在步骤外使用（否则熵会被算进步骤内部账本）
      ./examples/fixtures/sample-agent.mjs:6  Math.random(
```

### 轨迹差分

```
replayguard · 轨迹差分
  A：agent-v1   B：agent-v2
  相同 1 · 变更 2 · 新增 0 · 移除 0
  熵访问 A=3 B=3
  比对模式 偏序（已按规范序对齐）

  ~  llm:plan  (输入+输出变了)
  =  tool:read_notes
  ~  llm:summarize  (输入变了)

首个差异位于第 1 步
```

---

## 接入 CI

```yaml
name: agent-regression
on: [pull_request]

jobs:
  replay:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with: { node-version: '20' }

      # 1) 录制基准轨迹（提交到仓库，PR 里复用）
      - run: node src/cli.mjs record --agent ./my-agent.mjs --out baseline.jsonl

      # 2) 用 PR 分支的代码回放基准轨迹
      - run: node src/cli.mjs replay --agent ./my-agent.mjs --traj baseline.jsonl --junit replay.xml

      # 3) 确定性审计：揪出没被接管的随机性来源
      - run: node src/cli.mjs audit baseline.jsonl --src ./my-agent.mjs

      - uses: actions/upload-artifact@v4
        if: always()
        with: { name: replay-report, path: replay.xml }
```

CI 上的读法很重要：**退出码 1 不一定是"Agent 坏了"**。
看结论那一行：

- `DIVERGED` → Agent 行为真的变了，需要人判断这是预期还是回归；
- `CONTAMINATED` / `TAMPERED` / `NON_DETERMINISTIC` → **证据不可用**，这次回放说明不了任何问题，
  修好证据链再来。

---

## 已知局限

诚实地说清楚边界：

1. **不是零改动的通用插桩。** replayguard 需要你把边界穿越包一层 `session.step()`。
   好处是边界语义明确、输入可以显式捕获；代价是侵入式接入。
   （同类工具走 HTTP 层零改动路线，但那样就拿不到"输入指纹"这个核心数据。）

2. **`new Date()` 无参构造不在接管范围内。** `Date.now` 能接管，构造器接管不了。
   静态审计会把它标成错误级发现 —— 提示你改写，而不是默默放过。

3. **熵账本对代码结构变化敏感。** 如果回放时的代码路径与录制时差异很大（比如中间多了一个
   `await`），步骤外的熵读取顺序可能错位，工具会报 `RG020`。这属于**设计上的保守取舍**：
   宁可多报一次让人确认，也不要悄悄给出一个不可信的结论。

4. **只覆盖单进程的 Agent。** 跨进程 / 分布式编排的轨迹需要额外的分布式时钟与 ID 方案。
   并发判定同理：`AsyncLocalStorage` 只能看到本进程内的异步调用链。

5. **不做语义判断。** 它回答"这次回放忠不忠实"、"行为变没变"，
   不回答"这次输出好不好"。后者是 eval 工具的活（见 [promptregress](../promptregress)）。

6. **轨迹文件不是逐字节可复现的。** 两个原因，v0.2.0 加了第二个：
   - 条目里记的是 agent 真实读到的熵值（时钟、随机数），同一份代码跑两次必然不同；
   - v0.2.0 起，步骤的**时间区间** `[t0, t1]` 也进了哈希链。
     这是**故意的**：否则有人可以改时间戳，把真实依赖伪装成并发，
     让「顺序被破坏」降级成一条无害提示。改时间即断链，这条防伪造就成立。
     代价是轨迹文件字节每次都不同 —— 但**语义内容**（步骤序列、输入输出指纹）依然完全可复现，
     而保真性判定本来就只看这些。

7. **并发判定是保守的。** 「时间区间重叠 ⇒ 没有因果关系」是**代理推断**，不是证明。
   如果两个步骤在业务上真有依赖，但实现上恰好并行启动（靠共享状态协调），
   replayguard 会把它们当成并发、只记 info 而不阻断。
   **宁可漏报一次，也不误报一次** —— 一个天天误报的告警等于没有告警。

8. **只认显式声明的依赖之外的那层推断。** `step()` 支持 `options.dependsOn`
   显式声明前驱（数字 seq 或步骤名），但默认靠时间推断。
   跨进程的依赖、时间被系统时钟调整打断的极端情况，推断可能出错。

---

## 相关项目

- [promptregress](../promptregress) —— 提示词回归测试门禁：统计显著才判退化，不依赖 LLM 当裁判
- [ctxguard](../ctxguard) —— 上下文防火墙：Agent 上下文的敏感信息与越权边界检查
- [callguard](../callguard) —— MCP 工具策略网关：声明型策略 + 运行时强制
- [ctxretain](../ctxretain) —— 上下文留存契约：跨轮对话里哪些事实必须保住

## 许可证

MIT
