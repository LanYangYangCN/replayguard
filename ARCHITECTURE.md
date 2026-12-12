# replayguard 架构说明

> 面向想读代码 / 二次开发的人。设计取舍与"为什么不用更简单的做法"都写在这里。

---

## 0. 一句话架构

```
        录制期                                   回放期
   ┌──────────────┐                       ┌──────────────────┐
   │   Agent 代码  │                       │    Agent 代码     │
   └──────┬───────┘                       └────────┬─────────┘
          │ session.step(kind,name,inputs,fn)       │ session.step(...)
          ▼                                         ▼
   ┌──────────────┐   捕获输入/输出         ┌──────────────────┐
   │   Recorder   │───指纹 + 事件────────▶│     Replayer     │
   └──────┬───────┘                       └────────┬─────────┘
          │                                        │
          ▼                                        ▼
   ┌──────────────┐                        ┌──────────────────┐
   │  熵接管层     │  Date.now / random      │   熵账本发牌器    │
   └──────┬───────┘                        └────────┬─────────┘
          │                                        │
          ▼                                        ▼
   ┌─────────────────────────────────────────────────────┐
   │  轨迹（JSONL）：header + 事件 + 熵条目，全部串成哈希链  │
   └─────────────────────────────────────────────────────┘
                          │
                          ▼
                  ┌───────────────┐
                  │ verdict 判定   │──▶ FAITHFUL / DIVERGED / …
                  └───────────────┘
```

---

## 1. 模块划分与依赖方向

依赖是**单向无环**的，箭头方向即 import 方向：

```
canonical.mjs ──┬──▶ trajectory.mjs ──┬──▶ recorder.mjs
                │                      ├──▶ replayer.mjs
                └──▶ entropy.mjs  ────┘        │
                                   │            │
                                   └──▶ audit.mjs (独立叶子)
                                   └──▶ diff.mjs  (依赖 trajectory)
                                                │
                          verdict.mjs ◀─────────┘
                          report.mjs  ◀─────────┘
                          index.mjs   ◀── 全部（对外门面）
                          cli.mjs     ◀── index + 各叶子
```

### 叶子模块（不 import 任何其他内部模块）

| 模块 | 职责 | 为什么是叶子 |
|---|---|---|
| `canonical.mjs` | 规范化序列化 + 内容哈希 | 所有指纹的根；一旦它有循环依赖，整个证据体系就不可信 |
| `errors.mjs` | 异常类型 | 避免 recorder ↔ replayer 互相 import |
| `verdict.mjs` | 结论判定 | 纯函数，便于单独测试与复用 |
| `audit.mjs` | 静态/动态确定性审计 | 只需要源码文本与轨迹，不牵扯运行时 |

### 状态模块

| 模块 | 职责 |
|---|---|
| `trajectory.mjs` | 事件模型 + 哈希链 + JSONL 序列化 |
| `entropy.mjs` | 五个熵源的接管与还原 |
| `recorder.mjs` | 录制期状态机 |
| `replayer.mjs` | 回放期状态机 |
| `diff.mjs` | LCS 对齐差分 |
| `report.mjs` | 文本 / JSON / JUnit 渲染 |
| `cli.mjs` | 命令行 |
| `index.mjs` | 对外 API + 活动会话注册表 |

---

## 2. 数据模型

### 2.1 轨迹文件（JSONL）

第一行是 header，其余每行一个条目。**条目有两类**，这点很关键：

```jsonl
{"type":"header","version":1,"name":"run-1","startedAt":"...","meta":{},"hash":"…"}
{"t":"e","seq":0,"kind":"llm","name":"plan","ok":true,"inputs":{…},"output":{…},"error":null,"meta":{},"inputHash":"…","outputHash":"…","prevHash":"…","hash":"…"}
{"t":"x","idx":0,"source":"Date.now","value":1796944809226,"step":null,"prevHash":"…","hash":"…"}
```

| 条目类型 | 含义 |
|---|---|
| `t:"e"` | 一次边界穿越（LLM 调用 / 工具调用 / IO） |
| `t:"x"` | 一次熵访问（时间 / 随机数 / UUID） |

**为什么熵条目要进同一条链？**
如果熵记录在链外，它可以被单独篡改而不被察觉 —— 而熵恰恰是"同一次运行为什么重放不出来"的第一嫌疑人。
放进链里，熵和事件互相担保。

### 2.2 事件字段

