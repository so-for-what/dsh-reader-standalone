# PORTING.md — 把 DSH 的阅读板块做到 `dsh-reader` 的水准

> 这份文档面向**另一台机器上的 agent**。它假设你手上有：
> - 一台跑 `dsh web` 的机器；
> - 一个「比较朴素」的阅读板块（能列文件、能看 PDF，但远没有下面第 4 节那么多能力）；
> - 以及（如果走路线 A）这份 `dsh-reader` 仓库的完整拷贝。
>
> 文档里所有数字都是从 `dsh-reader` 的真实实现与真实外部服务上实测出来的，**不是估计值**。
> 第 5 节的坑清单是这份文档里最值钱的部分——每一条都对应一个已经踩过、并留下回归测试的 bug。

---

## 0. 先选路线（不要跳过这节）

### 路线 A：直接采用 `dsh-reader`（**强烈推荐**）

`dsh-reader` 是一个标准 DSH profile bundle，形态是 **link 型依赖**：

```jsonc
// ~/.dsh/profiles/web/package.json
"dependencies": {
  "@linxin666/dsh-client-ui-reader": "link:<绝对路径>/dsh-reader"
},
"dsh": {
  "profile": {
    "bundles": [ "@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "@linxin666/dsh-client-ui-reader", "...其它" ]
  }
}
```

装载步骤：

```sh
# 1) 把整个 dsh-reader 目录拷到目标机（注意：必须连 node_modules 一起，见下）
# 2) 注册为 web profile 的 bundle
dsh plugin --profile web add link:<目标路径>/dsh-reader
# 3) 重启 dsh web
```

如果那台机器的 dsh 版本没有 `dsh plugin` 子命令，手工等价操作是：
编辑 `~/.dsh/profiles/web/package.json`，在 `dependencies` 加一行 `link:`，
并把包名加进 `dsh.profile.bundles`，然后在该 profile 目录跑一次 `pnpm install`，最后重启。

**已经确认过的搬迁要点（踩过就不必再踩）：**

| 事项 | 结论 |
| --- | --- |
| host 半区是否自包含 | **否**。`lib/index.js` 里 `pdf-lib` 与 `@deepseek-ai/dsh-llm` 是**外部依赖**，不内联。目标目录必须有 `node_modules`，只拷 `lib/` 会启动失败。 |
| client 半区是否自包含 | **是**。`lib/client.js` 约 2.4 MB，`pdfjs-dist` / `katex` / `markdown-it` 都已打进 bundle。 |
| 需要重新构建吗 | **不需要**。`lib/` 是仓库内产物，随目录一起拷即可。 |
| 那边的标准 `pnpm build` | **会失败**，这是已知问题：`tsdown.config.ts` 引用的 `../../shared/tsdown.client.ts` 预设不存在于独立布局。用仓库自带的 `node scripts/build-plugin.mjs`（见第 6 节）。 |
| 运行时要求 | Node `^22.19.0 \|\| >=24`；目标机也要是 `dsh web`（client 半区 inject 了 `@deepseek-ai/dsh-client-runtime` 与 `@deepseek-ai/dsh-client-locale`，`0.1.0-rc.6`）。 |
| 机器相关路径 | **已全部运行时推导**——这插件整体迁过一次机器，WSL 遗留的 `/mnt/c/Users/<old-user>/...` 死路径那一课已经修在 `src/host/institutional.ts` 里。搬过去不会再踩。 |
| 存储位置 | 全部按 workspace 哈希隔离在 `~/.dsh/storages/dsh-reader/`，不会和别的机器/工作区串。 |

### 路线 B：把能力移植进你现有的朴素实现

那么从第 1 节开始读，**按第 1–3 节把架构对齐，再按第 4 节逐项补功能，第 5 节每补一项就对照一遍**。
不要试图重写 host 半区——它是 46 条路由、20k 行里最扎实的部分，直接复用即可；
真正需要适配的通常只有 client 半区（DOM 注入点、UI slot、状态管理）。

---

## 1. 不可协商的架构约定

