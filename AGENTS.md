# AGENTS.md — dsh-reader

研究库阅读器：浏览某个库根的 library/ 子目录，用 pdf.js 渲染 PDF，页内划词就地
高亮/划线/批注（写回 PDF），AI 侧边栏翻译/解读/归纳。可独立运行，也可作为 dsh 插件。
包级规则：只写本包特有约定，不重复根 AGENTS.md 的全局规则。

## 架构：一个内核，四个宿主（2026-10-11 独立化；改宿主相关代码前必读）

`src/core` + `src/host` 是纯 Node 内核（零 dsh 依赖），其余按宿主分层：

| 产物 | 入口 | 说明 |
|---|---|---|
| `lib/index.js` + `lib/client.js` | dsh 插件 | `src/adapter-dsh/`：**反代到独立服务**，不可达时进程内兜底 |
| `lib/server.js` | 独立服务 | `src/server/`：自带 config 与固定模型列表，托管 `web/` |
| `lib/mcp.js` | MCP 服务端 | `src/mcp/`：独立服务的 HTTP 客户端，12 个语义工具 |
| `web/` | 独立 UI | `src/app/`：复用全部 client 组件，只替换 root 来源（构建产物不入库） |

**解耦缝（改动时不要绕过）**：

- **模型**：`host/llm-channel.ts` 的 `LlmChannel`。dsh 实现见
  `adapter-dsh/llm-channel.ts`（包 `ctx.llm`，并把中性 `{role,text}` 消息经 SDK
  工厂还原成带 `source`/`id` 的 dsh Message）；独立实现见 `host/openai-channel.ts`
  （固定列表 + `{baseURL}/chat/completions`）。`host/llm.ts` 只说中性消息，
  **任何 dsh 类型都不得进入 host 层**。
- **路由**：`host/routes.ts` 导出 `createReaderHandler()`（Node 原生 `(req,res)`），
  路径前缀一律 `/dsh-reader`。dsh 侧注册见 `adapter-dsh/routes.ts`：默认**反代**到
  独立服务（`adapter-dsh/upstream.ts`），只有上游拒绝连接时才用进程内 handler 兜底
  ——这样 reader 状态永远只有一个写者，后台任务也不再随 dsh 重启丢失。反代**必须原样
  透传 Host 头**：reader 的 loopback 门禁要求 Origin 与 Host 同源，改写成上游的 host
  会让每个请求都被判成跨站而 403（回归断言 `tests/upstream.spec.ts`）。`DSH_READER_URL`
  改上游地址，设 `off` 则完全退回进程内模式。
- **安全边界**：`host/gate.ts` 的 `createRootGate(RootsProvider)`。取不到 root 时
  **必须拒绝**（fail closed），绝不退化成放行。
- **装配**：`host/services.ts` 的 `createReaderServices()` 是两个宿主唯一的装配点；
  新增服务只加在这里，别在 `src/index.ts` 与 `src/server/index.ts` 里各写一份。
- **存储**：`host/storage-dir.ts` 的 `defaultReaderStorageDir()`（`DSH_READER_STORAGE_DIR`
  可覆盖）。默认仍是 `~/.dsh/storages/dsh-reader`，让 dsh 与独立服务共用同一份状态
  ——不要为「独立」另起一个目录，那会造成分叉。

配置字段、systemd、HTTP API、MCP 接入与安全边界见 `docs/DEPLOY.md`。

## 本包要点

- host 半区：root-gated 的 library 文件服务 + `/dsh-reader/*` 路由
  （list / file / pdf-worker / annotations / annotate / unannotate / summarize），
  复用 aionui 的 loopback 门禁与 root gate 安全模型；标注用 pdf-lib
  就地写回 PDF（原子写，不做备份）；AI 调用走注入的 `LlmChannel`（见上）。
- client 半区：侧边栏「阅读」入口 + 「工具」面板卡片（两者都注册进官方槽：
  `sidebar.footer.action` / `pluginHub.item`）+ 中置浮层阅读视图
  （LibraryTree + PdfStage），状态用极简 createState + useSyncExternalStore。
  独立 UI（`src/app/main.tsx`）复用同一批组件，只自己提供 root。
- 安全语义：标注写回原 PDF（单文件、可撤销删除）；仅归纳生成为
  xxx.pdf.summary.md sidecar；限页内划词，不越出 library/。
- **小状态文件的写入三件套（2026-10-26 审查后统一；改任何 `*-<hash>.json` 前必读）**：
  progress / readtime / glossary / chats 等每 workspace 一个的小 JSON 此前直接
  `fs.writeFile`，既可能留下半截文件，又会在并发翻页/写线程时互相丢更新。
  现在一律走 `src/host/atomic.ts`：`writeJsonFile`（同目录临时文件 + rename，
  原子替换）/ `readJsonFile`（缺文件或损坏返回 null）/ `serializeWrite`（每文件
  一条 promise 链，读-改-写周期串行，两个并发更新不再互相覆盖）。
  `progress.ts` / `readtime.ts` 各自带 `observer()`，接入 `FileOpsService`
  的多观察者列表（见 `src/host/services.ts`）：文件被移动时记录迁移到新路径
  （改名不丢阅读历史），被删除时记录随之清除（stats 不再数幽灵）。
  `FileOpsService` 构造函数第二参现在接受单个 observer 或数组；每个 observer
  抛错只记日志、绝不影响文件操作本身。回归断言：`tests/atomic.spec.ts`、
  `tests/progress.spec.ts` 的迁移/清除两例、`tests/readtime.spec.ts` 同两例。
- **统计面板「近 7/30 天读过」按真实阅读时长算（2026-10-26）**：`computeStats`
  的第 4 个参数收 readtime records，`recentByReadtime` 按 day bucket 判定；
  此前按 `progress.updatedAt` 算，改个收藏也算「读过」。两窗口是嵌套语义
  （30 天含 7 天的），面板文案不变。回归断言 `tests/stats.spec.ts`。
- **AI 面板双形态：抽屉（默认）+ 弹窗（2026-10-26 用户提「AI 窗口不舒服」后加）**：
  AI 侧边栏默认 dock 在阅读器右侧（`aiDock`，无遮罩、PDF 正文保持可见），
  可随时收起成细条（`data-ai-drawer='collapsed'`，仅剩头部标签），Esc 第一次
  收起、第二次关闭；头部按钮可切回经典居中弹窗（`aiOverlay`），偏好存
  `localStorage['dsh.reader.aiPanelMode']`。纯逻辑（模式循环/抽屉宽度/收起偏好
  解析）在 `src/client/ai-sidebar-mode.ts`（`nextPanelMode` / `drawerWidthFor` /
  `railWidthFor` / `readDrawerOpen`），抽屉宽度按视口 clamp（≤900px 取 90%、桌面
  ≤560px），窄窗默认收起。`ReaderView` 在 drawer 模式下把 `AiSidebar` 放进
  `.body` 布局流（不是 overlay），打开时自动展开已收起的抽屉；drawer 模式的
  Escape 由 `AiSidebar` 自己处理（ReaderView 的全局 Escape 对它直接 return）。
  回归断言 `tests/ai-sidebar-mode.spec.ts`。
- **机器相关路径一律运行时推导，禁止硬编码**：本插件曾整体迁移到另一台机器，
  WSL 时代留下的 `/mnt/c/Users/<old-user>/Downloads` 之类路径在新机上是死路径。
  下载/暂存目录见 `src/host/institutional.ts` 的 `stagingDir()` / `userDownloadsDirs()`
  （环境变量 → Windows shell-folder 注册表 → `$HOME`）；按声明平台取路径时用
  `path.win32` / `path.posix`，别用本进程的 `path.join`。CDP 端点默认写成
  `127.0.0.1` 而非 `localhost` —— Windows 上 Node 可能先解析到 `::1`，
  而浏览器只绑 IPv4，表现为神秘的 ECONNREFUSED。
- **host 侧出网必须能诊断**：Node 的 `fetch` 不走 Windows 系统代理，迁移后
  「所有外网请求 `fetch failed`、localhost:4000 却正常」就是本进程没拿到
  `NODE_USE_ENV_PROXY=1` + `HTTPS_PROXY`（本机已设 User 作用域，详见 network-heal
  skill）。所有外网 fetch 的 catch 一律走 `src/host/net.ts` 的
  `describeFetchError()`，不要直接回 `error.message`。
- **DSH 会话快照的版本差异（2026-09-30 定位；改 workspace 来源前必读）**：阅读器的
  workspace 来自「当前会话的 cwd」。`dsh-client-runtime@0.1.0-rc.x` 的列表快照带
  `current` 字段，而本机运行的 `dsh@0.1.7-rc.2` **移除了它**（源码注释：
  “view selection remains outside the Controller”）——直接读 `snapshot.current` 会恒为
  `undefined`，于是 `root` 恒为空字符串：左树永远停在「加载中」，所有带 cwd 的
  `/dsh-reader/*` 调用静默失效（找文章的主按钮 disabled、「重新生成」点了毫无反应，
  用户报的正是这个现象）。现在统一走 `src/client/session-root.ts` 的 `resolveRootCwd()`：
  **优先 `current`**（旧 DSH），否则取**最近更新且带 cwd 的会话**（浏览器里那就是用户
  正在用的会话）；解析不出来时左树明说「当前会话没有工作目录」，不再假装在加载。
  `SessionSummary` 两边都有 `cwd` / `updatedAt`，所以回退不依赖任何新 API。
  `dsh-aionui-panel` 的 `bindRoot` 走同一个 `resolveRootCwd`。独立 UI 不经过它：
  `src/app/main.tsx` 自己决定 root（URL `?root=` → localStorage → 服务端 roots 列表），
  因为独立页面里根本没有「当前会话」这回事。
- **候选会话必须落在已注册 workspace 内（2026-10-02 用户报障；改 root 来源前必读）**：
  「最近更新」不够——`updatedAt = max(createdAt, lastPromptAt)`，而一个会话完全可能
  活在**任何 workspace 之外**（`$HOME`、`/tmp` 里的一次性/测试会话）。它只要时间戳最新
  就会被选中，于是整个阅读器指向一个 host gate（`src/host/gate.ts`）**每一个请求都拒绝**
  的 cwd，界面只报 `path is not inside a registered workspace`（本次实测：18:33 在
  `$HOME` 建的测试会话压过了 20:07 重启后尚未发消息的当前会话，用户 20 秒后点「重新生成」
  的三次请求全带错 cwd）。所以 `resolveRootCwd(snapshot, workspacePaths)` 的第二个参数是
  **注册 workspace 路径表**（`ctx.workspaces.list` → `workspacePathsOf()`），不在其中的
  会话一律不作候选；列表为空/服务缺失时退化成不过滤（绝不能退化成一个空 root）。
  `inject` 因此多了 `workspaces`，并且**两个列表都要订阅**（sessions 变化 + workspace
  增删）后重算 root。回归断言在 `shared/tests/session-root.spec.ts`。
- library 可能来自 Linux/WSL，文件名/标题里可能有 Windows 非法字符（`:` `?` 等）
  或结尾点号；凡是**派生**出来的新名字（如 tmp/ → 正式/<文件夹>/ 的 promote）
  都要过 `safeFolderName()`。

## 提交前检查

```sh
pnpm typecheck       # tsc -b：host / client / adapter-dsh / server / mcp 五个 program
pnpm test            # vitest（1074 例）
pnpm build           # tsc -b + 四个 bundle
pnpm build:web       # vite → web/（独立 UI，构建产物不入库）
pnpm verify:bundles  # 无浏览器冒烟：模拟 __ModuleLoader__ 物化 client factory
```

### 构建（本仓库已不是 monorepo，2026-10-11）

`tsdown.config.ts`（引用 `../../shared/tsdown.client.ts`）已随独立化删除；
`tsdown.build.config.ts` 是唯一构建配置，四个目标：