| 字段 | 说明 |
|---|---|
| `seq` | 步骤序号（**在步骤开始时分配**，不是结束时） |
| `kind` | `llm` / `tool` / `io` / `other` |
| `name` | 步骤名 |
| `ok` | 录制时这一步是否成功 |
| `inputs` | 规范化后的输入 |
| `output` / `error` | 规范化后的输出 / 错误 |
| `inputHash` / `outputHash` | 内容指纹，报告与判定直接读 |

### 2.3 事件顺序 = 完成顺序

步骤事件在步骤**完成时**落盘，因此嵌套步骤里内层先于外层：

```
seq=0 outer ──┐
              ├─ 步骤 1 先完成
seq=1 inner ──┘
```

回放期用同样的规则落盘，两边的顺序天然一致。

---

## 3. 规范化与指纹

`canonical.mjs` 是整个证据体系的根。目标是：**同一逻辑值，无论以何种形态出现，都得到同一个指纹。**

| 输入 | 规范化结果 |
|---|---|
| `{"b":2,"a":1}` | `{"a":1,"b":2}`（键排序） |
| `{a:1, b:undefined}` | `{a:1}`（丢弃 undefined 属性，同 JSON 语义） |
| `[1,,3]` | `[1,null,3]`（稀疏数组变密） |
| `NaN` / `Infinity` | `{"__rg":"number","value":"NaN"}` |
| `123n` | `{"__rg":"bigint","value":"123"}` |
| `new Date(x)` | `{"__rg":"Date","value":"<ISO>"}` |
| `new Error('x')` | `{"__rg":"Error","name":…,"message":…,"stack":"首行"}` |
| `Uint8Array` | `{"__rg":"Bytes","base64":"…"}` |
| `Map` / `Set` | 带 `__rg` 标签的 entries / values |
| 循环引用 | `{"__rg":"circular"}`（降级，不抛错） |

**为什么循环引用降级而不抛错？** 真实 agent 里 Proxy / ORM 实体的循环引用很常见，
直接崩掉会让人放弃使用这个工具。降级会损失一点判别力，但换来可用性。

**为什么 Error 的 stack 只留首行？** stack 里带绝对路径，跨机器不稳定，会让本来相同的
回放产生不同指纹。

### 哈希链

```
hash_i = sha256( canonical(item_i 去掉 hash 字段) + '|' + prevHash )
header.hash = sha256( canonical(header) )     // 创世哈希
```

任一处的改动都会让**后续所有条目**的哈希失配。`verifyChain` 逐条校验并报告断点位置。

---

## 4. 熵接管

### 4.1 接管的五个源

| 源 | 接管方式 |
|---|---|
| `Date.now` | 直接替换静态方法 |
| `Math.random` | 直接替换静态方法 |
| `performance.now` | 替换实例方法 |
| `process.hrtime` / `.bigint` | 替换函数并保留 `.bigint` / `.now` 属性 |
| `crypto.randomUUID` | `globalThis.crypto` 是**只有 getter** 的访问器属性，不能赋值；用 `Object.defineProperty` 覆盖成 Proxy（描述符是 configurable 的） |

**没接管的**：`new Date()`（无参构造）。它直接读系统时钟，`Date.now` 的补丁拦不住。
静态审计把它标成错误级发现（`RG030`）。

### 4.2 运行时内部调用的识别

Node 运行时自身（定时器、http 解析器、GC 计时）也会调用 `process.hrtime.bigint()`。
如果不区分，这些会被记进熵账本，回放时账本对不上 → 一堆假警报。

判定方式（`isRuntimeInternalCaller`）：取调用栈，**跳过属于本模块的帧**，
看第一个非本模块帧 —— 属于 `node:` 内建模块就判定为"运行时内部"，原样放行、不记账。
栈深度限制成 4 帧以控制开销。

### 4.3 归属：步骤内 vs 步骤外

录制时每次熵访问都会带上当前所在的步骤（`step` 字段）：

- **步骤内**（在 thunk 执行期间）→ `step: <seq>`，算这个步骤的账
- **步骤外** → `step: null`，进全局账本

回放时：

- 步骤内的熵**整块跳过**（因为 thunk 根本不执行），游标直接跨过 → 全局账本不错位
- 步骤外的熵按顺序从全局账本发牌
- 账本发完还要用 → `RG020 ENTROPY_LEDGER_EXHAUSTED`
- 该发的位置在录制时属于某个步骤 → `RG020 ENTROPY_MISATTRIBUTED`（代码结构变了）
- 同一位置的熵源不同 → `RG020 ENTROPY_SOURCE_MISMATCH`

---

## 5. 回放状态机