这六条决定了后面所有代码长什么样。先对齐，否则后面全是重构。

1. **双半区（dual-face）插件**。一个 npm 包同时提供：
   - **host 半区**（`exports["."]` → `lib/index.js`）：跑在 Node 主进程，负责所有文件 IO、网络、模型调用；
   - **client 半区**（`exports["./client"]` → `lib/client.js`）：跑在浏览器，负责 UI。
   浏览器半区**不许直接碰 fs**，一切经 host 的 HTTP 路由。

2. **所有 IO 走 `/dsh-reader/*` 路由**。当前共 **42 条唯一路由（46 个分支）**（清单见第 3.4 节）。新增能力一律加路由，不要开旁路。

3. **workspace gate 是安全边界**。每个 host 服务在动手前先 `await gate(cwd)`，拿到 `canonical` 根；
   所有路径都要 `isPathInside(libDir, target)` 校验。**只允许操作当前 workspace 的 `library/` 子目录**。

4. **机器相关路径运行时推导，禁止硬编码**。环境变量 → Windows shell-folder 注册表 → `$HOME` 这条链。
   按声明平台取路径时用 `path.win32` / `path.posix`，不要用本进程的 `path.join`。
   同理：CDP/本地服务端点写 `127.0.0.1` 而不是 `localhost`（Windows 上 Node 可能先解析到 `::1`，
   而服务只绑 IPv4，表现为神秘的 `ECONNREFUSED`）。

5. **派生名字必须消毒**。`library/` 可能来自 Linux/WSL，文件名/标题里可能有 Windows 非法字符
   （`:` `?` 等）或结尾点号。凡是**派生**出来的新名字（tmp → 正式目录的 promote、下载落盘等）
   都要过 `safeFolderName()`。

6. **host 出网必须能诊断**。Node 的 `fetch` **不走** Windows 系统代理，所以"浏览器能上网、
   插件所有外网请求 `fetch failed`、而 `localhost:4000` 正常"是预期故障模式。
   所有外网 fetch 的 catch 一律走 `describeFetchError()`，**不要直接回 `error.message`**。

---

## 2. 模块地图（照这个分层照抄）

```
src/
├── core/      纯逻辑，无 IO、无 DOM、无框架依赖 —— 必须可单测
│   ├── types.ts        所有跨半区共享的类型（请求/响应/配置/结果）
│   ├── chat-history.ts AI 对话线程模型（带 id、按文档分组、折叠而非丢弃）
│   ├── citations.ts    引用图谱：建边 + 圆周布局
│   ├── glossary.ts     术语表：归一化 key + 匹配规则
│   ├── knowledge.ts    已读论文笔记的分组与聚合
│   ├── readtime.ts     阅读时长状态机（计入/切换/重置全靠显式 now 参数）
│   ├── references.ts   参考文献解析 + BibTeX + normalizeTitle
│   └── table.ts        Markdown 表格解析 + CSV 转换
│
├── host/      Node 侧：文件、网络、模型、持久化
│   ├── routes.ts       42 条唯一路由的唯一入口（先写这里再加服务）
│   ├── gate.ts         workspace gate
│   ├── library.ts      目录树列举
│   ├── files.ts        移动/复制/删除/回收站/promote/expunge
│   ├── annotate.ts     标注写回 PDF（pdf-lib 原子写）
│   ├── notes.ts / progress.ts / readtime.ts / chats.ts / glossary.ts
│   ├── text.ts / outline.ts / search.ts / ocr.ts / references.ts / citations.ts / cited-by.ts
│   ├── knowledge.ts    知识库聚合
│   ├── llm.ts          模型调用 + 重试 + 模板
│   ├── recommend.ts    找文章漏斗（第 5 节 6–12 条几乎都在这）
│   ├── net.ts          describeFetchError 等出网诊断
│   └── institutional.ts 机构库下载（stagingDir / userDownloadsDirs 等机器相关路径）
│
└── client/    浏览器侧：UI
    ├── index.ts / mount.tsx / sidebar-entry.ts  ← 注入点
    ├── store.ts      极简 createState + useSyncExternalStore
    ├── api.ts        ReaderApi：所有 host 路由的类型化封装
    ├── locales.ts    双语文案（host 只发结构化数据，文案在客户端）
    ├── components/   25 个组件（见第 4 节）
    ├── ascii-math.ts / markdown-core.ts         公式与 Markdown 渲染
    └── ai-chat-persist.ts / recommend-sessions.ts / reading-time.ts  持久化与纯逻辑
```

