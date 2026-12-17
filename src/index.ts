/**
 * dsh-reader — host half: the workspace-gated library filesystem service and
 * the /dsh-reader/* HTTP routes on the shared webserver, plus a system-prompt
 * announcement so every agent knows the reader exists and how to cooperate
 * with its sidecar note files.
 *
 * The browser half (exports "./client") is served by client-modules from this
 * package's dsh.client declaration.
 * @module dsh-reader
 */

import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-workspace'
import type {} from '@deepseek-ai/dsh-llm'
import { createWorkspaceGate } from './adapter-dsh/gate.ts'
import { createDshLlmChannel } from './adapter-dsh/llm-channel.ts'
import { readerUpstreamFromEnv, registerReaderRoutes } from './adapter-dsh/routes.ts'
import { announceSettledRun } from './host/notify.ts'
import { createReaderServices } from './host/services.ts'
import { defaultReaderStorageDir } from './host/storage-dir.ts'

/** Required services: the route registry, the workspace registry, the prompt band, and the LLM runtime. */
export const inject = ['webServer', 'workspaceRegistry', 'systemPrompt', 'llm']

/** Order of the announcement section within the tool-guidance band. */
const SECTION_ORDER = 220

/** Model-facing announcement: plugin presence, capabilities, and limits. */
export const READER_GUIDANCE = '本机已安装 dsh-reader 插件（DSH Web GUI 阅读器）：侧边栏「阅读」入口打开当前会话 workspace 的 library/ 子目录。能力：浏览目录树（行内 ⋯ 菜单支持移动/复制/删除，删除进库内 .trash 回收站、回收站内可彻底删除）；用 pdf.js 连续滚动渲染多页 PDF，支持跨页划选文本后就地高亮/划线/批量添加批注（直接写入 PDF 文件本身，可撤销删除，跨页划选每页各写一条标记）；跨库内容搜索：在侧边栏树顶部输入一句描述或几个关键词，即可按「大意/内容」检索整个 library 下的全部库（PDF 全文 + markdown 笔记，惰性增量建索引缓存到 ~/.dsh/storages/dsh-reader/），混合关键词命中 + 字符向量近似排序，可选 AI 语义层（每篇生成检索要点一次 + 查询时精排，消耗模型额度，可关闭），命中结果可一键打开并跳转到对应页；单篇 PDF 内全文检索关键词，结果逐条跳转并就地高亮命中词，支持上一个/下一个；PDF 大纲/目录跳转（无书签的 PDF 会按字号自动提取章节标题）；阅读进度与收藏：每篇（pdf/md）有 未读/在读/读完 状态、收藏星标与「待读队列」，目录树行内角标展示、行内 ⋯ 菜单可标记/收藏/加入待读，PDF 记住上次读到的页码、再次打开自动跳回（跨会话持久化、按 workspace 隔离存于 ~/.dsh/storages/dsh-reader/）；一键把批注导出为 xxx.pdf.annotations.md；笔记视图：按文章分组查看笔记（聚合 <文章>.summary.md / .annotations.md / 同目录 评价.md，未关联笔记单列，点开即在阅读器显示）；阅读统计：顶栏「统计」一屏总览阅读情况（论文/笔记/批注数、读完/在读/未读/收藏、近 7/30 天读过几篇、按目录的主题分布、以及 天/周/月/年/累计 的阅读时间）；阅读时间统计口径：阅读器浮层可见且窗口有焦点时计时、翻页不重置、划词/批注/AI 问答都算主动阅读、时间归属「当前打开文档」（弹窗归属当前文档），按自然日分桶持久化；多论文对比视图：左侧可进入「对比模式」勾选 2~4 篇 PDF 并排同步翻页阅读，下方「方法/实验/贡献/局限」维度表的每个格子可一键 AI 归纳或手动填写，可复制 Markdown 或存到 library/对比/；引用/参考文献管线：从当前 PDF 自动解析参考文献列表，每条支持在线搜索打开、复制 BibTeX、一键「加入找文章」；读后知识库沉淀：顶栏「知识库」聚合每篇已读论文的 summary/批注/评价，可一键生成 library/知识库/README.md，「只在已读论文里提问」只依据已读论文笔记作答；术语表 glossary：在 PDF 划词点「术语」即可查跨篇统一术语表、AI 生成定义或手动维护词条；表格提取：OCR 新增「表格 → MD + CSV」任务，识别结果一键复制 Markdown 与 CSV；文献引用图谱：顶栏「引用图谱」在 library 范围内画出「谁引用了谁」关系图（数据源为各 PDF 参考文献文本，无需联网 API）；library/ 下的 .md 文件（如文章评价/笔记）可渲染阅读（含表格/公式），也能就地源码编辑保存，划选文字亦可用 AI 侧边栏；AI 侧边栏对所选文本或整段/全文做翻译/解读/提问（复用 DSH 已配置模型，消耗真实额度），内置 8 个归纳模板（背景/动机/进展/原理方法/实验/贡献/局限/启发）一键针对选段/当前页/页码范围/全文归纳，输出按 Markdown 渲染（表格/公式直接可见）、复制保留源码；区域识别：划选或框选 PDF 任意区域（含公式、无文本层的扫描件与图表），调用 USTC 视觉模型把公式识别为 LaTeX、把正文/表格识别为 Markdown，一键复制 md/latex 源码（消耗真实 API 额度，复用 dsh 的 DEEPSEEK_API_KEY 通道）；找文章并入库：在阅读器内输入研究需求，可从 arXiv / Hugging Face Daily Papers 抓取候选，AI 按相关度打分并逐篇给中文理由，英文检索词可编辑（手动短语可覆盖自动翻译，用于锁定「tactile representation learning」这类核心子主题），候选由用户勾选后按需手动下载到 library/tmp/（按 paper-inbox 命名规范保留 arXiv id），可「换一批」保证不重复，每篇可在线打开 arXiv 页面（消耗模型额度用于筛选，下载直连零额度；数据源/分类/时间窗/候选数量/首轮抓取条数可配置）；召回走宽口漏斗四级——第 1 级从 arXiv 按相关度一次拉上千篇（默认 1000，零模型额度、约 4 秒），第 2 级让模型只读标题初筛（比读摘要省约 10 倍额度），第 3 级用本地「池内罕见词」保底补回模型漏掉的子方向，第 4 级才对筛剩的至多 120 篇读标题+摘要精排（这一步占全部耗时）；「最近优先」在池子之外再按提交时间拉一路最新并限定时间窗，「经典优先」只按相关度不设时间窗；可从当前打开的文章（阅读器工具条或目录树 ⋯ 菜单）一键「找相似文献」，以标题为检索起点自动搜相关新作、同样可勾选下载；一键归纳标注生成 xxx.pdf.summary.md。限制：仅覆盖 library/ 子目录；标注写回原 PDF；扫描件（无文本层）不支持划词/检索/标注，但可用框选识别读取。用户提到「阅读器 / 读 PDF / PDF 笔记 / 高亮划线 / 公式识别 / 按内容搜文章 / 找文章下载 / 多论文对比 / 参考文献 / 知识库 / 术语表 / 表格提取 / 引用图谱 / 待读 / 阅读时间」时即指本插件，请据此协作。'

/**
 * Mount the library service and its routes.
 * @param ctx - context carrying webServer, workspaceRegistry, systemPrompt, llm.
 */
export function apply(ctx: Context): void {
  // The in-process services stay built even when proxying: they are the
  // fallback for the moment the standalone server is down, and building them
  // costs a few objects (no I/O happens until a request arrives).
  const services = createReaderServices({
    gate: createWorkspaceGate(ctx),
    llm: createDshLlmChannel(ctx),
    storageDir: defaultReaderStorageDir(),
    onRecommendSettled: (job) => { announceSettledRun(ctx, job) },
  })
  // Requests are proxied to the standalone reader when one is running, so the
  // state has a single writer and background runs outlive a dsh restart. Set
  // DSH_READER_URL=off to keep everything in-process instead.
  const upstream = readerUpstreamFromEnv()
  ctx.effect(() => registerReaderRoutes(ctx, {
    handler: services.handler,
    ...(upstream === undefined ? {} : { upstream }),
  }), 'dsh-reader: /dsh-reader routes')
  ctx.effect(() => ctx.systemPrompt.section({
    name: 'plugin:dsh-reader',
    order: SECTION_ORDER,
    text: READER_GUIDANCE,
  }), 'dsh-reader: prompt section')
}