```
        ┌──────────────┐
        │  等待步骤     │◀──────────────────┐
        └──────┬───────┘                   │
               │ session.step(kind,name,inputs)
               ▼                           │
   ┌───────────────────────┐               │
   │ recorded[cursor] 存在？│──否──▶ RG011 STEP_MISSING ──▶ 返回 undefined（永不执行 thunk）
   └──────┬────────────────┘               │
          │是                                │
          ▼                                 │
   ┌───────────────────────┐               │
   │ kind/name 匹配？       │──否──▶ 向后查找同名步骤
   └──────┬────────────────┘               │
          │是                        找到──▶ RG013 STEP_ORDER_CHANGED
          ▼                            找不到▶ RG011 STEP_MISSING
   ┌───────────────────────┐
   │ inputHash 相同？       │──否──▶ RG010 INPUT_DRIFT
   └──────┬────────────────┘
          │是
          ▼
   ┌───────────────────────┐
   │ recorded.ok == false？ │──是──▶ 抛出 ReplayRecordedError（重放录制时的异常）
   └──────┬────────────────┘
          │否
          ▼
   返回 recorded.output，cursor 前移
```

### 5.1 三条铁律

1. **回放永不执行 thunk。**
   这是整个工具的基石：回放不产生任何真实副作用（不扣钱、不写库、不发邮件）。
   有测试专门断言这一点（`test/replayer.test.mjs`「回放时 thunk 绝不会被执行」）。

2. **缺失的步骤返回 `undefined`，绝不降级成 live 调用。**
   静默降级是这类工具最常见也最危险的坑：轨迹从此混杂真实数据，结论全部作废，
   而开发者毫不知情。

3. **录制时的异常会被如实重抛。**
   很多同类工具做不到这点（Chronicle 的评测里明确提到"回放尚无法重新抛出记录中的异常"）。
   这里用 `ReplayRecordedError` 重抛，并把原始错误挂在 `err.recordedError` 上。

### 5.2 两种策略

| 策略 | 行为 | 适用 |
|---|---|---|
| `collect`（默认） | 跑完整条轨迹，收集全部发现；漂移时仍返回录制输出以便比对整条轨迹 | CI 门禁 |
| `throw` | 第一个问题立刻抛异常 | 交互式调试 |

### 5.3 provenance：每一步的来源记录

```js
{
  index, seq, kind, name,
  status,              // replayed | diverged | reordered | missing | unreachable
  inputHash, recordedInputHash, recordedOutputHash,
  recordedInputs, actualInputs     // 报告里直接展示差异
}
```

---

## 6. 结论判定：两层模型

```
证据层（决定"能不能当证据用"）        行为层（决定"行为变没变"）
  TAMPERED       ← RG001               DIVERGED  ← RG010
  CONTAMINATED   ← RG011 / RG013       FAITHFUL  ← 什么都没有
  NON_DETERMINISTIC ← RG020
```

证据层优先级：`TAMPERED` > `CONTAMINATED` > `NON_DETERMINISTIC`。
只要证据层有结论，就**不再**给行为层结论 —— 因为在无效证据上谈"行为变了"是误导。

`trustworthy` 字段直接暴露这个判断：只有 `FAITHFUL` / `DIVERGED` 时为 `true`。

---

## 7. 差分：LCS 对齐

为什么不能按下标比：一次工具调用被跳过之后，后面所有步骤都错位了。
逐下标比对会把"一处改动"报成"全线飘红"。

实现（`diff.mjs`）：

1. 对齐键 = `kind + ' ' + name`（同名同类型视为同一步骤；用 `inputHash` 做键会把"变更"变成"删除+新增"）
2. 标准 LCS DP：`dp[i][j]` = `a[i..]` 与 `b[j..]` 的 LCS 长度，用 `Int32Array` 存
3. 回溯得到对齐对
4. `n × m > 4,000,000` 时降级为**贪心锚点对齐**，保证不炸内存

对齐后每一对判定为 `equal` / `changed` / `added` / `removed`，
`changed` 进一步区分"输入变了"还是"输出变了"。

---

## 8. 确定性审计

### 8.1 静态扫描

流程：**先抹掉注释和字符串，再做正则扫描**。

`stripLiterals` 是一个手写的小词法器，把注释、字符串、模板字面量替换成**等长空格**
（保留换行与列位置，所以行号信息不会错）。

> 模板字符串的处理是个小坑：`${...}` 里的**表达式要保留**（`${Date.now()}` 是真实的随机性来源），
> 但表达式内部如果还有字符串/注释，也要递归处理。所以实现成 `scan(from, to)` 的递归结构。

正则扫描的规则表：