**硬规则**：能放进 `core/` 的逻辑一律放 `core/`。`dsh-reader` 里每一个真正的坑
（对话归属、阅读时长口径、引用匹配、表格解析）都有一个纯函数 + 一份测试顶着，这是它能被安全改动的原因。

---

## 3. 接口契约

### 3.1 `package.json` 的 `dsh` 字段

```jsonc
{
  "main": "lib/index.js",
  "exports": {
    ".":        { "default": "./lib/index.js" },      // host 半区
    "./client": { "default": "./lib/client.js" },     // client 半区
    "./src/*":  "./src/*",                            // 便于调试
    "./package.json": "./package.json"
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "inject": ["@deepseek-ai/dsh-client-runtime", "@deepseek-ai/dsh-client-locale"],
      "platform": "web"
    }
  }
}
```

### 3.2 `cordis.patch.yml`

```yaml
- insert:
    - id: ui-dsh-reader
      name: '@linxin666/dsh-client-ui-reader'
```

一行即可：node 半区按包名跑在 host 进程，`dsh.client` 声明让浏览器半区
在 `/plugins/ui-dsh-reader/client.js` 被加载。

### 3.3 注入点

host 半区 `apply()` 的 inject 是 `[webServer, workspaceRegistry, systemPrompt, llm]` ——
分别用到：注册路由、拿 workspace 列表、把插件能力写进系统提示、调用模型。
client 半区 inject 是 `[sessions, locale]` —— 挂侧边栏入口、注册文案。

**如果你的机器上注入点的名字/形状不同，这是最需要适配的地方**，其余大部分可以照搬。

### 3.4 路由清单（42 条唯一路径，不含重复分支）

```
文件与树      /list  /file  /pdf-worker  /move  /copy  /remove  /promote  /expunge  /write  /export  /update
标注          /annotations  /annotate  /unannotate
文本与结构    /text  /outline-auto  /search
模型          /models  /ask  /summarize
进度与时长    /progress  /readtime
引用          /references  /references/download  /citations  /cited-by  /cited-by/online
知识库        /kb  /kb/generate  /kb/ask
术语表        /glossary  /glossary/remove
对话          /chats  /chats/rename  /chats/remove
OCR           /ocr
找文章        /recommend  /recommend/locate  /recommend/analyze  /recommend/download
机构库        /institutional/prepare  /institutional/collect
```

### 3.5 响应形状

统一 `{ ok: true, data }` / `{ ok: false, error: { code, message } }`。
`/recommend` 与 `/ask` 用 **SSE**（`event: progress` / `event: note` / `event: result` / `event: error`），
因为这两条链路慢到必须让用户看见进度。

---

## 4. 功能清单与验收标准

按依赖顺序推进。**每一项都要有独立验收，不要一次做完再试。**

### P0 · 阅读器骨架（一个 prompt 能做得不错）

| 能力 | 验收 |
| --- | --- |
| 侧边栏「阅读」入口 | 点开后是一个中置浮层，不破坏原有布局 |
| 目录树 | 列出当前 workspace `library/` 下的 pdf/md；行内 ⋯ 菜单支持移动/复制/删除；删除进库内 `.trash`，回收站里可彻底删除 |
| PDF 连续滚动渲染 | pdf.js，多页连续滚动，无白屏抖动 |
| 大纲/目录跳转 | 有书签用书签；**没有书签的 PDF 按字号自动提取章节标题**（`/outline-auto`） |
| 阅读进度 | 记住上次读到的页码，再次打开自动跳回；按 workspace 隔离持久化 |

