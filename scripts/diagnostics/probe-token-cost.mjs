// 量一下「标题筛」和「摘要精排」的真实 token 消耗，用来算总成本。
const ARXIV = 'https://export.arxiv.org/api/query'
const LLM = 'http://localhost:4000/v1/chat/completions'
const MODEL = process.env.LLM_MODEL || 'deepseek-flash'
const KEY = process.env.DEEPSEEK_API_KEY ?? ''

async function llm(system, user, maxTokens) {
  const res = await fetch(LLM, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], stream: false, max_tokens: maxTokens }),
  })
  const j = await res.json()
  return { text: j.choices?.[0]?.message?.content ?? '', usage: j.usage ?? {} }
}

const u = new URL(ARXIV)
u.searchParams.set('search_query', '(all:"tactile representation learning" OR all:tactile OR all:representation) AND cat:cs.RO')
u.searchParams.set('max_results', '120')
u.searchParams.set('sortBy', 'relevance')
u.searchParams.set('sortOrder', 'descending')
const xml = await (await fetch(u, { headers: { 'User-Agent': 'probe/1.0' } })).text()
const rows = xml.split('<entry>').slice(1).map((c) => {
  const e = c.split('</entry>')[0]
  return {
    title: (/<title>([\s\S]*?)<\/title>/.exec(e) ?? [])[1]?.replace(/\s+/g, ' ').trim() ?? '',
    abstract: (/<summary>([\s\S]*?)<\/summary>/.exec(e))?.[1]?.replace(/\s+/g, ' ').trim() ?? '',
    date: (/<published>(.*?)<\/published>/.exec(e) ?? [])[1]?.slice(0, 10) ?? '',
  }
}).filter((r) => r.title !== '')
console.log(`样本 ${rows.length} 条\n`)

// ── A. 标题筛 120 条 ──
const titleList = rows.map((r, i) => `${i}. [${r.date}] ${r.title}`).join('\n')
const a = await llm(
  '你是文献初筛助手。用户有一个研究方向，下面是候选论文的**标题**。挑出真正可能属于该方向的（宁可多挑，别漏掉换了措辞的相关工作），排除只是泛泛沾边的。只输出 JSON 数组，元素是入选标题的序号（从 0 开始），不要解释。',
  `研究方向：tactile representation learning\n\n候选标题：\n${titleList}`,
  1500,
)
console.log('【A. 标题筛 120 条】')
console.log('  usage:', JSON.stringify(a.usage))
console.log(`  传入字符 ${titleList.length}，system+user 合计 ${(titleList.length + 200).toLocaleString()} 字符`)
console.log()

// ── B. 摘要精排 20 条（现行打分规模）──
const sample = rows.slice(0, 20)
const detail = sample.map((r, i) => `${i}. [${r.date}] ${r.title}\n   摘要: ${r.abstract.slice(0, 420)}`).join('\n\n')
const b = await llm(
  '你是学术论文选文助手。严格评估每篇与用户需求的契合度。输出 JSON 数组，每元素 {"i":序号,"score":0-100,"verdict":"high|medium|low","reason":"40-80字","summary":"60-110字"}。',
  `用户需求：tactile representation learning\n\n候选论文：\n${detail}`,
  8000,
)
console.log('【B. 摘要精排 20 条（现行完整打分）】')
console.log('  usage:', JSON.stringify(b.usage))
console.log()

// ── C. 摘要精排 120 条（如果直接放大到 120）──
const detail120 = rows.map((r, i) => `${i}. [${r.date}] ${r.title}\n   摘要: ${r.abstract.slice(0, 420)}`).join('\n\n')
console.log(`【C. 摘要精排 120 条】提示词字符数 ${detail120.length.toLocaleString()}（约 ${Math.round(detail120.length / 3.4).toLocaleString()} token 输入），预计输出 120×~150 = 18,000 token`)
console.log()

console.log('=== 换算（按 120 条标题筛 + 20 条摘要精排）===')
const t = a.usage, d = b.usage
const inTok = (t.prompt_tokens ?? 0) + (d.prompt_tokens ?? 0)
const outTok = (t.completion_tokens ?? 0) + (d.completion_tokens ?? 0)
console.log(`  单批合计 prompt=${inTok} completion=${outTok}`)
console.log(`  放大到 1000 条标题筛（9 批）: prompt≈${Math.round((t.prompt_tokens ?? 0) * (1000 / 120))}, completion≈${Math.round((t.completion_tokens ?? 0) * (1000 / 120))}`)