| 规则 | 正则要点 |
|---|---|
| `UNCONTROLLED_CLOCK` | `new Date()` 无参 |
| `UNCONTROLLED_NETWORK` | `fetch(` |
| `UNCONTROLLED_IO` | `fs.` / `fsp.` / `readFile` / `readFileSync` / `readdir` / `existsSync` / `statSync` |
| `UNCONTROLLED_PROCESS` | `child_process` / `execSync` / `execFileSync` / `spawnSync` |
| `CONTROLLED_ENTROPY` | `Date.now` / `Math.random` / `randomUUID` / `performance.now` / `process.hrtime` |

**已知局限**：别名绕过检测不到（`const n = Date.now; n()`），
`new Date()` 有参构造是确定的、不会被误报。

### 8.2 动态审计

看轨迹里有多少熵访问发生在**步骤之外**（`RG033 GLOBAL_ENTROPY`）。
这类熵在回放时靠全局账本对齐，代码结构一变就整体错位 —— 值得提前知道。

---

## 9. CLI 与钩子

### 9.1 `--import` 预加载钩子

Node ≥ 20.6 支持 `--import <module>`：该模块在主程序**之前**求值。

```
replayguard replay --agent ./app.mjs --traj t.jsonl
  └─ spawn: node --import src/hooks/replay-hook.mjs ./app.mjs
       ├─ 钩子：载入轨迹 → 建 Replayer → 注册成活动会话 → 接管熵源
       ├─ 主程序：session() 拿到会话 → agent 正常跑
       └─ 退出：把发现/provenance/结论写进临时文件 → CLI 读出来渲染
```

活动会话通过 `Symbol.for('replayguard.session')` 挂在 `globalThis` 上
（用 `Symbol.for` 而不是 `Symbol`，保证跨模块实例可见）。

**为什么用子进程而不是同进程？**
同进程的话，被测程序污染的全局状态（被改掉的 `Date.now`、被 monkey-patch 的模块、
未捕获的异常）会直接带进 CLI 自己。而且退出码、信号处理都更难做对。

### 9.2 退出码

| 码 | 含义 |
|---|---|
| 0 | 通过（`FAITHFUL` / 哈希链完整 / 无错误级发现） |
| 1 | 有发现（需要人看） |
| 2 | 用法错误 / 内部错误 |

`--json` 时 stdout 必须只有 JSON —— 被测程序自己的输出自动改道到 stderr。
这是踩过坑之后加的：CI 脚本 `JSON.parse(stdout)` 会被 `[agent] 完成：…` 直接打挂。

---

## 10. 测试策略

145 个测试用例，9 个文件，全部离线（`node:test`，零依赖）。

| 文件 | 覆盖重点 |
|---|---|
| `canonical.test.mjs` | 规范化边界：稀疏数组、循环引用、特殊数值、键序无关性 |
| `trajectory.test.mjs` | 哈希链：改动/删除/重排/改创世哈希都能被检出 |
| `entropy.test.mjs` | 五个熵源的接管与还原、运行时内部调用的放行 |
| `recorder.test.mjs` | 事件落盘顺序、异常捕获、熵的步骤归属 |
| `replayer.test.mjs` | 五类发现的触发、**thunk 绝不被执行**、两种策略 |
| `verdict.test.mjs` | 两层结论的优先级矩阵 |
| `diff.test.mjs` | LCS 对齐、插入不导致全线飘红、超大规模降级 |
| `audit.test.mjs` | 词法器（注释/字符串/模板）、各类规则、严重度排序 |
| `e2e.test.mjs` | CLI 全流程：record → replay → verify → diff → audit，退出码语义 |

### 值得单独立一个测试的三条

1. **「回放时 thunk 绝不会被执行」** —— 这是全部安全属性的根，必须有回归保护。
2. **「篡改轨迹会被检出」** —— 哈希链的价值就在这一条。
3. **「缺失步骤返回 undefined 而不是真实调用」** —— 静默降级是最危险的坑。

---

## 11. 已知边界

| 边界 | 说明 |
|---|---|
| 侵入式接入 | 需要把边界穿越包一层 `session.step()`；换来的是明确的输入语义与输入指纹 |
| `new Date()` 无参 | 接管不到，靠静态审计报错 |
| 熵账本对结构变化敏感 | 代码路径差异大时可能误报 `RG020` —— 保守取舍，宁可多报 |
| 单进程 | 跨进程编排需要额外的分布式时钟与 ID 方案 |
| 不做语义判断 | 只回答"忠不忠实 / 变没变"，不回答"好不好" |

---

## 12. 许可证

MIT
