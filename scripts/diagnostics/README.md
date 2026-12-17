# 诊断脚本（不参与构建与测试）

这些脚本是设计「找文章」召回链路时的实测证据，直连真实 arXiv / Semantic
Scholar / OpenAlex，用来回答"某条查询到底返回了什么"，而不是靠猜。

| 脚本 | 用途 |
| --- | --- |
| `probe-arxiv.mjs "<短语1>" "<短语2>"` | 对比同一个需求在四种查询构造下的召回：现状的 `all:` 拆词 OR（时间倒序 / 相关度）、短语 ti/abs 精确匹配、实词全 AND。**这是"不对口"问题的原始证据**：`tactile representation learning` 在现状构造下命中 71358 篇，时间倒序返回的全是 Gaussian Splatting / 情感分析。 |
| `proto-ladder.mjs "<短语>" [--allcat]` | 把 `loose → medium → strict → title` 四级阶梯依次跑一遍，打印每一级的命中总数与**新增**论文——用来验证"由粗到细每一级都在多挖到料"。 |
| `probe-title-and.mjs "<标题>" …` | 边界验证：整条论文标题当短语时，"实词全 AND"会不会踩空（结论：会，自造名如 `ViTacFormer` 只出现在一篇里）。 |
| `probe-title-guard.mjs` | 同上，验证标题保护级（ti/abs 限定的宽松查询）确实能返回目标论文 + 同主题邻居。 |
| `probe-sources.mjs` | 跨后端对比 arXiv / OpenAlex / Semantic Scholar 的相关性检索质量。结论：S2 最好，OpenAlex 一般。 |
| `probe-s2-recommend.mjs` | 验证 Semantic Scholar 的相似论文推荐接口（以真实 arXiv id 为种子）。**这是后续"C 档：接入 S2 数据源 / D 档：用库内论文当种子"的可行性证据**——以 RETRO / 多模态视触表征 / ViTacFormer 为种子，返回的 8 篇全部高度对口。 |
| `probe-arxiv-bulk.mjs` | arXiv **单次能拉多少**：`max_results=1000` → 2.5 MB / 约 6 秒；2000 → 4.9 MB / 13 秒；`start` 分页可用、页间零重叠。 |
| `probe-arxiv-date-range.mjs` | 验证 `submittedDate:[…]` 范围能否**和 `sortBy=relevance` 共存**（结论：同一需求不限 17077 → 近 90 天 1492，对口头部结果不变；同窗口配时间倒序则是噪声）。**「时间窗」硬过滤就是靠这条结论实现的**（`arxivDateRange`）。 |
| `probe-funnel.mjs` | 拉 1000 条后各种**本地粗筛规则**的留存率与样例（标题/摘要 × 高信号词数）。结论：对含罕见词的主题，相关度排序的前 1000 条本身就有 97% 标题含该词，本地规则筛不动。 |
| `probe-title-screen.mjs "<短语>" …` | **决定性实验**：拉 500 条 → 本地规则粗筛 → 让真实网关模型只凭标题筛 → 对比两者并人工检查漏网。需要 `localhost:4000` 网关可用。 |
| `probe-token-cost.mjs` | 量「标题筛」「摘要精排」的真实 prompt/completion token，用来给漏斗算钱。 |
| `probe-llm-latency.mjs` | 量网关单次调用延迟与 4 路并发的表现（结论：单批 ~2.8s、4 路并发总耗时 ~2.1s → 瓶颈是等待而非带宽，所以漏斗必须并发）。 |

注意：arXiv 按出口 IP 限流，脚本之间已带 ~1.2s 间隔；连续跑多个反而容易 429。
拉 500~1000 条时**偶发 HTTP 500 或单次 50s+**，必须带重试与分页（见
`probe-funnel.mjs` / `probe-title-screen.mjs` 的写法）。

跑真实代码路径（而不是这些手写查询串）请用临时 vitest：
`RecommendService.recommend()` + 桩掉 `sources` 或走真网络，见
`tests/recommend-fetch-e2e.spec.ts` 的写法。