| 目标 | 产物 | 外部依赖（neverBundle） |
|---|---|---|
| host | `lib/index.js` | `pdf-lib`、`@deepseek-ai/dsh-llm` |
| client | `lib/client.js` | 只借壳 react 家族，其余全部内联 |
| server | `lib/server.js` | `pdf-lib`、`pdfjs-dist`（worker 资源要真实路径） |
| mcp | `lib/mcp.js` | `@modelcontextprotocol/sdk`、`zod` |

由 `scripts/build-plugin.mjs` 驱动（tsdown → `lib-gen/` → 拷进 `lib/`）。
CSS Module 与 KaTeX 样式在 host/client 目标里被转成字符串模块；独立 UI 走 vite，
由 `vite.config.ts` 里同契约的插件处理。

**改动画包或 host 代码后必须重建，并重启 dsh web**：生产模式下 client 包与 host
代码都在进程启动时读入内存，仅刷新页面不会更新。独立服务同理（重启服务即可）。

## 提问“吐不出答案”的防线（ask 重试 + 等待/空回答反馈）

`ctx.llm.stream` **自身没有重试**——`dsh-llm-retry` 只挂在 agent loop 上，所以壳里的
对话有 `retryPolicy`（科大网关配了 16 次），阅读器的 `/ask` 一次都没有。于是网关偶发
的 `503 Authentication timed out. Please retry shortly.`、idle-timeout 断连、空响应
在阅读器里就是「停在生成中…、一直吐不出答案」。三层防线，改动须同步
`tests/llm.spec.ts`：

- **host 重试**（`LlmService.streamAsk` / `streamKbAsk` / `completeText`）：仅在
  **尚未吐过任何正文** 时重试，最多 `ASK_MAX_ATTEMPTS`(3) 次、退避 800ms/2000ms，
  总时窗 `ASK_RETRY_TOTAL_BUDGET_MS`(4min，防止把 5min 的 idle-timeout 再放大三倍)；
  空响应（流正常结束但零文本）同样算失败并重试。判定用纯函数
  `isTransientAskFailure`（4xx 非 408/429 不重试，403「模型不可用」直接报错）。
  **连接层失败必须算瞬态**：网关是经 autossh 端口转发（`localhost:4000`）到达的，
  隧道抖动时 openai SDK 只回一句 `Connection error.`——既不是 HTTP 状态也不是
  经典 socket code，曾因不被词表识别而在**第一次**就抛出，用户看到的就是
  「找文章」的「自动翻译检索词失败（Connection error.）」而重试循环空转。
  `Connection error.` / `other side closed` / `UND_ERR_*` / `ECONNABORTED` /
  `EPIPE` / `EAI_AGAIN` 等已纳入词表；改动须同步 `tests/llm.spec.ts`
  （`treats connection-layer failures as retryable` 与 `completeText survives a
  tunnel blip`）。
  已吐字后绝不重试——否则会把前半段答案再吐一遍。
- **进度回传**：重试/重问通过 `onNote` 回调 → `/ask` 的 `event: note`
  （`{kind:'retry'|'empty', attempt, total, reason}`）→ 客户端本地化文案。文案在
  locales，host 只发结构化数据。
- **客户端**（`AiSidebar`）：回答气泡为空且正在流式时显示「已等待 N 秒」（1s ticker），
  有 note 时叠加「正在重试」；流正常结束但**一个字符都没收到**时给出 `ai.emptyAnswer`
  的可操作报错，而不是留一个空气泡。单发模式（翻译/模板/归纳）同样处理。

### 思考内容必须当进度显示（2026-10-26 用户报「提问一直是空的」）

`ustc/deepseek-v4-flash-ascend` 等**推理模型**把思维链走 `reasoning-delta`
（OpenAI 兼容层拼写是 `delta.reasoning_content`，部分路由用 `reasoning`）单独
流式发出，**在思考结束之前一个 `text-delta` 都没有**。实测（2026-10-26，科大
网关，7 万字符全文 + `reasoning_effort: medium`）：**2.0s 发出第一个 chunk（是
思考）、79.2s 才出第一个正文字、151s 结束**。旧实现只认 `text-delta`，于是这
79 秒里界面只有一句「已等待 N 秒」——用户连点四次「停止」，对应 ask-jobs.json
里 4 条 `status: stopped` + `text: ''` 的记录（第 5 次没被打断，产出 4884 字）。

修复后的链路（**四层都要过，缺一层就退化成空白**）：

1. `host/llm-channel.ts` 的 `ChannelStreamChunk` 加 `reasoning-delta`；
   `host/openai-channel.ts`（独立服务）解析 `reasoning_content`/`reasoning`；
   dsh 适配器不用改——它 `chunk as ChannelStreamChunk` 原样透传。
2. `host/llm.ts` 的 `streamAsk` 用**第 4 个参数** `onReasoning` 旁路送出思考，
   **绝不混进 yield 的正文**（否则会被当成答案复制、并回放进历史对话）。
   `emitted` 仍只由正文字置位：只想了没答完 = 空响应，照样重试。
3. `core/ask-jobs.ts` 的 `AskJob.reasoning` + `appendAskReasoning`
   （`ASK_REASONING_CAP` 12000 字，**保留尾巴**，因为落盘要便宜）+ 事件
   `{kind:'reasoning'}`；`text` 快照帧带上已累积的 `reasoning`，所以**中途
   重连的面板一帧就同步完**。`parseAskJob` 给老存档补 `''`（否则界面显示
   `undefined`）。
4. 客户端 `AskSlotState.reasoning` → `AiSidebar` 在正文字为空且流式时显示
   「模型正在思考（已输出 N 字思考，M 秒）」，并用 `<details>` 折叠展示思考原文。

**修完实测：进度反馈 2~7 秒出现，空白窗口从 69 秒缩到 6.6 秒。**

同一轮还修了两个独立缺陷：`emptyResult` 原来只认 `status === 'done'`，
**`stopped` + 零文本等于什么都不显示**（只有一个小「已停止」标签）——恰好就是
「思考 79 秒时按停止」看到的样子，现在也走 `ai.emptyAnswer` 给可操作提示。
回归断言：`tests/llm.spec.ts` 的 `reasoning-delta is progress, never the
answer`、`tests/ask-jobs.spec.ts` 的 `ask reasoning accumulation`、
`tests/ask-job-service.spec.ts` 的 `reasoning frames`、
`tests/ask-runner.spec.ts` 的 `AskRunner.reasoning`。

## 公式渲染与 ASCII 转写

Markdown 公式走 markdown-it + `markdown-it-texmath` + KaTeX（`dollars`
分隔符），渲染面覆盖 AI 问答（AiSidebar）、`.md` 阅读（MarkdownStage）。
`renderMarkdown` 之前会先跑 `upgradeAsciiMath`（`src/client/ascii-math.ts`）：
把模型偶尔输出的 ASCII 手写公式（`x̂m k,j`、`σm k,j`、`dˆx/dσ = ε − x`、
`a^2`、`x_1`）转成 `$...$` KaTeX。该转写是保守的：只处理不含 CJK 且命中强
数学信号（希腊字母 / 音标前缀 `ˆ~¯` / 上下标 / 数学符号 / `xm k,j` 逗号索引式）
的连续片段，代码块、链接、已有 `$...$` 数学、纯文本散文一律不动。改转写规则
必须同步维护 `tests/ascii-math.spec.ts`。

### 两套公式定界符都要认（2026-10-26 用户报「md 渲染非常糟糕」）

截图症状：回答里整段公式以源码形式显示（满屏 `\begin{bmatrix}`、`\phi_{1-s}`），
其中一段还因公式内单独一行的 `=` 被 markdown-it 当成 **setext 标题**而包进 `<h1>`。

三层根因，缺一层修都不彻底：

1. **`delimiters: 'dollars'` 只认 `$...$`**。模型（尤其推理模型）大量使用 LaTeX
   原生写法 `\(...\)` 行内、`\[...\]` 显示，dollars 一族**完全匹配不到**，于是原样
   输出源码。改成数组 `['dollars', 'brackets']` —— `texmath.mergeDelimiters`
   接受数组，两族可并存（规则名同为 `math_inline` 但互不冲突，实测两者同时正常）。
