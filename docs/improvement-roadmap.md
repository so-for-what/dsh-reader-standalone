# 阅读板块改进路线图（2026-10-26 全面检查产物）

一次对阅读板块（dsh-reader）的全面检查。已修复项见本文末；未做项在此登记，
供后续按需实施。每项注明动机、涉及文件与风险。

## 已完成（本次检查后落地）

| 项 | 内容 | 位置 |
|---|---|---|
| 幽灵进度记录 | 文件被移动/删除时，progress/readtime 记录随之迁移/清除；遗留 25 条已一次性清理 | `src/host/progress.ts`、`src/host/readtime.ts`（`observer()` + `reconcile()`）、`src/host/services.ts` 装配 |
| 原子化 JSON 写入 | progress/readtime/glossary/chats 统一走 `atomic.ts`（临时文件 + rename + 每文件串行链） | `src/host/atomic.ts` |
| 覆盖确认 | 对比保存、知识库生成在覆盖同名文件前弹确认 | `ComparePanel.tsx`、`KnowledgePanel.tsx`、locales |
| 统计口径 | 「近 7/30 天读过」改按真实阅读时长（readtime）而非 progress 写时间 | `src/client/stats.ts`（`recentByReadtime`）、`StatsPanel.tsx` |

## P2 — 功能面扩展（中工作量）

### 1. MCP 工具面补齐

现状 12 个工具，只读不写批注、不查时长、不管后台任务。对照「任何 agent host 可挂载」的
承诺有缺口。建议新增：

- `reader_annotate` / `reader_remove_annotation`（暴露 `AnnotateService`，参数与 HTTP
  路由一致：rect 用 PDF 用户空间坐标）
- `reader_readtime`（天/周/月聚合，供 agent 日报引用）
- `reader_kb_generate` / `reader_kb_ask`
- `reader_jobs`（ask-jobs / recommend-jobs 状态，agent 可追踪后台烧额度的任务）

位置：`src/mcp/index.ts`（12 个工具的注册处），host 能力已全在 `ReaderServices` 里。
风险：低（纯新增工具）；需同步 `docs/DEPLOY.md` 的工具表。

### 2. 划词复制引用 / 参考文献格式化输出

- 划词工具栏加「复制原文 + 出处」（`“quote” (作者, 年, 标题) [页码]`）。
- 参考文献面板除 BibTeX 外加 GB/T 7714 中文引用格式（本地生成，无需 API）。
- 顺手把参考文献面板的「复制」按钮也加上注释格式选项。

位置：`PdfStage.tsx` 划词工具条、`ReferencesPanel.tsx`、`src/core/references.ts`（格式
生成放 core，配测试）。
风险：低。BibTeX 已在 core 里，格式族扩展是纯函数。

### 3. 存储管理面板

`~/.dsh/storages/dsh-reader/` 现有 585 个 JSON、8.2 MB，大量历史 workspace 碎片。
建议在统计面板或顶栏加「存储」区：

- 按 workspace 聚合文件数与字节数；
- 列出当前活跃 workspace（含独立 UI 用过的 roots）之外的历史目录，支持一键清理；
- 显示搜索索引大小（当前 workspace 的索引文件本身就是最大的单项）。

位置：新增 host 路由 `/dsh-reader/storage` + 面板小工具。host 已有
`defaultReaderStorageDir()`。
风险：中。**删除操作必须只允许选中的历史目录、且默认移到备份而非直接删**；
写进 UI 前先让用户确认语义。

### 4. 标注写回前可选备份

README 明说 "no backup by design"，但 pdf-lib 重写会归一化 PDF 格式。建议：

- 默认关；面板开关打开后，每次写标注前把原文件复制为同目录
  `.<name>.pre-annot.bak`（或 library/.trash 外的独立备份目录），保留最近一份。
- 不建版本链（磁盘开销与复杂度不成比例）。

位置：`src/host/annotate.ts` 的 `add/update/remove` 写前钩子 + `ProgressService` 风格的
per-workspace 开关（存 `progress-<hash>.json` 或独立小文件）。
风险：低（默认关），但「备份放哪、何时清理」要先和用户确认。

## P3 — 打磨项（低工作量）

### 5. 全文归纳截断提示

`LlmService` 的 `budgetText` 对超长全文取头尾。超窗时应在请求里告知模型并在 UI 提示
「全文过长，已截取前 X + 后 Y」。位置：`src/host/llm.ts`（budgetText 旁路返回
truncated 标志，已有返回值可扩展）、`AiSidebar.tsx`。
风险：低。

### 6. 下划线颜色可选

高亮有 4 色可选，下划线固定红。把 `KIND_COLOR` 的选择器同样应用到 underline。
位置：`PdfStage.tsx`（`HIGHLIGHT_COLORS` 与 `mark()`）、`src/host/annotate.ts`
（已支持任意颜色，host 侧无需改）。
风险：低。

### 7. 行内菜单高频操作前置

「标记读完 / 收藏 / 待读」目前都在行内 ⋯ 二级菜单。把三个状态角标做成可点击直接
切换（树行内已有角标展示），菜单保留全量操作。
位置：`LibraryTree.tsx`。
风险：低。

### 8. 统计面板引导「还没用过的重量级功能」

`library/对比/`、`library/知识库/` 尚不存在的 workspace 里，统计面板显示引导入口
（「生成一份对比表」「生成知识库」一键跳到对应面板）。
位置：`StatsPanel.tsx`（已有 collectLibraryFiles 结果，判断目录存在即可）。
风险：低。

## 明确的非目标（不做）

- 真向量检索：科大网关无 embedding 模型；现有「字符向量 + 可选 AI 精排」已是该约束下
  的合理实现，不值得为此引入外部 embedding 依赖。
- PDF 标注写回改 sidecar：单文件自包含是设计决定（可撤销删除 + 可导出），sidecar 会
  引入同步与分发复杂度。
- 阅读时长改服务端计时：浏览器端「主动可见」口径是用户确认过的；服务端无法感知窗口
  焦点，只会更不准。

## 检查基准（本次全绿）

- `pnpm test`：75 文件 / 1134 例全部通过
- `pnpm typecheck`：5 个 program 干净
- `pnpm build` + `build:web` + `verify:bundles`：四 bundle 与独立 UI 产物已对齐
- 独立服务 `dsh-reader.service` 已重启验证 HTTP 200