### P1 · 标注闭环（开始踩坑，见第 5.1 节）

| 能力 | 验收 |
| --- | --- |
| 跨页划选 | 一次划选跨两页时，**每页各写一条标记**（不是只写起始页） |
| 高亮/划线 | 就地写入 **PDF 文件本身**（不是 sidecar），原子写 |
| 撤销删除 | 能删掉已有标注 |
| 导出 | 一键导出 `xxx.pdf.annotations.md` |

### P2 · AI 侧边栏

| 能力 | 验收 |
| --- | --- |
| 划词/整段/全文 → 翻译/解读/提问 | 流式输出；**网关偶发空响应时不能停在"生成中"**（第 5.2 节） |
| 8 个归纳模板 | 背景/动机/进展/原理方法/实验/贡献/局限/启发，可针对选段/当前页/页码范围/全文 |
| 公式渲染 | Markdown + `markdown-it-texmath` + KaTeX；模型输出的 ASCII 手写公式要转写（第 5.9 节） |
| 对话持久化 | 按文档分组、**一篇可并存多条会话线**；切文档不串线（第 5.3 节） |
| 思考强度 | 按所选模型的 `reasoning.efforts` 动态出现选择器 |

### P3 · 找文章（第 5.6–5.12 节全部适用，**先读完那几节再动手**）

| 能力 | 验收 |
| --- | --- |
| 宽口漏斗召回 | 池 → 标题筛 → 保底 → 摘要精排；面板显示 `候选池 N 篇 → 标题初筛留 M 篇 → 展示 K 篇` |
| 时间窗 | 硬过滤，且**仍按相关度排序**（第 5.8 节） |
| 候选卡 | 每张自带 评分 + verdict + 契合度理由 + 中文简介 |
| 勾选后下载 | 落到 `library/tmp/`，命名 `<短标题>-<arxiv-id>.pdf` |
| 多会话暂存 | 可同时停放多份搜索，切换不丢配置与结果 |

### P4 · 其余（纯工程量，按需取）

多论文对比视图（2~4 篇并排同步翻页 + 维度表）、参考文献管线、引用/被引图谱、
读后知识库、术语表、表格提取（vision 模型 → GFM 表格 → MD + CSV）、
待读队列、阅读统计（天/周/月/年/累计）、跨库内容搜索、`.md` 渲染与就地编辑、
区域识别（框选扫描件/公式 → LaTeX/Markdown）。

---

## 5. 血泪坑清单 —— **每一项都已经花过一次代价，别重新踩**

### 5.1 PDF 标注写回

- **不要用 sidecar 存标注**。用户要的是"标注在 PDF 里"，写回原文件（pdf-lib，**原子写**，不做备份）。
- **跨页划选必须每页写一条**，只写起始页会导致后半段高亮消失。
- 坐标换算是 viewport 相关的：pdf.js 的 `viewport` 随缩放/旋转变化，划选捕获与渲染必须用**同一个 viewport**。
- 扫描件（无文本层）不支持划词/检索/标注——这是能力边界，要在 UI 上说清楚，而不是静默失败。

### 5.2 模型调用"停在生成中"

`ctx.llm.stream` **自身没有重试**。宿主壳里的对话有 `retryPolicy`，插件里的一次都没有，
于是网关偶发的 `503 Authentication timed out` / idle-timeout 断连 / 空响应
在插件里就是永久转圈。三层防线缺一不可：

1. **host 重试**：仅在**尚未吐过任何正文**时重试（最多 3 次，退避 800ms/2000ms），
   并设总时窗上限（4 min，防止把 5min 的 idle-timeout 放大三倍）。
   **已吐字后绝不重试**——否则会把前半段答案再吐一遍。
2. **空响应也算失败**（流正常结束但零文本）并重试。
3. **客户端**：回答为空且仍在流式时显示"已等待 N 秒"；流正常结束但一个字都没收到时，
   给出可操作的报错，而不是留一个空气泡。

### 5.3 对话"串线"（最易错的一处）