2. **`\[` 块级规则要求前面有空行**。texmath 的 block rule 挂在 `fence` 之前，只有
   `\[` 独占行首才匹配，而 markdown-it 判定"新块"的前提是上一行为空。模型常写
   「结论如下：\[」，于是整块退化成一段字面量。`normalizeDisplayMath()`
   （`markdown-core.ts`）负责给开/闭定界符补空行，并把单行 `\[ x \]` 拆成三行；
   **公式体内部绝不重排**（`bmatrix` 里的 `\\` 换行是负载）。
3. **`upgradeAsciiMath` 不保护 `\[...\]`**。它原本只保护 `$...$` / `$$...$$` / 代码
   / 链接，于是会把公式体内的 `\theta`、`\frac` 再包一层 `$...$`，KaTeX 拿到嵌套
   美元符号直接报 `Can't use function '$' in math mode`（**这个错误渲染成红色报错块**，
   就是截图中那段红字）。现在 `\[...\]` 与 `\(...\)` 在 ASCII 转写**之前**就被
   占位符保护。

**诊断口诀：公式显示成源码 → 先看定界符族；红字 ParseError → 看是不是被二次包裹。**
回归断言在 `tests/markdown-renderer.spec.ts` 的 `LaTeX bracket delimiters`（行内 /
矩阵块 / 与 `$...$` 共存 / 与散文同行 / 单行）与 `normalizeDisplayMath`（无定界符原样
返回 / 只补一个空行 / 幂等 / 单行拆分 / 不重排公式体）。同时确认正常 setext 标题
（`标题\n===`）**仍然**渲染成 `<h1>`，没有被这轮修复误伤。


### reasoning 帧必须留在 SSE 存活白名单里（2026-10-26 第二次报障）

上一轮加 `reasoning` 事件时**漏改了一处**：`/dsh-reader/ask/stream` 路由的
帧分类写的是「非 text/delta/note 一律当终结帧关闭连接」，于是**第一条思考帧
（通常恰好 4 个字，如「我们需要」）发出后 SSE 立刻被服务端关闭**。host 任务
照常跑完，但面板还停在 `running`，用户看到的就是「已输出 4 字思考，28 秒」
计时一直走、思考内容永远 4 字。复现探针：1.2s 收到首条 reasoning 帧后连接
关闭，而后台 job 最终 `done`（思考 652 字 / 正文 564 字完好）。

修复：把白名单提成纯函数 `isAskJobProgressFrame(kind)`
（`text/delta/reasoning/note` 是进度帧，其余是终结帧），路由只引用它。
**今后新增帧类型，第一件事就是把它加进这个白名单**，否则同样的「首帧断流」
会再次出现。回归断言在 `tests/ask-route.spec.ts` 的 `isAskJobProgressFrame`。

顺带修：思考折叠框原来只在 `loading` 时渲染，流一结束思考内容就从界面消失
（完成之后恰恰是最想回看的时候）。现在 ask 模式按 `slot.owner.answerTurnId`
挂在对应轮次下、单发模式挂在输出区下方，**结束后依然可展开**；「已输出 N 字」
计数仍只随 loading 显示。


此外 `src/host/llm.ts` 的 `FORMULA_RULE` 要求模型直接输出标准 LaTeX
（`$...$` / `$$...$$`），从源头减少 ASCII 公式。报障排查顺序：新回答 → 看
FORMULA_RULE 是否生效；历史回答 → 看 ASCII 转写是否覆盖该写法；都没有 → 检查
浏览器是否加载旧 bundle。

## 对话持久化与折叠工具栏

- **AI 对话持久化 = host 落盘（权威）+ localStorage 镜像（即时）**：
  解读 / 提问线程**按文档分组、且一篇文档可并存多条会话线**，读另一篇绝不覆盖
  这一篇，同一篇里「综述主线」与「只看公式 3」也互不干扰；跨会话/跨浏览器/
  清缓存后仍可继续追问。两层分工：
  - **host 权威层**：`src/core/chat-history.ts`（纯逻辑：`ChatThread`（带稳定
    `id`）/ `newThreadId` / `trimThread` / `parseChatFile` / `upsertThread` /
    `removeThread` / `removeThreadsForDocument` / `listThreads(file, selected?)` /
    `threadTitle`）+ `src/host/chats.ts`（`ChatService`，按 workspace 落盘
    `~/.dsh/storages/dsh-reader/chats-<hash>.json`，**以 thread id 为键**，
    `CHAT_DOC_THREAD_CAP` 限每篇条数、`CHAT_THREAD_CAP` 限全库条数，均按
    `updatedAt` 淘汰）+ `/dsh-reader/chats`（GET：`id` 取单条 / `pdf` 列该篇全部 /
    都不带列全库；POST upsert、`/chats/rename`、`/chats/remove`（给 `id` 删一条，
    给 `selected` 删该篇全部））。**空线程 = 删除该条记录**。
  - **键的语义很关键**：线程以**自己的 id** 为键（不是文档路径），这正是「一篇多条」
    的实现基础；线程自带 `selected`，故 `listThreads(file, selected)` 能筛出当前
    这一篇的线。**旧文件（按文档路径为键、线程无 `id`）在 `parseThread` 的
    `fallbackId` 里就地升级**（原键充当 id），老存档不会丢。
  - **client 镜像层**：`src/client/ai-chat-persist.ts` 同步写 localStorage
    （`dsh.reader.aiChatThread.<id>` 存线程本体 + `dsh.reader.aiChatIndex.<root>\0<selected>`
    存 `{ids, activeId}`），使重开即刻可见、host 写失败也不丢，并**记住上次活跃的
    是哪条线**；`loadThreads` host 优先、镜像兜底，且优先恢复 `activeId`。旧的
    单槽位键（`aiChatDraft`）与旧的按文档键（`aiChat.<root>\0<selected>`）都保留为
    升级回退路径。
  - **归属（ownership）是这段代码最易错的地方**：`AiSidebar.ownedThreadRef` 形如
    `{ key, id, thread }`，记录当前 `turns` 属于哪个文档**和哪条线**，**只在 turns
    产生处认领**（恢复成功、`startNewThread`、`switchThread`、或 `runAsk` 提交新一轮
    ——后者顺带为新线 mint id），保存 effect 绝不从 `state.selected` 推断。否则
    「A 提问 → 切到 B」时同批次渲染里旧 turns 会被写成 B 的对话（切走用
    `THREAD_SWITCHED` 哨兵挡住）。切换文档时先把旧线落回**它自己的**槽位再清空 turns。
  - **host 写入必须防抖**（`HISTORY_SAVE_DEBOUNCE_MS`）：流式回答每个 chunk 都改
    turns，逐 chunk POST 会打成写风暴；镜像仍即时写，debounce 在「流结束」「卸载」
    「切换线/新建/删除」等节点强制 flush（删除前要先 `clearTimeout`，否则旧线程会在
    删除后写回，把对话复活）。host 写失败时 UI 出 `ai.storeFailed` 提示，不让用户
    误以为已存好。
  - **UI**：`tab === 'ask'` 顶部 `aiSessionBar`（会话下拉 + 重命名 + 删除此会话，
    仅当该篇已有存档时出现），工具行与折叠态各有一个「新建会话」入口。下拉里
    「没有存档记录的新线」需要一条自带的 `ai.sessionNew` 行，否则 select 会显示成
    另一条已存的会话。
  - **尺寸策略：线程超限时用 `trimThread` 折叠为最近轮次而非静默丢弃**（最重的
    scope 原文先裁掉，问答保留），防止「长对话后重开丢失」的假象。改存储结构或
    键名需同步维护 `tests/chat-history.spec.ts`（纯逻辑 + host 服务，含「一篇多条
    并存」「旧格式升级」「两级容量淘汰」）、`tests/ai-chat-persist.spec.ts`（两层读写
    + 镜像升级 + `activeId`）、`tests/ai-chat-persist-flow.spec.tsx`（卸载→重挂→恢复）、
    `tests/chat-doc-switch.spec.tsx`（**切文档不串线 + 同篇多线互不干扰**，jsdom
    复刻归属逻辑；注意 harness 的 `mount` 必须用 holder 对象 + getter 暴露最新
    render，返回局部变量快照会静默读到首帧空状态）。
- **可折叠工具栏**（`src/client/use-collapsible.ts` 的 `useCollapsible` hook）：
  给次要工具 / 设置区（AI 提问输入区、单次输出提示、找文章查询与配置区）加
  收起 / 展开开关，偏好按 storage key 持久化。折叠态给弹窗加
  `.aiDialogAuto`（高度收缩到内容，覆盖拖拽固定高）并让对话区 `.aiChatFill`
  撑满，避免「收起后窗口不变、多出一块背景色空洞」。新增可折叠区域时复用该
  hook，不要新写重复的 localStorage 读写。
- **尺寸策略：存意图，渲染时按视口收敛（改任何尺寸先读这条）**：阅读器浮层、
  弹窗记忆尺寸、左树宽度遵循同一条规则 —— localStorage 只存**用户意图**（拖出来
  的 px），渲染时才用当前视口 clamp（`use-dialog-size.ts` 的 `effectiveDialogSize`、
  `tree-width.ts` 的 `clampTreeWidth`），**绝不把 clamp 结果回写存储**，否则在小
  窗口开一次就把偏好永久缩水了。背景：CSS px 随显示缩放变化（125% 时视口只有物理
  尺寸的 80%），所以 `width: min(1500px, 98vw)` 这类硬上限会让同一块屏在一种缩放
  下铺满、在另一种下只占一半。主浮层用 `.overlay { padding: 16px }` +
  `.panel { width/height: 100% }` 表达「铺满」，别再用 `vw/vh + 固定上限` 混搭；
  固定 px 上限只保留在弹窗默认尺寸里（且一律写成 `min(NNpx, NNvh/94vw)` 形式）。
  视口变化由 `window.resize` + `visualViewport.resize` 双监听（窗口缩放、浏览器
  缩放、系统 DPI 缩放三者都会触发）。拖拽结果要从**闭包外的最新值**持久化 ——
  memoized 回调里的 `treeWidth` 是拖拽前的旧值，直接存会把本次拖拽丢掉（左树踩过
  这个坑，见 `ReaderView.startResize` 的 `latest`）。三个策略的纯函数都有单测：
  `tests/use-dialog-size.spec.ts`、`tests/tree-width.spec.ts`。

## 两侧产物对齐 = 顶栏「对齐产物」按钮（2026-10-19 新增；改构建链路前必读）

一份源码两个前端（`lib/`→3080、`web/`→3847），只跑一条构建就漂移。此前只有
`dsh-reader-autobuild.timer`（每日 04:20）兜底，24 小时窗口对「改完代码想立刻在
3847 看到」等于没有。现在把同一套判断放到界面上：阅读器顶栏「主题」旁边一个按钮，
**挂载即报结论**（`两侧已对齐` / `产物落后`），点击只重建落后的一侧。
完整说明见 `docs/rebuild-alignment.md`。七条不能破的约定：

1. **判据与 `scripts/autobuild.sh` 完全一致**：`src/` 最新 mtime vs `lib/` **四个产物
   里最老**的一个 vs `web/index.html`。两处口径不一致会出现「定时器说落后、按钮说
   已对齐」的自相矛盾。改一侧必须同步另一侧。
2. **只重建落后侧**：两侧都重建会平白让你重启一次 `dsh web`。
3. **命令集固定**：只跑 `pnpm run build` / `build:web` 两条 package script，**请求体
   没有任何内容进命令行**，所以这不是远程 shell。
4. **不信任退出码**：跑完重新从磁盘读 mtime 判定；退出码 0 但产物仍比源码旧算失败
   （`noop-lib` 测试钉的就是这条）。否则会出现「按钮说对齐了、3847 还是旧界面」。
5. **一次只跑一个**：进程内标志挡双击 + 跨进程 `dsh-reader/.rebuild.lock`（`dsh web`
   与独立服务是两个进程）。锁 > 15 分钟视为遗留并回收。`.rebuild.lock` 已进
   `.gitignore`。
6. **没有工作区门禁是有意的**：它动的是本包自己的源码树，不是 library 内容，root gate
   不适用。反过来也意味着**不要**给它加 cwd 参数。
7. **`lib/` 重建后必须重启 `dsh web`**：bundle 是进程启动时读进内存的。按钮只负责
   把这件事标出来（`restartRequired` + 提示文案），**绝不代你重启**（Web-restart 规则）。
   `web/` 相反：静态托管读磁盘，不用重启服务——但**必须刷新页面**，因为 vite 用
   `emptyOutDir` 重建，asset hash 全变了，发起重建的那个页面仍在跑旧 bundle，它尚未
   加载过的懒加载面板（知识库/对比/研究地图）会 404。

停用开关 `DSH_READER_NO_REBUILD=1`。回归断言 `tests/rebuild.spec.ts`（17 例，假的
package root + 真 spawn）与 `tests/rebuild-button-flow.spec.tsx`（7 例，jsdom 挂真组件、
fetch 打在路由层）。

## 新增能力与约定（A–H）

- **思考强度 / reasoning effort**：AI 侧边栏模型下拉旁按所选模型的
  `reasoning.efforts` 动态出现「思考强度」选择器。选择逻辑是纯函数
  （`src/client/effort-select.ts` + `tests/effort-select.spec.ts`）；host
  `LlmService.listModels` 用 `resolveModelInfo` 带回 efforts/defaultEffort
  （`ModelOption.reasoning`），`AskRequest.reasoningEffort` 经 `/ask`
  （含 /summarize）透传并在 `streamAsk` 注入 `GenerateOptions.reasoningEffort`
  （`ReasoningEffortId`）。AiSidebar 的四类模式 + regenerate 都携带它，并随
  AI 对话草稿持久化（`AiChatDraft.reasoningEffort`，向后兼容缺省）。
- **多论文对比视图**（`src/client/components/ComparePanel.tsx` +
  `src/client/compare-dimensions.ts`）：树内「对比模式」勾选 2~4 篇 PDF 并排
  同步翻页（复用 `PdfPage` 只读渲染），「方法/实验/贡献/局限」维度表逐格 AI
  归纳（复用 /ask 的 template 模式）或手填，可复制 Markdown / 存到
  `library/对比/`。纯逻辑（`clampCompareSet` / `assembleComparisonMarkdown`）
  在 compare-dimensions.ts，须同步 `tests/compare-dimensions.spec.ts`。
- **参考文献管线**（`src/core/references.ts` + `src/host/references.ts` +
  `src/client/components/ReferencesPanel.tsx`）：host 用 pdf.js 取 PDF 尾部文本、
  定位 References 段、按编号切分并用「先引再实义句」启发式解析 标题/作者/年份/
  出处（原始串永远保留在 `raw`，展示与匹配兜底）；客户端每条支持在线搜索 /
  复制本地生成的 BibTeX / 一键 `requestSimilar(title)` 接入「找文章」。核心
  解析、BibTeX、`normalizeTitle`（引用图谱复用）都在 core，改动须同步
  `tests/references.spec.ts`。
- **读后知识库沉淀**（`src/core/knowledge.ts` + `src/host/knowledge.ts` +
  `/dsh-reader/kb*` 路由 + `src/client/components/KnowledgePanel.tsx`）：按
  `<base>.summary.md` / `.annotations.md` / 同目录 `评价.md` 把笔记分组到文章
  (status 在读/读完 视为「已读」)；一键生成 `library/知识库/README.md`
  （原子写）；`/dsh-reader/kb/ask` 的 `LlmService.streamKbAsk` 只依据已读论文
  笔记回答（不越界外延）。纯分组/聚合 md 在 core/knowledge.ts。
- **术语表 glossary**（`src/core/glossary.ts` + `src/host/glossary.ts` +
  `/dsh-reader/glossary*` 路由 + `GlossaryPopup` / `GlossaryPanel`）：跨篇统一、
  按 workspace 隔离持久化（`~/.dsh/storages/dsh-reader/glossary-<hash>.json`）；
  归一化 key（小写+折叠空白）；`matchGlossary` 命中「选中文本包含术语或反之」；
  划选弹窗可加词并「AI 生成定义」（/ask 新 mode `define`）。`AskMode` 加了
  `define`，改模式枚举须同步 routes 校验与 `llm.ts` 提示词。
- **表格提取**（`src/core/table.ts` + OCR `table` 任务）：vision 模型只输出
  GFM 表格，host 用 `parseMarkdownTable` / `tableToCsv` 给出 Markdown + CSV，
  客户端一键复制。`OcrTask` 加了 `'table'`，相关开关/形状改动同步 ocr 与 api。
- **文献引用图谱**（`src/core/citations.ts` + `src/host/citations.ts` +
  `/dsh-reader/citations` + `CitationGraphPanel`）：用每篇 PDF 的参考文献原始串
  匹配库内其它论文的文件名标题，`buildCitationGraph` 建边、「谁引用了谁」，
  `layoutCircle` 圆周布局供 SVG 渲染。无需联网。纯逻辑带 `tests/citations.spec.ts`。
  **匹配必须先过 `citeTitleFingerprint`，不能用裸 `normalizeTitle`（2026-10 用户报
  「13 篇论文 0 条边」后修；改这段前必读）**：库内文件名走 paper-inbox 规范
  （`tacforesight-force-guided-tactile-world-model-2606.11184v1.pdf`），标题尾巴上
  带着 arXiv id，而参考文献只会印「TacForesight: Force-Guided Tactile World Model」
  ——id 永远不可能出现在引用串里，于是「ref 包含 paper」这条判据**对带 id 的文件名
  恒假**，整库必然 0 边（面板照常渲染 N 个节点，看起来更像"真的没人引用"，极难发现）。
  三条不能破的判据：
  1. **指纹剥 id 尾巴**：`citeTitleFingerprint` = `ARXIV_TAIL` 去掉 `-2606.11184v1`
     后过 `normalizeTitle`；建边的分组键与匹配都用它（两者必须同一个键，否则同一篇
     论文按文件名分组和按引用匹配会走到两套指纹上）。
  2. **接受长到够长的标题前缀**：文件名的 slug 会截断长标题，所以指纹可能只是引用
     里印的完整标题的前缀（`MIN_PREFIX_LEN` = 24 字符 + `MIN_PREFIX_TOKENS` = 3 词
     双重门槛）。前缀只缩短，低于门槛就 `break`。
  3. **保留反向包含（引用被截断）**：`ref.length >= MIN_PREFIX_LEN && paper.includes(ref)`
     ——PDF 文本层把条目截断时，引用串本身就是标题的一段；但两词片段不许据此认领长
     标题。旧实现的这个分支写成了 `paper.includes(ref.slice(0, paper.length))`，方向
     反了等于死代码，修的时候必须救回来。
  `MIN_MATCH_LEN`(8) 仍是总门槛（"ICRA" 这类短标题一律不匹配）。回归断言在
  `tests/citations.spec.ts` 的 `paper-inbox file names (the 0-edge regression)`
  （剥 id / 前缀命中 / 反向截断 / 共享词汇仍被拒 / 两篇 paper-inbox 论文能连边）。
  **同一轮还修出两处更上游的召回缺陷（诊断口诀：图谱没线先数参考文献）**：
  实测真实库 13 篇里有 5 篇 `extract` 出 **0 条**参考文献——这时匹配器再对也没用，
  因为「候选引用串」本身就是空集。先打 `/dsh-reader/references` 看条数：
  0 条 = 上游提取问题（下面两条），非 0 条 = 匹配问题（上面三条判据）。
  1. **尾部窗口扩展条件写漏了一半**：`extract` 从末尾 12 页起扫，注释承诺「条目够多
     **或** 根本没找到 reference-like start」都该继续向前扩展，但 `canGrow` 只判
     `entries.length >= EXPAND_THRESHOLD`。于是**条目数为 0 的 PDF 永远不扩展**，
     形成自锁：0 条 → 不扩展 → 还是 0 条。真实案例：29 页论文的 References 在第 8 页
     （比默认窗口早 11 页），整篇贡献 0 条引用。现在 `canGrow` 收 `at < 0`。
  2. **无编号参考文献整段切不出条目**：AAAI / ACM / NeurIPS 是作者-年份制，
     条目头上没有 `[n]` / `12.`，而 `isEntryStart` 只认编号 → 整段 0 条。新增
     `isUnnumberedEntryStart`（`Surname, X.` 开头 + 行内年份或 `;` 列表佐证），
     `splitReferenceEntries` **按整段选模式**（段内有任何编号条目就整段走编号模式），
     不能混用，否则编号列表会被作者姓氏再切一刀。修完这 4 篇各得 35/35/80/37 条。
  回归断言在 `tests/references.spec.ts` 的
  `splits unnumbered author-year entries (AAAI style)` /
  `does not re-split a numbered list on surnames` /
  `does not mistake body prose for an unnumbered entry head`。
- **文档大纲自动提取（2026-10 重做；改 `core/outline.ts` 前必读）**：无书签的 PDF
  要自动生成大纲，旧实现「按基线分组、留大字号」在真实双栏论文上同时犯了四个错，
  用户看到的就是「乱码无序」（条目倒序、 affiliations 混进目录、公式碎片成行）。
  四条**独立**的判据，删任何一条症状立刻回来：
  1. **行序**：PDF 的 y 轴向上，按 y 升序会**把整页倒过来**（"4 Zhejiang University"
     排在 "1 Ant Group" 之上）。emit 必须自上而下；双栏页还要**左栏读完再读右栏**
     （band 由满宽行切分），否则两栏交错。
  2. **分栏**：基线不认识栏——左栏正文与右栏标题共用基线时会被拼成
     "In tasks such as insertion and object reori- 2 Preliminaries and Notation"，
     随后因「太长」被丢掉（"1 Introduction"/"2 Preliminaries" 就是这样消失的）。
     切分判据不是绝对宽度（IEEE 栏缝只有 ~14pt），而是**相对字号的宽缝 + 位于页面中部**。
  3. **假小型大写**：IEEE 标题是「大写字母放大、其余缩小」（"II. R"+"ELATED" 8pt）。
     行的字号 = **占字符数 ≥15% 的最大字号**（`typographicSize`）——既保住假小型大写的
     大字母，也不会被公式里一枚超大字形顶成「大字号标题」。字母间距用
     `collapseLetterSpacing` 折回单词。
  4. **上标编号**："1 Ant Group" 与 "1 Introduction" 对正则是同一个东西，但前者 "1"
     是 7pt 机构标记。**标题编号必须印在标题自身字号上**（`marker.size ≥ line.size*0.9`），
     这一条同时干掉机构块与目录残留。数字章节号上限 `MAX_SECTION_NUMBER=20`
     （图注 "21 Tactile Sensors" 不是章节号）。
  另外：无序号标题的层级不能按"body 的几倍"算（12pt References 与 11pt
  Experimental Setup 只差一档），而是按**文档自身的字号档位**（`assignTierLevels`，
  含有序号标题一起建档，论文标题字号排除在外）；References/Appendix/Acknowledgments
  永远 L1；罗马章号文档（含 `I.`/`II.`）里的 "C. xxx" 是二级小节——单个 "C"
  曾被读成罗马 100；`References` 之后的 "Y. Tactile-VLA: …" 是文献条目
  （`looksLikeBibliographyLine`），只有附录形状（`isAppendixHeading`）才留。
  跨行标题在 `joinWrapped` 合并（同字号 + 基线相邻 + 首行满宽**或**标题级字号）。
  回归断言：`tests/outline-heuristics.spec.ts`（12 例，手写 fixture 逐条钉住上面每个
  坑）与 `tests/outline.spec.ts`（host 服务 + 真实 pdf.js）。

- **待读队列 + 今日阅读时长**（G：`ReaderProgress.backlog` 扩展 + `BacklogPanel`；
  H：`src/core/readtime.ts` + `src/host/readtime.ts` + `/dsh-reader/readtime*`
  路由 + `src/client/reading-time.ts` 跟踪器）。
- **阅读时间统计口径（H，用户已确认，改口径必须走用户确认）**：只计「主动可见」
  停留——阅读器浮层打开且窗口有焦点（`document.hasFocus()` 且未
  `hidden`）；翻页不重置会话计时；划词/批注/AI 问答/OCR 都算主动阅读（同一会话
  持续计时）；多标签/弹窗（AI/对比/OCR/知识库等）归属「当前打开文档」；无打开
  文档不计时。按自然日分桶存 `readtime-<hash>.json`，统计面板展示
  天/周/月/年/累计，角标展示「今日 N 分钟」。客户端 `createReadtimeTracker` 是
  纯状态机（计入/切换/重置全靠显式 now 参数），口径测试在
  `tests/readtime.spec.ts`；`ReaderView` 的跟踪 effect 每 15s flush、切档与卸载
  时兜底 flush（切档即切换归属）。
- **领域追溯 = 研究地图**（详细设计见 `docs/research-map.md`，改这块先读它）：
  坐标是**带谓词的研究问题**而非平铺领域名（用户否决过「灵巧手、世界模型」这类标签：
  没有坐标、不可行动，且 library 九成是具身智能，按大领域分等于没有区分度）。三层=
  锚层（固定 6 个，永不随阅读变动，保跨期可比）+ 问题层（挂在锚下的问题句，裸领域名由
  `isActionableQuestion()` 双向门拒收）+ 立场层（supports/borrows/background）。
  **三条硬约束**：① `research-map-<hash>.json` 只存映射，时长仍只在 `readtime-<hash>.json`，
  查询时 join —— 重打标永不重写历史时长；② AI 打标**只挑已有问题、绝不自造**，且**不许
  说"支持"**（`AUTO_STANCES = ['borrows','background']`）；③ `.trash/` 一律不进地图
  （`isLiveDocument()`）。`createdAt` 是问题写下那天、**永不重算**（曾被阅读数据覆盖，
  导致周报把老论文误判成新问题）。测试：`research-map.spec.ts` / `research-tagging.spec.ts` /
  `research-map-panel-flow.spec.tsx`。
- **找文章面板 = 多会话暂存 + 可停可重跑（I）**：`src/client/recommend-sessions.ts`
  持有纯逻辑（`RecommendSession` / `createSession` / `upsertSession` /
  `patchSession` / `removeSession` / `setActiveSession` / `parseSessions`），
  `RecommendPanel` 只做视图。三条不能破的约定：**活动会话是唯一草稿源**——
  查询 / 英文检索词 / 配置 / 模型 / 思考强度都直接写在会话记录里，绝不再留一份
  component 草稿（否则切换会话会把上一份文本写进下一个会话）；**异步运行按
  会话 id 归档**——`runSearch(target, mode)` 在点击时快照会话，流式回调一律
  `patchById(target.id, …)`，中途切走也不会把结果记到别的会话；**phase 持久化
  但不含 running**——落盘的 `running` 在 `parseSessions` 里读成 `stopped`，
  重开不会出现幽灵进行中搜索。`localStorage` 键 `dsh.reader.recommendSessions`
  （400ms 防抖 + 卸载兜底 flush，兼容迁移旧的单份 `recommendConfig`）。
  停止 = 终止**后台任务**（见下条 O），「重新生成」=
  同一会话同一配置重跑。模型下拉按 provider 分组（ustc / deepseek-official 有
  同名模型），思考强度经 `reasoningEffort` 透传
  `/recommend`→`RecommendService.recommend`→`LlmService.completeText`
  （翻译 + 打分）与 `/recommend/analyze`（`effortField()` 白名单校验，空值不转发）。
  纯逻辑测试 `tests/recommend-sessions.spec.ts`，真实组件流程测试
  `tests/recommend-panel-flow.spec.tsx`（jsdom 挂载面板，打桩 fetch）。
- **找文章 = host 后台任务，面板只是订阅者（O，用户报「切窗口就停」后重做）**：
  老实现把运行的生命周期绑在浏览器连接上，而 host 侧 `req.on('close')` 联动
  abort——关面板（Esc / 切视图 / 刷新）当场杀掉搜索，已抓到的候选也没了。
  现在三层，**任何一层都不许再把运行绑回连接**：
  1. **纯逻辑** `src/core/recommend-jobs.ts`：事件带单增 `seq`（回放按 seq 而非
     下标）、`JOB_PROGRESS_CAP` 裁旧进度（终结事件全留）、`settleJob` 写终态、
     `jobForStorage` 把 `running` 降级为 `stopped`（dsh web 重启会杀掉在跑的
     任务，落盘还写 running 会让面板永远等）。
  2. **服务** `src/host/recommend-jobs.ts`：`start` 立刻返回 jobId 并
     `void run()` 后台执行；`subscribe(jobId, fromSeq, cb)` **先回放再注册**
     （同一同步块内完成，日志只会被同一事件循环追加，中间插不进事件）；只有
     `stop` 会 abort，**断开订阅绝不动任务**；同 sessionId 再 `start` 先停旧任务
     （否则两个任务同时烧额度、抢写同一会话）。落盘
     `~/.dsh/storages/dsh-reader/recommend-jobs.json`——**测试必须注入
     storageDir**，否则写进用户真实 profile。
  3. **路由**：`/recommend/start`（JSON 立即返回 job）、`/recommend/stream`
     （SSE，`from` 回放）、`/recommend/jobs`（本 workspace 任务列表）、
     `/recommend/stop`；旧 `/recommend`（连接即生命周期）保留兼容，两条路共用
     `parseRecommendRequest` 校验，避免漂移。
  client 侧 `src/client/recommend-runner.ts` 是**模块级单例**（组件 effect 里的
  订阅会被卸载一起拆掉，正是要修的 bug）：事件写进 sink——面板在时写 React
  state，面板不在时 `patchStoredSession` 直接落 localStorage；`resume()` 在面板
  打开时列 host 任务并重连（刷新后拿回结果靠它）。localStorage 的唯一入口是
  `src/client/recommend-store.ts`。工具栏按钮用
  `useSyncExternalStore(runner.subscribe, runner.runningCount)` 显示
  「后台搜索中 N」——后台烧额度必须可见。回归断言在
  `tests/recommend-jobs.spec.ts`（断订户不停任务 / 迟到订户全量回放 / 重跑先停
  旧的 / stop / 落盘降级）与 `tests/recommend-panel-flow.spec.tsx`（关面板继续跑
  并落盘、刷新后 resume 找回）；**面板测试的 fetch 打桩必须让 job 独立于订阅者**
  （每次订阅各自成流、只有终结事件才结束），否则测不出本次修复。
  **运行态必须按会话，不许再有单个 `runningId`（用户第二次报障）**：host 一直
  支持并行（两个 sessionId 的 job 各自跑），但面板只记了一个 `runningId`，于是
  启动第二个会话后，第一个在界面里"看起来停了"（进度与「停止」都消失），用户
  读成「后台只能跑一个会话」。现在 `runner.getSnapshot()` 返回
  `{ running: { sessionId: 进度文案 }, count }`，面板用
  `useSyncExternalStore(runner.subscribe, runner.getSnapshot)` 读——快照只在真正
  变化时重建（`getSnapshot` 每次返回新对象会让 React 无限重渲染）。`start()` 先
  乐观登记再发请求（按下按钮即刻显示「工作中/停止」，`jobId: ''` 表示 id 还没
  回来：此时 `stop()` 只 abort 本地订阅，由 `start()` 在拿到 id 后补停 host 任务）。
  回归断言：`tests/recommend-panel-flow.spec.tsx` 的 “several searches run side by
  side”（切回 A 仍有停止按钮 / 下拉两行都标「进行中」/ 结果各归其主 / 刷新后两个
  都重连）与 `tests/recommend-jobs.spec.ts` 的 “runs two different sessions
  concurrently”。
  **删除会话 = `recommendRunner.abandon(sessionId)`**（不要直接 `removeSession`）：
  先停掉该会话的搜索与全部下载批次，再删记录。否则 host job 会继续烧额度，而工具栏
  角标会留下一个用户已经够不着的幽灵任务。`capSessions` 静默淘汰会话时同样要停
  （面板用一个 id 集合的 effect 兜住，删除按钮不是唯一出口）。
  **播种（seed）靠 effect，不靠 key 重挂**：面板的会话播种曾用 `key={seed.token}`
  重挂，但新实例在 render 阶段读 localStorage，早于旧实例的卸载 flush，随后自己的
  400ms 防抖又把旧快照写回 —— 最近几百毫秒的编辑被静默吞掉。现在 `seed.token` 变化
  由一个 effect 处理（新建并激活会话 + 重置 precise 草稿），单一写入者。
  **precise / 目标论文 / 分析结果属于「播种的那个会话」，不是组件**：`precise` 的计算
  式是 `seeded.mode === 'precise' && seeded.id === activeId`，切到或新建别的会话会立刻
  回到普通多轮检索。旧实现把它存在组件级 ref 里，于是在同一面板里新建会话后，新会话
  的查询会被当成「精确标题锚点」（`mode:'precise'` + `maxRounds:1` + 不翻译）发出去。
  **自动跑是一次性消费**：seeded 面板的 auto-run 必须在「判定出结论」的那一刻消费掉
  （包括判定为「后台已有任务，先不跑」）。旧实现只在真正跑起来时清标志，于是那个种子
  一直挂着，等后台任务数归零时突然补跑一次 —— 清掉用户正在看的结果并再次烧额度。
  **重跑不清 `statuses`**：下载结果是按候选 id 记的，跨批次不会串；旧实现每次
  `runSearch` 都清空它，导致已下载的卡片在「换一批」后翻回「下载」按钮。`selected`
  只在**丢弃旧结果**时清（neighbours 模式保留结果，就必须保留勾选）。
  **下载态按 `(sessionId, candidateId)` 计**（`downloadKey()`）：候选 id 是 arXiv id、
  跨会话共享，只按候选 id 记会让 A 会话在下的那篇把 B 会话的同一张卡也点亮/可停。
- **结算会广播给通知插件（Q）**：`RecommendJobService` 的第三个构造参数 `onSettled`
  在任务进入终态、且所有订阅者都看到终结事件之后回调；`apply()` 把它接成
  `announceSettledRun(ctx, job)`（`src/host/notify.ts`），发一条结构化事件
  `notify/publish`（`{kind:'reader-find-done', title, body, tone}`）。三条不能破的规矩：
  **用户主动停止的运行不通知**（他自己按的停止，不是新闻）；**观察者抛错被吞掉**
  （通知炸了绝不能让跑完的搜索变成失败）；**没装通知插件时什么都不发生**（阅读器不认识
  任何通知包，双方各自本地声明同名同形接口）。改 payload 形状要同时改
  `dsh-notify/src/protocol.ts`。回归断言在 `tests/notify.spec.ts`（内容规则 + 只结算
  一次 + 不通知中间进度 + 观察者抛错仍正常结束 + 无观察者可用）。
- **下载同样是后台任务，且按「篇」跟踪（P，用户报「同一会话不同文章下载互相影响」）**：
  老实现只有一个组件级 `downloading: boolean`，于是**一篇在下载，整块面板的所有下载
  按钮全被禁用**（`if (... || downloading) return` 还会直接吞掉点击），而且"下载中"
  是按「全局 flag + 该卡还没状态」推断的，会同时点亮所有没结果的卡片；下载结果只写
  React state，关面板/刷新即丢（host 其实写完了文件，只是没人接结果）。
  现在：`RecommendJobService.startDownload()` 建 `kind: 'download'` 的 job，用
  `mapPool(DOWNLOAD_CONCURRENCY = 3)` **逐篇并发**下载，每篇完成立刻 emit 一个
  `{ kind: 'item', item }`（**item 不是终结事件**，`emit` 里走 append；裁剪规则只裁
  progress，item 全留——它们就是结果）；路由 `/recommend/download/start`
  （旧 `/recommend/download` 保留兼容，两条路共用 `parsePicks`）。**下载批次之间
  互不取消**（同一会话可以同时下多篇——这正是要修的），只有 `stopRecommendJob`
  能停。客户端 `recommendRunner.startDownload()` 先乐观登记 pending 再发请求，
  快照暴露 `downloading: Record<downloadKey(sessionId, candidateId), true>`，面板按
  这个**复合键**渲染"下载中"与禁用（候选 id 是 arXiv id、跨会话共享，只按 id 会让
  A 会话在下的那篇把 B 会话的同一张卡也点亮）；`stopDownload(sessionId, candidateId)`
  同理。`resume` 恢复 running 批次时用 summary 的 `pendingIds`（= 该批 picks 减去已
  产出 item 的），**不能用 `itemIds`**——那是「已完成」的集合，填进 pending 恰好反了。
  **resume 的陷阱**：搜索是"每个会话只看最新一个 job"，下载**必须逐 job 判断**
  （`job.itemIds` 里有 `session.statuses` 缺失的 id 就回放，running 就 attach）——
  早期版本沿用 `byId.delete(session.id)` 把同一会话的其余下载批次全跳过了。
  工具栏角标同时显示「后台搜索中 N · 下载中 M」（`runner.getSnapshot()` 里的
  `count` 与 `downloading`），后台在干什么必须看得见。**停止要真的停**：
  `runner.stopDownload(sessionId, candidateId)` 找到该候选所在批次并 `stopJob`，
  host 侧 `downloadOne(cwd, pick, signal)` 把 job 的 signal 用
  `AbortSignal.any([timeout, signal])` 并进 fetch——否则"停止"只是不再回报，在下的
  那篇照样跑完、白耗流量；池子里的 worker 每轮开头查 aborted，未开始的篇不再发起。
  注意这个按钮停的是**整批**（host 没有单篇取消），所以文案叫「停止本批」。
  回归断言：`tests/recommend-jobs.spec.ts`（逐篇 item / 同会话两个批次并发 /
  重启后 item 仍在）与 `tests/recommend-panel-flow.spec.tsx`（第二篇不被禁 /
  各卡片各归其主 / 关面板后仍落盘 / 刷新后从 job 回放恢复）。
- **候选卡片必须自带“这篇是什么 + 为什么符合”（J）**：打分那一次调用同时产出
  `verdict`(high/medium/low) / `reason`(契合度说明，普通模式 40-80 字，禁止空话) /
  `summary`(中文简介 60-110 字) 三件套——**不要为了省钱把它们拆成第二次调用**，
  但必须同步放大 `maxTokens`（普通 `400+n*300`、rich `600+n*340`），旧预算会在
  批次尾部把 summary 截掉。`parseRank` 兼容模型的偷懒写法（`detail` / `fit` /
  `overview` / `intro` 别名、verdict 大小写、行分隔对象、截断数组），未知 verdict
  丢弃，空 summary 不写进对象（避免 `''` 噪声）。`abstract` 由 host 截断 700 字随
  候选下发，卡片默认折叠、**勾选即展开**（`expanded[key] ?? checked`，显式 toggle
  优先）。改字段名须同步 `tests/recommend.spec.ts`（解析 + scoreChunk 透传）与
  `tests/recommend-panel-flow.spec.tsx`（渲染 / 展开 / 勾选联动的 jsdom 断言）。
- **死批次绝不许“编分”（K，血泪教训）**：网关偶发**空响应**时 `completeText` 曾把空字符串
  当正常结果返回，`parseRank('')` 解析出 0 条，而老的兜底 `score = 50 - i` 会给整批候选
  **编造 31~50 的分数且 reason 为空**——这些假分还高于真实分数，于是被排到最前面，用户看到
  一屏「有分数、没有任何解释」的假推荐。三层防御，缺一不可：
  1) `LlmService.completeText` 把空回答当**瞬态失败**重试（与 `streamAsk` 的空响应判定对齐）；
  2) `scoreChunk` 解析为 0 条时用**同一 prompt 重打一次这一批**；仍为 0 条则给该批候选标
     `unscored: true` + `score: 0`（**不是**编分），`recommend()` 合并时跳过 `unscored`
     （否则一个死批次会在下一轮覆盖掉好分数），并计入 `RecommendRoundResult.unscored`；
  3) 全部批次都没分时 `recommend()` **抛错**（提示「重新生成」），面板把 `unscored` 渲染成
     红色警告；候选为空但有 `unscored` 时用 `recommend.unscoredOnly` 文案，不能显示
     「没有符合条件的候选」。
  另外 `parseRank` 先过 `sanitizeJsonLiterals()`：模型写长中文时偶尔在 JSON 字符串里塞裸
  换行/制表符（非法 JSON，会让整个数组连同每个对象一起解析失败），该函数只在字符串内部
  转义控制字符。改这套行为必须同步 `tests/recommend.spec.ts`（死批次标记 / 重打一次 /
  全空抛错 / 清洗函数）与 `tests/llm.spec.ts`（completeText 空响应重试 + 非瞬态错误仍快速失败）。
