// 诊断用：复刻 src/host/recommend.ts 的查询构造，对比几种召回策略的实际命中。
// 用法: node scripts/probe-arxiv.mjs "<英文短语1>" "<英文短语2>" ...
const API = 'https://export.arxiv.org/api/query'
const GENERIC = new Set([
  'force', 'based', 'vision', 'arrays', 'array', 'sensing', 'sensor',
  'flexible', 'learning', 'model', 'models', 'system', 'systems', 'data',
  'method', 'methods', 'approach', 'framework', 'towards', 'toward', 'using',
  'use', 'real', 'large', 'multi', 'new', 'object', 'objects', 'robot',
  'robots', 'task', 'tasks', 'paper', 'deep', 'neural', 'networks', 'network',
])
const STOP = new Set(['a', 'an', 'the', 'of', 'for', 'and', 'or', 'in', 'on', 'with', 'to', 'from', 'at', 'by', 'via', 'over', 'under', 'its', 'their', 'our', 'this', 'that', 'is', 'are', 'was', 'were', 'be', 'been', 'as', 'it', 'we', 'can', 'do'])

function coarseWords(p) {
  return p.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== '' && !STOP.has(w))
}
function phraseWords(p) {
  return coarseWords(p).filter((w) => w.length >= 4 && !GENERIC.has(w)).slice(0, 5)
}
// —— 现状实现 ——
function currentGroup(p) {
  const exact = p.includes(' ') ? `all:"${p}"` : `all:${p}`
  const words = p.includes(' ') ? phraseWords(p) : []
  const terms = [exact, ...words.map((w) => `all:${w}`)]
  return terms.length === 1 ? terms[0] : `(${terms.join(' OR ')})`
}
const CATS = '(cat:cs.RO OR cat:cs.AI OR cat:cs.CV)'
function currentQuery(phrases) {
  return `(${phrases.map(currentGroup).join(' OR ')}) AND ${CATS}`
}
// —— 候选改进 A：短语整体 AND 进 abs:（不再 OR 单词） ——
function absAndQuery(phrases) {
  const g = phrases.map((p) => `abs:"${p}" OR ti:"${p}"`).join(' OR ')
  return `(${g}) AND ${CATS}`
}
// —— 候选改进 B：主题词 AND 组（所有实词都要出现在 abs/ti） ——
function absAllWordsQuery(phrases) {
  const g = phrases.map((p) => phraseWords(p).map((w) => `(abs:${w} OR ti:${w})`).join(' AND ')).filter((s) => s !== '').join(' OR ')
  return g === '' ? CATS : `(${g}) AND ${CATS}`
}

async function run(label, search, sortBy, max = 10, days = 0) {
  const url = new URL(API)
  url.searchParams.set('search_query', search)
  url.searchParams.set('max_results', String(max))
  url.searchParams.set('sortBy', sortBy)
  url.searchParams.set('sortOrder', 'descending')
  const res = await fetch(url, { headers: { 'User-Agent': 'dsh-reader-probe/1.0' } })
  if (!res.ok) { console.log(`\n### ${label}\n  HTTP ${res.status}`); return }
  const xml = await res.text()
  const total = (/<opensearch:totalResults[^>]*>(\d+)</.exec(xml) ?? [])[1] ?? '?'
  const entries = xml.split('<entry>').slice(1).map((c) => c.split('</entry>')[0])
  console.log(`\n### ${label}\n  search_query: ${search.slice(0, 300)}\n  totalResults=${total}  取回=${entries.length}  sortBy=${sortBy}`)
  for (const e of entries) {
    const t = (/<title>([\s\S]*?)<\/title>/.exec(e) ?? [])[1]?.replace(/\s+/g, ' ').trim() ?? ''
    const d = (/<published>(.*?)<\/published>/.exec(e) ?? [])[1]?.slice(0, 10) ?? ''
    console.log(`   [${d}] ${t}`)
  }
}

const phrases = process.argv.slice(2)
if (phrases.length === 0) { console.error('需要至少一个短语'); process.exit(1) }
console.log('短语:', phrases.join(' | '))
await run('现状（all: 短语 OR 单词），按时间倒序', currentQuery(phrases), 'submittedDate')
await run('现状，按相关度排序', currentQuery(phrases), 'relevance')
await run('改进A：短语在 ti/abs 精确匹配 + 相关度', absAndQuery(phrases), 'relevance')
await run('改进B：实词全 AND 在 ti/abs + 相关度', absAllWordsQuery(phrases), 'relevance')
await run('改进B：实词全 AND 在 ti/abs + 时间倒序', absAllWordsQuery(phrases), 'submittedDate')