现象：在文档 A 提问，切到文档 B，A 的对话被写成 B 的对话。
根因：保存逻辑从"当前选中的文档"推断归属，而切换文档时同一批次渲染里旧 turns 还没清空。

正确做法：为 turns 维护一个显式的 `{ key, id, thread }` 归属对象，
**只在 turns 产生处认领**（恢复成功、新建线、切换线、提交新一轮），
保存时**绝不**从当前选中项推断；切换文档前先把旧线落回**它自己的**槽位。

另外：**host 写入必须防抖**（流式每个 chunk 都改 turns，逐 chunk 写会打成写风暴）；
删除线程前先 `clearTimeout`，否则旧线程会在删除后写回，把对话"复活"。

### 5.4 打分批次绝不能"编分"

网关偶发**空响应**时，如果代码把空字符串当正常结果，解析出 0 条，
再兜底"编"一个 `score = 50 - i`——这些假分**还高于真实分数**，
于是被排到最前面，用户看到一屏"有分数、没有任何解释"的假推荐。

正确做法：解析为 0 条 → 用**同一 prompt 重打一次这一批** → 仍为 0 条则给该批标
`unscored: true` + `score: 0`（**不是编分**），合并时跳过 unscored，并在 UI 上红字告警；
全部批次都没分时**直接抛错**，提示"重新生成"。

### 5.5 分批下标必须每批从 0 开始

把候选按**绝对下标**编号进 prompt、再用绝对下标匹配，是错的：
**模型无视 prompt 编号、每批都从 0 重新数**（真实网关实测：同一批候选，
prompt 写 `0..19` 或 `20..39`，回复都是 `i=0..19`）。
结果只有第一批能对上，第二批往后全部匹配失败。

正确做法：prompt 每批 `0..n-1` 编号；匹配时**按批判定**（相对回复优先；
只有整批都不落在 `[0,n)` 且落在 `[base,base+n)` 时才按绝对读，
避免半匹配的回复把两篇论文的评分对调）。

### 5.6 召回：宽式 OR + 时间倒序 = 噪声源（"不对口"的根因）

老做法：把 `all:"你的短语"` 和它的高频词用 `OR` 连起来，按 `submittedDate` 倒序取最新 N 条。
**OR 里只要有一个大词，精确短语就完全不起约束**。实测 `tactile representation learning`
命中 **71358 篇**，时间倒序返回的是 *3D Gaussian Splatting 压缩*、*多模态情感分析* 这类。

**正确做法：永远按 `sortBy=relevance` 排。** 同一需求按相关度排的前 10 条 10/10 对口。

### 5.7 只取前 30 等于扔掉 97%

实测：`visuotactile world model` 的相关度排序**前 1000 条里 97% 标题就含主题词**——
arXiv 的相关度排序本身就已经完成了粗筛。只取前 30，是把已经排好序的结果扔掉 97%。

**正确做法：宽口漏斗**
1. **拉大池**（零模型成本）：`loose` 查询 + `sortBy=relevance`，一次抓 1000 条。
   实测 **998 篇 / 4.1 秒 / 2.5 MB，一次 HTTP 调用**。这一步不花模型额度，
   **不要为了"省时间"把池子调小，它不花时间**。
2. **标题初筛**（廉价）：模型**只读标题**，每批 100 条，每批挑至多 K 条。
   实测 1000 条 = 11 批 ≈ **10 秒**，prompt ≈ 27k / completion ≈ 1.2k，比读摘要省约 10 倍。
3. **本地保底**：见 5.11。
4. **摘要精排**：只对筛剩的 ≤120 篇读标题+摘要，出评分/理由/简介。
   **这是全部耗时所在**（实测 6 批 ≈ 97 秒，前三步加起来 16 秒）。

### 5.8 时间窗必须是服务端硬过滤，且与相关度共存

面板写着「时间窗」，就必须名副其实。实测 `submittedDate:[…]` 范围**可以和
`sortBy=relevance` 共存**：