- **分批下标必须每批从 0 开始（L，最隐蔽的一个）**：`scoreChunk` 曾把候选按**绝对下标**
  `${base + i}` 编号进 prompt，再用 `item.i === base + i` 匹配；但模型**无视 prompt 编号、
  每批都从 0 重新数**（真实网关实测：同一批候选，prompt 写 0..19 或 20..39，回复都是
  i=0..19）。于是**只有 base=0 的第一批能对上，第二批往后全部匹配失败**，81 篇里只有一批
  真拿到评分——而老的 `50 - i` 编分把这件事掩盖了几个月。现在：prompt 每批 `0..n-1` 编号，
  匹配时**按批判定**（`hasRelative` 优先；只有整批都不落在 `[0,n)` 且落在 `[base,base+n)`
  时才按绝对读，避免半匹配回复把两篇论文的评分对调）；补轮用
  `toScore = roundCands.filter(r => !scoredById.has(r.id))` **不重复付费打分**同一篇。
  回归断言在 `tests/recommend.spec.ts` 的 `batch index matching`（prompt 不含绝对编号 /
  相对回复 / 绝对回复 / 半匹配不串位 / 补轮只打一次）。
- **文献类型词必须是 AND 过滤，不能当子主题 OR 进去（M）**：`survey / review / overview /
  tutorial / 综述 / 回顾` 这类词描述的是**文献类型**而不是主题。老实现把它们和主题短语一起
  OR，且 `fetchArxivCandidates` 是**每个短语单独发一次查询**，于是那条 `all:survey` 查询
  把召回炸成 **10035 篇**（arXiv 实测；用户看到的就是「抓 80 篇 / 丢 58 篇 / 只剩两篇 32 分」）。
  现在 `isPublicationTypePhrase()` 识别类型词 → 从主题 OR 组里剔除 → 变成
  `(ti:survey OR ti:review OR ti:overview OR ti:tutorial)` 并**AND 到每一条主题查询上**
  （`SourceQuery.typeFilter`，因为每个短语各发一次查询）；同一组检索词实测从 10035 降到
  **18 篇纯综述**。配套三处：`wantsPublicationType()` 让打分 prompt 明确「非综述 score ≤ 40、
  verdict 至多 medium」；HF Daily 的 `coarseFilterPapers` 不许类型词放宽粗筛；类型词搜索的
  补轮时间窗放宽到 3 年（综述天然是回溯性的，1 年窗几乎筛空）。类型词单独成句（只有「综述」）
  时仍发一次纯过滤查询。回归断言在同文件 `publication-type (survey) phrases become a title
  filter` + `fetchArxivCandidates` 的 `ti:survey` 断言（必须确保**从不**出现裸 `all:survey`）。
