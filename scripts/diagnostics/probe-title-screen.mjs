// 漏斗可行性实验：拉一个大池子 → 本地规则粗筛 → 模型只凭标题筛 → 看挑得准不准。
const ARXIV = 'https://export.arxiv.org/api/query'
const LLM = 'http://localhost:4000/v1/chat/completions'
const MODEL = process.env.LLM_MODEL || 'deepseek-flash'
const KEY = process.env.DEEPSEEK_API_KEY ?? ''

const PHRASES = process.argv.slice(2)
if (PHRASES.length === 0) { console.error('用法: node probe-title-screen.mjs "<短语1>" ["<短语2>"]'); process.exit(1) }
const CATS = 'cat:cs.RO'

const GENERIC = new Set([
  'force', 'based', 'vision', 'arrays', 'array', 'sensing', 'sensor',
  'flexible', 'learning', 'model', 'models', 'system', 'systems', 'data',
  'method', 'methods', 'approach', 'framework', 'towards', 'toward', 'using',
  'use', 'real', 'large', 'multi', 'new', 'object', 'objects', 'robot',
  'robots', 'task', 'tasks', 'paper', 'deep', 'neural', 'networks', 'network',
])
const STOP = new Set(['a', 'an', 'the', 'of', 'for', 'and', 'or', 'in', 'on', 'with', 'to', 'from', 'at', 'by', 'via', 'over', 'under', 'its', 'their', 'our', 'this', 'that', 'is', 'are', 'was', 'were', 'be', 'been', 'as', 'it', 'we', 'can', 'do'])
const signal = (p) => p.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== '' && !STOP.has(w) && w.length >= 4 && !GENERIC.has(w))

const SIGNAL = [...new Set(PHRASES.flatMap(signal))]
const looseGroup = (p) => `(${[`all:"${p}"`, ...signal(p).map((w) => `all:${w}`)].join(' OR ')})`
const SEARCH = `(${PHRASES.map(looseGroup).join(' OR ')}) AND ${CATS}`

async function arxiv(n) {
  const u = new URL(ARXIV)
  u.searchParams.set('search_query', SEARCH)
  u.searchParams.set('max_results', String(n))
  u.searchParams.set('sortBy', 'relevance')
  u.searchParams.set('sortOrder', 'descending')
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    const res = await fetch(u, { headers: { 'User-Agent': 'probe/1.0' } })
    if (res.ok) {
      const text = await res.text()
      if (/<entry>/.test(text)) return text
    } else {
      console.log(`  arXiv HTTP ${res.status}，重试…`)
    }
    await new Promise((r) => setTimeout(r, 4000 * attempt))
  }
  throw new Error('arXiv 拉取失败')
}

async function llm(system, user, maxTokens = 800) {
  const res = await fetch(LLM, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'system', content: system }, { role: 'user', content: user }], stream: false, max_tokens: maxTokens }),
  })
  if (!res.ok) throw new Error(`LLM HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`)
  const j = await res.json()
  return j.choices?.[0]?.message?.content ?? ''
}

console.log('短语:', PHRASES.join(' | '))
console.log('高信号词:', SIGNAL.join(', '))
console.log('查询:', SEARCH, '\n')

const t0 = Date.now()
const xml = await arxiv(500)
console.log(`arXiv 500 条：${(xml.length / 1024).toFixed(0)} KB / ${Date.now() - t0}ms\n`)

const rows = xml.split('<entry>').slice(1).map((c) => {
  const e = c.split('</entry>')[0]
  return {
    title: (/<title>([\s\S]*?)<\/title>/.exec(e) ?? [])[1]?.replace(/\s+/g, ' ').trim() ?? '',
    abstract: (/<summary>([\s\S]*?)<\/summary>/.exec(e))?.[1]?.replace(/\s+/g, ' ').trim() ?? '',
    date: (/<published>(.*?)<\/published>/.exec(e) ?? [])[1]?.slice(0, 10) ?? '',
  }
}).filter((r) => r.title !== '')
console.log(`解析 ${rows.length} 条`)

// ── 阶段 0：本地规则粗筛（免费）──
const localKept = rows.filter((r) => SIGNAL.filter((w) => (r.title + ' ' + r.abstract).toLowerCase().includes(w)).length >= 2)
console.log(`本地规则（标题或摘要含 ≥2 个高信号词）：${rows.length} → ${localKept.length}`)

// ── 阶段 1：模型只凭标题筛（廉价）──
const BATCH = 100
const picked = []
const sys = '你是文献初筛助手。用户有一个研究方向，下面是一批候选论文的**标题**。'
  + '请挑出**真正可能属于该方向**的（宁可多挑，不要漏掉改换了措辞的相关工作），排除只是泛泛沾边的。'
  + '只输出一个 JSON 数组，元素是入选标题的序号（从 0 开始），不要任何解释。'
for (let base = 0; base < rows.length; base += BATCH) {
  const chunk = rows.slice(base, base + BATCH)
  const list = chunk.map((r, i) => `${i}. [${r.date}] ${r.title}`).join('\n')
  const user = `研究方向：${PHRASES.join(' / ')}\n\n候选标题：\n${list}`
  const raw = await llm(sys, user, 1500)
  const m = raw.match(/\[[\s\S]*\]/)
  let idx = []
  try { idx = JSON.parse(m ? m[0] : raw) } catch { console.log(`  批次 ${base} 解析失败: ${raw.slice(0, 120)}`) }
  console.log(`  批次 ${base}-${base + chunk.length - 1}：模型选中 ${idx.length} 条（输入约 ${Math.round(list.length / 3.2)} token 估算）`)
  for (const i of idx) if (typeof i === 'number' && chunk[i]) picked.push({ ...chunk[i], abs: base + i })
}

console.log(`\n模型标题筛：${rows.length} → ${picked.length}`)
console.log('\n=== 模型选中的前 40 条 ===')
for (const r of picked.slice(0, 40)) console.log(`  [${r.date}] ${r.title}`)

console.log('\n=== 模型**没**选、但本地规则留存的（漏网检查，抽 15 条）===')
const pickSet = new Set(picked.map((r) => r.title))
const missed = localKept.filter((r) => !pickSet.has(r.title))
for (const r of missed.slice(0, 15)) console.log(`  [${r.date}] ${r.title}`)

console.log('\n=== 模型选中、但本地规则没留的（模型捞回来的，抽 15 条）===')
const localSet = new Set(localKept.map((r) => r.title))
for (const r of picked.filter((r) => !localSet.has(r.title)).slice(0, 15)) console.log(`  [${r.date}] ${r.title}`)