```
不限      → total=17077，头部 = Compact Visuotactile World Models / TacForeSight / Tactile-WAM
近 90 天  → total= 1492，头部 = Compact Visuotactile World Models / TACO / FeelWorld   ← 对口结果不变
近 90 天 + 时间倒序 → AD-WM / Rolling-WAM / TrackEverything                              ← 全是噪声
```

要点：
- 把范围 **AND 进查询**（`... AND submittedDate:[YYYYMMDDHHMM TO YYYYMMDDHHMM]`），
  **不要客户端过滤**——那会先按时间倒序拉一批、再把 `max_results` 浪费在窗口外的论文上。
- **不要做"窗口小就自动放宽"**——那会让「近 7 天」悄悄变回「不限」。
  只有窗口内**一篇都没有**时才放宽一次，并在进度里明说。
- 实测拉回论文的日期区间：近 90 天 = 06-29~09-23、近 7 天 = 09-20~09-24，**越界 0 篇**。

### 5.9 Markdown 公式与 ASCII 转写

模型偶尔会输出 ASCII 手写公式（`x̂m k,j`、`σm k,j`、`a^2`、`x_1`）。
在渲染前跑一次**保守**的转写，把它变成 `$...$` KaTeX：
只处理不含 CJK 且命中强数学信号（希腊字母 / 音标前缀 `ˆ~¯` / 上下标 / 数学符号 / 逗号索引式）
的连续片段；**代码块、链接、已有 `$...$`、纯文本散文一律不动**。
同时从 prompt 侧要求模型直接输出标准 LaTeX，减少源头。

### 5.10 并发是必须的，不是优化

标题筛的 11 批与精排的 6 批互相独立。**串行实测端到端 476 秒，4 路并发后 113 秒**；
网关实测单批 ~2.8 秒、4 路并发总耗时 ~2.1 秒——瓶颈纯粹是等待。

**新增批量模型调用一律走有界并发（`mapPool` 之类），不要写 `for await` 串行。**
并发度建议 4（实测网关能从容吸收）。

### 5.11 标题筛会漏网 → 必须有本地保底

实测 500 条池子里，模型漏掉了 *Visuotactile Affordances for Cloth Manipulation*、
*Tac2Real* 这种明显相关的。**纯信模型会整片丢掉子方向。**

正确做法：凡是标题命中**"本池罕见词"**的候选，即使模型没选也补回来（留 30 个名额）。
罕见表按**本池频率**判（出现在 < 10% 的标题里），两个来源缺一不可：
- 查询实词（子串匹配，这样 `tactile` 也能覆盖 `visuotactile`）；
- **池内自行统计的低频 token**——漏网的恰恰是换了措辞的（`gelsight`、自造系统名），
  **那类词根本不在查询里**，只按查询词判罕见等于没做。

### 5.12 整条论文标题当短语时不能做实词 AND

从参考文献「加入找文章」或「相似文献」时，检索词是**一整条论文标题**。
标题里的自造名（`ViTacFormer`、`RETRO`）只出现在一篇里，**AND 后实测 0-1 篇**。

正确做法：识别"标题型短语"（≥5 个实词），其收窄级退化为
`(ti:"标题" OR abs:"标题" OR ti:w OR abs:w …)`——实测能返回目标论文 + 同主题邻居。

### 5.13 文献类型词是 AND 过滤，不是主题词

`survey / review / overview / tutorial / 综述 / 回顾` 描述的是**文献类型**。
把它们和主题词一起 `OR`，等于「主题 或 任意含 survey 的论文」，实测**召回炸成 10035 篇**。

正确做法：识别后从主题 OR 组里剔除 → 变成 `(ti:survey OR ti:review OR …)`
并 **AND 到每一条主题查询上**。同一组检索词实测从 10035 降到 **18 篇纯综述**。
另外：survey 天然回溯，时间窗要相应放宽；且要告诉打分模型「非综述 score ≤ 40」。

### 5.14 外部 API 的工程细节

- **arXiv 拉大批量必须重试**：拉 1000 条时实测偶发 **HTTP 500** 与单次 50s+。
  建议 3 次重试，429/5xx/网络错误都重试。