- **召回 = 宽口漏斗 pool → 标题筛 → 摘要精排（N，用户实测报障后重做；改召回必须先读这节）**：
  用户报「找文章很多时候不对口」，根因不在打分而在召回。老实现把
  `all:"tactile representation learning"` 与 `all:tactile OR all:representation` **OR** 在一起
  （OR 里只要有一个大词，精确短语就完全不起约束），叠加**硬编码 `sortBy=submittedDate`**，
  候选池 = 「最近 N 天内 cs.RO/AI/CV 里提到 representation 的最新 20 篇」：实测
  `tactile representation learning` 命中 **71358 篇**，时间倒序返回的是
  *Towards Practical Compression of 3D Gaussian Splatting* / *SemMSA 多模态情感分析*。
  用户第二次报「**太少了**」：只取前 30 条，等于把 arXiv **已经排好序**的结果扔掉 97%
  （实测：`visuotactile world model` 相关度前 1000 条里 **97% 标题就含主题词**）。
  **漏斗四步**（`recommend()`，阶段名与常量都在 `src/host/recommend.ts`）：
  1. **拉池**（零模型成本）：`loose` + `sortBy=relevance`，一次抓 `poolSize`
     （默认 `DEFAULT_POOL_SIZE` = 1000，路由/面板可调，clamp 100~2000）。
     实测 **998 篇 / 4.1 秒 / 2.5 MB，一次 HTTP 调用**，所以"池子拉大"几乎免费——
     召回的全部收益都来自这一步，**不要把 poolSize 调小来"省时间"，它不花时间**。
     HF Daily 是流水不是索引，池子里只给 `HF_POOL_SIZE` = 40 个名额。
  1b. **时间窗是硬过滤，不是"额外补一路最新"**（`arxivDateRange`）：面板写着「时间窗」，
     就必须名副其实——把 `submittedDate:[YYYYMMDDHHMM TO YYYYMMDDHHMM]` **AND 进查询**，
     同时**保持相关度排序**。实测同一需求 不限=17077 → 近 90 天=**1492** → 近一年=5250，
     三种情况下**对口头部结果完全相同**（Compact Visuotactile World Models / TACO /
     FeelWorld）；而同一窗口改配时间倒序返回的是 AD-WM / Rolling-WAM / TrackEverything
     这类噪声。拉回的论文实测日期区间：近 90 天 = 2026-06-29~09-23、近 7 天 =
     2026-09-20~09-24，**越界 0 篇**。
     **别再退回客户端过滤**：那会先按时间倒序拉一批、再把 `max_results` 浪费在窗口外的
     论文上（旧实现就是这么干的，而且只作用在附加路径，主池 1000 篇完全无视窗口）。
     **也不要做「窗口小就自动放宽」**——那会让「近 7 天」悄悄变回「不限」；只有窗口内
     **一篇都没有**时才放宽一次，并在进度里明说。`bias` 不再决定要不要窗口（窗口对所有
     偏好都生效），只决定窗口**内**怎么排：`recent` 补漏轮按提交时间倒序，其余按相关度。
  2. **标题初筛**（`screenTitles`，`TITLE_BATCH` = 100）：模型**只读标题**、分批、
     每批挑至多 `perBatch`（由 `RANK_BUDGET`、`NET_QUOTA`、批数算出）。
     实测 1000 条 = 11 批 ≈ **10 秒**、prompt ≈ 27k / completion ≈ 1.2k——
     比读摘要便宜约 10 倍，是漏斗能开大口的**唯一**原因。
  3. **本地保底**（`rareTitleTerms`）：标题筛有真实漏网（实测 500 条里漏掉
     *Visuotactile Affordances for Cloth Manipulation* / *Tac2Real*），所以凡是标题命中
     **"本池罕见词"**（`RARE_TITLE_SHARE` = 10%，含查询实词的子串匹配 **和** 池内自行统计的
     低频 token）的候选，即使模型没选也补回来，占 `NET_QUOTA` = 30 个名额。
     **别只按查询词判罕见**：漏网的恰恰是换了措辞的（`gelsight`、自造系统名），
     那类词不在查询里。
  4. **摘要精排**（`rank`）：只对 ≤ `RANK_BUDGET` = 120 篇读标题+摘要，出
     score/verdict/reason/summary。**这是全部耗时所在**（实测 6 批 ≈ 97 秒，
     而前三步加起来 16 秒），改这里才对总时长有影响。
  - **补漏**（第 5 步）：仅当过线数 < `supplementTarget` 时，用 `medium` / `strict`
    各拉一次 `RESCUE_POOL_SIZE` = 200 的小池，**跳过标题筛**直接精排头部
    （`LEVEL_BUDGET`）。`maxRounds` 现在 = 补漏轮数上限（routes 默认 2），
    **不再是"主召回轮次"**。precise 模式 `rescueRounds = 0`。
  - **并发是必须的**（`mapPool` / `MODEL_CONCURRENCY` = 4）：标题筛的 11 批与精排的
     6 批都互相独立。串行实测端到端 **476 秒**，4 路并发后 **113 秒**；网关实测
     单批 ~2.8 秒、4 路并发总耗时 ~2.1 秒，所以瓶颈纯粹是等待。**新增批量模型调用
     一律走 `mapPool`，不要写 for-await 串行。**
  - **arXiv 必须重试**：`ARXIV_MAX_ATTEMPTS` = 3（`fetchArxivOne`），429/5xx/网络错误
     都重试；拉 1000 条时实测偶发 **HTTP 500** 与单次 50s+。`arxivThrottle()`
     （1200ms 模块级串行）保证不把出口 IP 打到限流。
  - **阶梯还在，但已降级为"补漏"**：`RecallLevel` / `RECALL_LADDER` /
     `arxivPhraseGroup(phrase, level)`（loose 宽式 OR / medium 实词全 AND 于 ti,abs /
     strict 短语精确匹配）与 `LEVEL_LABEL` 仍用于第 5 步。**标题保护级**沿用：
     整条论文标题当短语时（`isTitleLikePhrase`，≥5 个实词）不能 AND——标题里的自造名
     （`ViTacFormer`）只出现在一篇里，medium 级退化为 ti/abs 限定的宽松查询。
  - **诊断脚本在 `scripts/diagnostics/`**（直连真 arXiv / 网关 / S2 / OpenAlex）：
    改召回前先跑 `probe-title-screen.mjs`（大池 → 标题筛 → 对比漏网）与
    `probe-token-cost.mjs`（量 token）。回归断言在同目录 `tests/recommend.spec.ts` 的
    `the funnel: big pool → title screen → abstract rank`（poolSize/bias 路由/分批/
     跳过标题筛/保底 union/补漏）与 `coarse→fine recall ladder`（各级查询串 + 标题保护）。
  - **一轮跑空的三个坑（2026-09 修复，改召回前先看）**：
    1) `fetchPool` 的失败源集合曾按 **id** 跳过、按 **label** 记录，`'arXiv'` 永远不等于
       `'arxiv'` → 挂掉的源在每一轮、每一级补漏里被反复重试（每次都赔一次超时）。现在
       `failedSourceIds` 管跳过、`failedSources`（label）只做展示。
    2) `arxivDateRange` 的上界曾写成 `<今天>0000`，把**当天提交的论文**整批挡在「近 N 天」
       之外；现在上界是 `<今天>2359`（arXiv 的区间是闭区间）。
    3) 空结果的文案必须指向真因（`describeEmptyRound`）：池子为 0（源失败 / 时间窗太窄）
       与"模型对进入精排的候选全返回空"是两种故障，旧实现一律报「模型没有返回任何可用
       评分，请重新生成」，把用户送进一个永远不会成功的重试循环。
  - **去重表的粒度**：`seen`（「换一批」的已看过集合）只记**真正展示过**的行——旧实现按
    `RANK_LIMIT`(30) 记账，`showCount=5` 时等于静默退休 25 篇用户从没见过的论文；
    `attemptedIds` 保证补漏轮不再为同一批 `unscored` 候选二次付费。
  - **阶段边界必须显式归一（2026-09 第二批修复，都是「派生状态被再次使用」）**：
    1) **最终列表要跨轮重排**：`rank()` 只保证单批有序，`scoredById` 按到达序合并主轮与
       补漏轮，所以 `applyScoreFilter` 之前必须 `sort((a,b) => b.score - a.score)`——
       否则 95 分的补漏论文会排在 40 分的主轮行之后，并被 `showCount` 截掉。
    2) **`parseRank` 的兜底扫描必须用 `json` 切片**（不是 `raw`）：`sanitizeJsonLiterals`
       会把字符串内的裸换行变长，用 json 的下标去切 raw，会让该点之后的对象整批解析失败
       （正是「行分隔对象 + 长中文换行」这个常见组合）。
    3) **recall 是合并写**：并发 run 各持自己开始时的快照，`saveRecall` 先重读磁盘取并集，
       而且只写**本轮展示的 id**；`resetRecall` 用代际号（`recallGeneration`）让在跑 run 的
       旧快照失效——否则一次「重置已见记录」会被跑完的任务复活，用户还会一直看到已看过的
       论文（`describeEmptyRound` 的 `fetched > 0 && pooled === 0` 分支就是为这个场景写的）。
  - **下载侧的安全不变量**：`paperFileName` 净化客户端可控的 `id`、containment 检查针对
    `tmp/`（不是更宽的 `library/`）、`pdfUrl` 必须命中 `ALLOWED_DOWNLOAD_HOSTS` 的 https、
    响应体有 `MAX_PDF_BYTES` 上限。少了任何一条，这个接口就等于「替调用方抓任意 URL 并把
    任意内容写进库」。
  - **综述补漏窗真的实现了**：`typeFilter` 时补漏轮用 `Math.max(windowDays, 1095)`（M 节
    早就写了这条，代码里此前并不存在）。**arXiv 作者要全取**（`atomAuthors`）：`atomField`
    的非全局正则只会返回第一位作者，而卡片与 `bias:'classic'` 都当它是列表。
  - **候选质量三件套（2026-09 增强）**：
    1) **HF 粗筛要两个实词**：`coarseFilterPapers` 从「命中任一词」改为「至少两个**不同**
       主题词（或整条短语命中）」，只有一篇都不到两个时才退回一个词。旧门槛让 50 篇日报过
       29 篇 —— 都是靠 `learning` 这种通用词。
    2) **库内已有标记**（`core/library-match.ts`）：先用文件名里的 arXiv id（精确），再用
       `normalizeTitle` 双向包含（≥ `MIN_MATCH_TITLE`=18 字符，防噪声）；`.trash` 不算。
       host 在 `recommend()` 收尾扫一次 library（深度 ≤4、best-effort，读不了的目录跳过）
       并写进 `candidate.inLibrary`，卡片据此提供「打开库内副本」而不是重复下载。
    3) **导出**（`core/recommend-export.ts`）：Markdown / CSV / BibTeX 三种，纯字符串。
       CSV 加 BOM 并落文件（Excel 才认 UTF-8 中文），Markdown / BibTeX 走剪贴板。
  - **「不对口」是会话级、可撤销的负反馈**：`RecommendSession.dismissed`（候选 id）+
    `dismissCandidate` / `restoreDismissed`。三条规矩：**取消勾选**（否则「下载所选」仍会
    悄悄下载一篇用户刚否掉的论文）、**跨刷新保留**、**全部忽略时必须在空状态里给出恢复
    入口**（恢复按钮本来只在候选列表的底部工具行，全忽略时那一行不渲染 —— 用户会被锁在
    空列表里）。`visible` 是「结果减去 dismissed」，所有计数/导出/空状态都以它为准。
  - **下载后处理是可选的两步（2026-09 增强）**：会话级 `afterBacklog` / `afterPromote`
    → `DownloadAfter` → 下载请求的 `after`（`core/download-after.ts` 解析，只有字面
    `true` 算开）→ `RecommendJobService` 第 4 个构造参数的 `hooks.onSaved`（在 `index.ts`
    里接 `FileOpsService.promote` + `ProgressService.upsert`）。三条规矩：
    **在 emit `item` 之前执行**并把**移动后的路径**当作结果上报（否则卡片打开的是已经不存在
    的 `tmp/` 路径）；**只对新落地的文件跑**（`downloadedPath === null` 直接跳过）；
    **任何失败都不能把已下载变成失败**（服务层 catch，`index.ts` 的 hook 也逐步 try）。
    顺序固定为「先 promote 再标 backlog」，且 backlog 打在**移动后的路径**上。
  - **已读论文当检索种子（2026-09 增强）**：`core/seeds.ts` —— `selectSeeds` 只取
    **在读 / 读完**（收藏但没读过的**不算**：bookmark 不是「研究过这个方向」的证据），按
    `updatedAt` 倒序并封顶 `MAX_SEED_TITLES` = 3；`titleFromFileName` 剥掉 paper-inbox 的
    arXiv id 尾（纯 id 名保留 id，不退化成空串）；`normalizeSeedTitles` 清洗不可信输入
    （只留非空字符串、去重、超长丢弃而不是截断）。host 的 `/recommend/seeds` 直接读
    progress store（只读、零模型额度）给面板列可选项，`RecommendConfig.seedTitles` 经
    `parseRecommendRequest` **再清洗一次**后进入 `recommend()`。三条约定：
    **种子只进召回、不进 `result.phrases`**（那个数组是回显给用户看的「本次检索词」，
    一串文件名派生的标题会读成噪声）；**打分 prompt 里以「参考工作」出现**（优先互补/延伸，
    同一篇不重复推荐，并明说标题来自文件名、可能不完整）；召回侧它们是额外的子主题查询，
    因此不改动 `typeFilter` 的判定。
  - **Semantic Scholar 第三源（2026-09 增强）**：`host/semantic-scholar.ts` ——
    `paper/search`（每个短语一次，与 arXiv 同形状、同配额）加上
    `paper/{id}/recommendations`（引用图谱相似推荐，是它真正的价值）。四条约定：
    **id 优先取 arXiv id**（`externalIds.ArXiv`），只有没有 arXiv id 的才用
    `s2:<paperId>` —— 这样 funnel 去重、库内匹配、下载态都只看到同一篇论文一次；
    **key 可选**（`S2_API_KEY` → `x-api-key` 头；无 key 走公共池，实测几个请求就被 429），
    两种模式共用 1.1s 串行栅格 + 3 次退避重试；**时间窗是 `year=<起始年>-` 的硬过滤**，
    而 `typeFilter` 映射成 S2 自己的 `publicationTypes=Review`（与 arXiv 的 ti: 表达式
    不同，别硬套）；**只有 HF Daily 拿 `HF_POOL_SIZE`=40 的小配额**，arXiv / S2 这类真索引
    拿满 `poolSize`（`fetchPool` 里按 id 判，不是 `id === 'arxiv'`）。
    此外 `RecommendConfig.similarTo`（面板「找同类」从定位到的目标论文填入）让
    `recommend()` 在主池之后补入一次引用图谱相似推荐——失败只记进 `failedSources`，
    **绝不丢弃其它源已经拿到的池子**。`RecommenderCandidate.venue` / `citationCount` 只有
    S2 会提供，卡片有值时显示。下载白名单加了 `pdfs.semanticscholar.org`；白名单外来源的
    候选仍可「在线打开」，只是不能直接入库（这是有意的安全默认，别为了顺手放开任意 host）。
- **按线索查 = 「我已经知道是哪篇」的第二条入口（2026-10 新增；改这块先读）**：
  找文章的主流程假设「你不知道具体是哪篇」——需求 → 翻译扩写 → 漏斗召回 → 打分。
  但你经常**知道**：讲座上看到的标题、回复里给的 arXiv id、期刊页上的 DOI、某个作者。
  把这些塞进召回漏斗是纯粹倒退：答案在上游是逐字存在的，漏斗只能花额度重新推导一遍。
  所以有第二条入口 `core/lookup.ts`（纯逻辑）+ `host/lookup.ts`（三源适配）+
  `LookupBox.tsx`（视图）+ `POST /dsh-reader/lookup`。**全程零模型额度**。
  1. **解析是「身份严格、文本宽松」**（`parseLookupClues`）：arXiv id / DOI 一旦出现
     就是**精确锚点**（`isExactAnchor`，自证身份，可信），其余文本一律当标题候选。
     绝不从「看起来像数字」的地方编出 id/DOI。DOI 里的数字**不得**被读成 arXiv id
     （`10.1109/CVPR.2018.00347` 里的 `2018.00347` 不是 id）——这条有专门断言。
  2. **作者/年份切分只在真实引用形状下触发**：标题合法地含逗号（`Tactile Sensing:
     A Review`），所以「第一个逗号前算作者」会静默搜错论文。必须整串像
     `Authors. Title. Year` 才切。`splitAuthorList` 是**分词器不是意图判定器**
     （`Tactile Sensing, A Review` 会被它切成两段），「是不是作者列表」由
     `splitCitationLine` 判定——两者别合并。
  3. **打分绝不编造匹配**：id/DOI 命中直接 100；文本命中按
     `30 + similarity*65` 映射（一 word 重叠≈0.2 只有 43 分，精确标题 95），
     作者/年份只做**佐证**（+6/+4，反向 -6/-delta）。**标题相似度用 Jaccard 与
     containment 取大**：containment 让「副标题只在一侧」的变体不被低估，但**单词
     对多词标题的 containment 恒为 1**（`Learning` vs 5 词标题曾算出 1.0 满分），
     所以要求 ≥2 共享词，否则权重归零。
  4. **交互式重试预算是独立的**（`LOOKUP_MAX_ATTEMPTS=2`、400ms 退避）：沿用推荐
     的 3 次/1.2s 会让「三源串联全挂」等 >30 秒才报空。**429 不当抖动重试**——实测
     本机出口的 OpenAlex 免费日额度被同网段用尽后整天 429、S2 公共池分钟级 429，
     重试只是延迟 arXiv 早就能给出的答案。`arxivThrottle` 也压到 300ms（一次查询
     只发一两个请求，不是 1000 篇的池子）。
  5. **单源失败绝不吞掉其它源的答案**：每源独立 try/catch，失败只进 `failedSources`
     （**带原因**，因为代理不可见与限流在用户眼里是同一件事），arXiv 在 S2/OpenAlex
     全 429 时仍须返回结果——有专门断言钉这条。
  6. **OpenAlex 的 `pdfUrl` 永远为空**：它给的是 DOI 落地页，不是 PDF。卡片据此显示
     「该来源未提供 PDF，只能在线打开」，而不是给一个会被下载白名单拒掉的按钮。
     仍照旧做库内匹配，已有副本就「打开库内副本」。
  7. **两个入口是并列的模式切换，不是「搜索 + 多一个框」（2026-10-19 用户报「设计有点
     奇怪」后重做）**：面板顶部一排 tab（语义检索 / 按线索查），**同一时刻只渲染一个**。
     原实现把 `LookupBox` 竖着堆在会话栏 `未命名搜索 · 0 篇 / 重命名 / 新建搜索` 的
     正下方，自上而下读出来就是「这个线索查找属于上面那个搜索会话」——而它是假的：
     会话存储只属于语义检索，线索查找有自己的（现已持久化的）结果，且只有语义检索
     烧额度。所以**会话栏只在语义检索模式下出现**，切到线索查找时连同「新建搜索 /
     重命名」一起隐藏。`mode` 是**视图状态**（`useState`），不写进会话记录——parked
     会话属于语义检索，别把视图偏好塞进它们的 JSON。
     输入框下方仍**实时**显示解析结果（用的是 host 同一个解析函数）；粘贴整条参考文献
     是这个功能最快的用法，而它只有在你能看见「它被拆成了作者+标题+年份」时才可信。
     展开表单里手填的字段**覆盖**解析值，其余仍由 host 重新解析 raw——这样以后改进
     解析器不用用户重打。
  7b. **线索结果要跨关面板保留**（`dsh.reader.lookupResult`，用户确认的口径）：定位是
     「findings」不是草稿——关掉面板再打开是为了重看刚找到的那篇摘要。所以 `raw` /
     `clues` / 候选 / 来源一起落 localStorage；读取在 mount 时做一次，损坏或缺失即
     degrade 成空（绝不抛）。写失败（配额/隐私模式）只吞掉，不影响视图。
     **别把它塞进 `recommendSessions`**：那份 blob 的语义是「搜索会话」，混进一次
     定位会让会话下拉里多出一个语义为空的条目。
  7c. **提示文案里的占位符必须真的被替换**：`recommend.lookupRecognized` 曾是
     `'识别到：{clues}'`，而这个位置是直接 `t()` 后跟 chips（不经过 `fill`），于是
     用户看到的是字面的 `识别到：{clues}标题「…」`。现在文案本身就是引导语
     （`识别到` + chips），**新增带 `{…}` 的文案时要么用 `fill`，要么别带占位符**。
  8. **面板测试的选择器要按语义标记**：`recommend-panel-flow.spec.tsx` 的 `queryBox`
     曾是 `querySelector('textarea')`，新增线索输入框后它静默选错了框，**31 例连锁
     失败**且报错完全指向别处。现在按 `data-recommend-query` / `data-lookup-input`
     选。新增同类型输入框时不要再用位置选择器。
  9. **「身份」是一组 id，不是一个字符串**（`recordKeys` / `rankLookupRecords` 的
     alias 表）：一篇论文没有唯一 id——S2 拿 arXiv id 当 id、把 DOI 放在
     `externalIds.DOI`，OpenAlex 只知 DOI、根本没有 arXiv id。按单个字符串去重时
     同一篇论文必然出现两行（用户看到的就是「结果里有重复」）。而且**版本号也必须
     忽略**：arXiv 自己的 feed 给 `1805.01934v1`、S2 给 `1805.01934`。所以合并按
     「任一身分键重叠」，并**优先保留能下载的那份副本**（OpenAlex 的 `pdfUrl` 恒空）。
  10. **arXiv id 比较必须版本无关**（`stripArxivVersion`）：`id_list` 返回的 entry id
      带版本号（`1805.01934v2`），而解析出的线索是 stripped 的——直接比字符串会让
      **精确锚点算出 0 分 low**。这是端到端实跑抓到的第一个真 bug，有专门断言。
  11. **解析出的标题要去掉粘贴带来的引号**：`"Learning to See in the Dark"` 的引号是
      引用不是内容，嵌进 arXiv 的 `all:"…"` 里会破坏查询。
  12. **三源必须并发**（`Promise.all`）：串联时一个限流源挡在其它源前面，实测纯中文
      查询（每个源都注定失败）要 **34 秒**才报空；并发后 **1.25 秒**。每源超时
      `LOOKUP_TIMEOUT_MS=10s`，最坏总时长 ≈ 单源最坏时长而不是它们的和。
  13. **纯中文线索要说明原因**（`isCjkOnlyQuery` → `emptyReason:'cjk-only'`）：三个源都
      只索引英文元数据，纯中文标题**必然**零结果。给一句「请改用英文标题或填作者/id」
      是可操作提示；只显示「没查到」会让用户以为论文不存在。
  回归断言：`tests/recommend-mode-switch.spec.tsx`（4 例：默认落在语义检索 / 切到线索
  查找时会话栏**整体消失** / 切回恢复 / 两种模式各自标注是否烧额度）＋
  `tests/lookup.spec.ts`（48 例：id/DOI 提取与误判防护、引用行切分、
  中文姓名、版本号与跨 id 空间去重、相似度校准、打分与排序）与
  `tests/lookup-service.spec.ts`（23 例：URL 构造、S2/OpenAlex 响应解析、id_list
  精确取、**全源 429 仍出结果**、全失败不编造、**并发不串行**、表单覆盖、
  gate 拒绝时不发请求、404 当「无此记录」）。

  - **仍未做**：把「不对口」的措辞回传给打分（现在只做 id 级屏蔽，模型不知道用户为什么
    否掉它）；把 S2 的 `citationCount` 用进 `bias: 'classic'` 的打分提示。