- **必须节流**：arXiv 按出口 IP 限流，共享校园/代理出口很容易 429。建议模块级串行 + ~1.2s 间隔。
- **失败要按"路"隔离**：一路 fetch 失败不该退掉整个数据源。
- **别用 OpenAlex 做相关性检索**（实测返回 1995 年猴脑皮层、"5G Tactile Internet"）。
  Semantic Scholar 的相关性检索与 `recommendations/v1/papers/forpaper/{id}` 相似推荐实测质量最好
  （以真实论文为种子返回 8 篇全部高度对口），但公共池限速狠（实测 429），
  建议"有 `S2_API_KEY` 则优先、无则公共池"。

### 5.15 渲染进程与 host 进程的网络环境不同

浏览器能上网 ≠ host 能上网。原因见第 1 节第 6 条。
排查顺序：`describeFetchError()` 的输出 → 本机代理是否在跑 → `NODE_USE_ENV_PROXY` / `HTTPS_PROXY`
是否进了 host 进程的环境。

---

## 6. 构建、测试与验证

### 6.1 独立构建（标准 `pnpm build` 在本仓库布局下是坏的）

```sh
node scripts/build-plugin.mjs      # 重建 lib/index.js（host）与 lib/client.js（client）
node scripts/verify-bundles.mjs    # 无浏览器冒烟：模拟 window.__ModuleLoader__ 物化 client factory
```

`verify-bundles.mjs` 的四个 ✓ 是本项目的最小验收信号：
host 导出 `apply` + 正确 inject、client 注册 id/factory、client factory 导出正确 inject、CSS 已注入。

### 6.2 生产模式下必须重启

`dsh web` 在**进程启动时**就把 client bundle 与 host 代码读进内存。
改完插件**只刷新页面不够**，必须重启 `dsh web`。

### 6.3 测试分层（这是这份实现能被安全改动的原因）

- **纯逻辑层**（`core/` + 各 client 的 `*-sessions.ts` / `*-persist.ts` / `*-dimensions.ts`）：
  必须有不依赖 DOM/网络的单测。
- **host 服务层**：桩掉 `sources` / `llm` / `fetch`，断言"发出去了什么、合并成了什么"。
- **组件流程层**：jsdom 挂载，打桩 fetch，断言渲染/展开/勾选/切换文档不串线。
  ⚠️ jsdom 挂载 harness **必须用 holder 对象 + getter 暴露最新 render**；
  返回局部变量快照会静默读到首帧空状态，让测试假装通过。
- **真实外部服务 e2e**：只留少量（如拉真 arXiv），且**网络不可达/被限流时要 skip 而不是 fail**。

### 6.4 真实服务探针（改外部检索前先跑）

`scripts/diagnostics/` 下有一组直连真实 arXiv / 网关 / Semantic Scholar 的脚本，
用来回答"某条查询到底返回了什么"，而不是靠猜。**改召回策略前先跑一遍**，
这是第 5.6–5.12 节所有结论的来源。

---

## 7. 推荐的推进顺序（给 agent 的执行建议）

1. **先跑通装载**：哪怕什么都不改，先确认那台机器能加载一个自定义 host+client bundle，
   `verify-bundles.mjs` 四个 ✓。**这一步不通，后面全是白做。**
2. **对齐注入点**：host 的 `apply()` inject、client 的侧边栏注入点。这是最需要适配的地方。
3. **复用 host 半区**：42 条路由 + 所有服务基本可以整体照搬，只改路径推导与 gate 接口。
4. **按 P0 → P1 → P2 → P3 补 client**，每完成一项就对照第 5 节自查一遍。
5. **每补一项能力就补一份测试**。这不是形式——第 5 节里至少 5 条坑是靠回归断言才没复发的。

**最后一条建议**：如果你只是想让那台机器达到本机的水准，
**优先走路线 A（直接采用）**，把精力花在适配注入点上，而不是重写。
这份文档第 1–3 节仍然值得读——迁移/升级时你会需要它。