- **评价索引随文件操作自动维护（R，2026-10-02 用户要求；改下载/删除必读）**：
  `正式/评价.md`（价值总表一行 + 详评一节）和 `tmp/待读清单.md`（下载待读清单）由
  `ReviewIndexService`（`src/host/review.ts`）与文件操作同步，纯逻辑在
  `src/core/review-index.ts`。四条不能破的约定：
  1. **归属靠「最近一个带索引的祖先目录」**：`正式` 与 `tmp` 即使还没有索引文件也
     按约定认领（会按模板创建），其它目录只在**已有** `评价.md` 时才认领（所以
     `正式/子库/评价.md` 这类嵌套库也支持，且不会到处乱建文件）。条目 = 该目录下
     的一个顶层子项（文章文件夹，或直接摊在目录里的 `.pdf`）。
  2. **身份是链接，不是标题**：条目写成 `[标题](./<文件夹>/)`（含空格/括号时用
     `<...>` 包住，匹配时解码百分号转义）。带链接的行只按 key 匹配，**绝不**按标题
     交叉匹配；只有**手写的无链接条目**才走标题认领——用词集合重叠
     （`titleOverlap`：重叠词 / 较短标题词数 ≥ 0.6 且共享 ≥ 4 词）而不是"包含"，
     因为文件夹名 `Aligning-Cyber-Space-Embodied-AI-Survey` 与手写行
     `Aligning Cyber Space with Embodied AI` 差在 filler 词（`with`/`survey`）上，
     包含判定必然失败。认领后**就地补链接**（行与段都改），不新开一条。
  3. **下载落地必须用 `onLanded` 钩子记**（`RecommendJobHooks`）：`after.promote`
     /`after.backlog` 都可能没开，而待读清单要的是"我下过什么还没判断"，所以不能
     挂在 `onSaved` 上；`onSaved` 里 promote 之后再 `review.retitle()` 把文件名
     派生的占位标题换成候选的**真实标题**（身份是链接，所以改标题不会换条目）。
     `downloadOne` 是普通文件写，没有别的时机。
  4. **永远不许让索引失败影响文件操作**：`FileOpsService` 的 `notify()` 吞异常并
     只打日志，`syncPaths`/`recordDownload` 自身也不抛；自动对账是**幂等**的
     （重复 promote 不产生第二条），`syncDirectory` 是给 `··· → 同步评价.md` 用的
     手动入口，返回 `{updated, added, removed}` 并展示给用户。
  另：`reconcile` 会**删掉指向已不存在条目的条目**（用户明确选的口径：删除时整节
  一并删掉），但**永不触碰无链接的手写行**；`已删除` 不保留任何归档区，所以别在
  代码里偷偷加"回收站保留评价"的逻辑。回归断言在 `tests/review-index.spec.ts`
  （纯逻辑 23 例：真实文件 fixture / 认领 / 幂等 / 增删 / 模板）与
  `tests/review.spec.ts`（服务 12 例：下载登记 / promote 转正 / 手写索引回填 /
  retitle / 回收站删除 / 游离目录报错 / 观察者抛错不影响删除）。
- **AI 生成 = host 后台任务，按槽位解耦（S，2026-10-03 用户报「提问区少了重新生成 / 提问和模版绑一起 / 关窗口就中断」后重做；改 ask 链路先读）**：
  纯逻辑 `src/core/ask-jobs.ts`，服务 `src/host/ask-jobs.ts`，客户端 `src/client/ask-runner.ts`（模块级单例，与 recommend-runner 同构）。
  1. **槽位 = owner**：`askOwnerKey` 对 ask 取 **threadId**（一个会话同一时刻只跑一轮；answerTurnId 是每轮记账，不进 key），对 single 取 kind。同槽位第二次 `start` 先 `stop` 旧任务（否则两个 run 抢写同一答案），**不同槽位完全并行**——这就是「提问和模版解耦」的机器含义。
  2. **start 立即返回，只有 stop 会 abort，断订阅绝不停任务**：`/ask/stream` 是视图不是生命周期（对照旧 `/ask`：`req.on('close') → abort`，那条路保留兼容但面板已不用）。客户端卸载/关面板/切文档都不再 abort（旧的 `!open → abortRef.abort()` 已删）。
  3. **订阅先发一帧 `text` 快照，再发增量**：没有 delta 日志要回放，迟到订户/重开面板零丢失；`askJobForStorage` 把落盘的 running 降级为 stopped（进程重启不留下永远「进行中」的任务），`capAskJobs` **永不裁掉 running**。
  4. **客户端不许自己持有生成状态**：AiSidebar 的 `loading/note/stopped/output/streamingId` 全部由 `askRunner.slot(key)` 派生；`clearRunState` 与文档切换**只清本地输入与错误**（清生成会把正在后台跑的 run 从界面上抹掉）；答案文本用 `mergeAskRun(turns, round, mintId)` 回写 turns —— **turns 是展示/持久化的真相，runner 只是传输**，`mergeAskRun` 无变化时返回同一个数组引用（否则每个 delta 触发死循环）。
  5. **summarize 走 `/summarize/start`**：host 侧从标注建请求、settle 钩子（`AskJobHooks.onSettled`，在 `src/index.ts` 接 `notes.writeSummary`）写 `<pdf>.summary.md`——文件必须在无人观看时也落地。regenerate 对它就是「再问一次」（标注可能已变）。
  6. **「追问」必须永远有路可走（2026-10-03 用户报「无法追问 / 生成按钮是暗的」）**：`canRun` 对「选段 + 提问」要求有划选文字，而重开旧会话时页面上早没有划选了 —— 按钮**哑着就变暗**，一个字都不解释。两处兜底：`lastRoundText(turns)` 给出「上一轮的原文」当来源（有实时划选仍优先划选），并在输入框上方明说「本轮沿用上一轮的原文」；真的什么都没有时给 `ai.needSelectionHint`（去划选 / 改范围），不许沉默。另一半是**重新生成**：host 里没有任务记录的会话（本功能之前的老会话、或请求被拒过的那一轮）本来无 run 可重复，现在 `lastRoundOf(turns)` 从 turns 恢复 `{answerTurnId, text, question, mode}`（**scope 标签不可恢复就不传**，让文本自己说话），`lastRunVisible = !loading && !extracting && (slot !== null || (tab === 'ask' && lastRoundOf(turns) !== null))`。两个 helper 别合并：`lastRoundOf` 取**最新一回合**（原文可能为空也要能重跑），`lastRoundText` 取**最新一段可用原文**（空的那轮不该让追问失去来源）。
  7. **前后端的线上形状必须由测试钉住**（2026-10-03 血泪）：`/ask/start` 的生成参数**嵌在 `request` 里**（它是 job 的字段，不是 cwd/pdf 的兄弟），而 `parseAskRequest` 读的是**扁平**形状（旧 `/ask` 的路由形状）。第一版 `parseAskStart` 拿整个 payload 去喂 `parseAskRequest`，于是每个字段都读成 null，**每一次生成都被 400 成 "malformed request"**——而服务单测直调 service、runner 单测打桩 fetch，两层都绕过了路由解析，谁也兜不住。新增 `tests/ask-route.spec.ts` 用「客户端真实发出的 body → 喂给 host 自己的 parser」的方式钉住契约；**新增/改名任何 job 路由字段都要在那里加一条**。
  回归断言：`tests/ask-jobs.spec.ts`（纯逻辑 11：槽位/累加/结算/落盘降级/裁剪）、`tests/ask-job-service.spec.ts`（服务 10：start 即返回 / 快照回放 / 断订户不停 / 同槽替换 / 跨槽并行 / stop / 重启降级）、`tests/ask-runner.spec.ts`（客户端 7：乐观登记 / 槽位隔离 / resume 恢复输出与重跑参数 / stop）、`tests/ask-route.spec.ts`（契约 7：客户端 body → host parser）、`tests/chat-history.spec.ts` 的 `mergeAskRun`（4）。
- **新增 host 路由/服务一律走 workspace-gated `/dsh-reader/*` + loopback 门禁**，
  参照 `src/host/routes.ts` 既有模式；client 新 API 加在 `ReaderApi`。涉及
  localStorage 跨生命周期状态参考 `ai-chat-persist` 纯函数+测试；行为变化必须带
  单测。