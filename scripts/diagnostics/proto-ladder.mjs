// 原型验证：由粗到细的 arXiv 分级查询阶梯。
// 目标：确认每一级都比上一级更聚焦，且能"往深挖"（更小的结果集里按相关度多取几页）。
const API = 'https://export.arxiv.org/api/query'
const GENERIC = new Set([
  'force', 'based', 'vision', 'arrays', 'array', 'sensing', 'sensor',
  'flexible', 'learning', 'model', 'models', 'system', 'systems', 'data',
  'method', 'methods', 'approach', 'framework', 'towards', 'toward', 'using',
  'use', 'real', 'large', 'multi', 'new', 'object', 'objects', 'robot',
  'robots', 'task', 'tasks', 'paper', 'deep', 'neural', 'networks', 'network',
])
const STOP = new Set(['a', 'an', 'the', 'of', 'for', 'and', 'or', 'in', 'on', 'with', 'to', 'from', 'at', 'by', 'via', 'over', 'under', 'its', 'their', 'our', 'this', 'that', 'is', 'are', 'was', 'were', 'be', 'been', 'as', 'it', 'we', 'can', 'do'])
const TYPE_WORDS = new Set(['survey', 'surveys', 'review', 'reviews', 'overview', 'overviews', 'tutorial', 'tutorials', 'taxonomy'])
const TYPE_FILTER = '(ti:survey OR ti:review OR ti:overview OR ti:tutorial)'

const coarse = (p) => p.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== '' && !STOP.has(w))
const signal = (p) => coarse(p).filter((w) => w.length >= 4 && !GENERIC.has(w)).slice(0, 5)
const isType = (p) => TYPE_WORDS.has(p.trim().toLowerCase())

// 每一级：由粗到细
function levelGroup(phrase, level) {
  const words = phrase.includes(' ') ? signal(phrase) : []
  const anded = (terms) => terms.map((t) => `(${t})`).join(' AND ')
  switch (level) {
    case 'loose': {
      const exact = phrase.includes(' ') ? `all:"${phrase}"` : `all:${phrase}`
      const t = [exact, ...words.map((w) => `all:${w}`)]
      return t.length === 1 ? t[0] : `(${t.join(' OR ')})`
    }
    case 'medium': {
      // 实词全 AND 在 ti/abs（大词被 AND 约束住，不再是噪声放大器）
      if (words.length === 0) return `(ti:"${phrase}" OR abs:"${phrase}")`
      return anded(words.map((w) => `ti:${w} OR abs:${w}`))
    }
    case 'strict':
      return `(ti:"${phrase}" OR abs:"${phrase}")`
    case 'title':
      return `ti:"${phrase}"`
    default:
      return ''
  }
}

function buildSearch(phrases, level, cats) {
  const topic = phrases.filter((p) => !isType(p))
  const groups = topic.map((p) => levelGroup(p, level)).filter((g) => g !== '')
  const parts = []
  if (groups.length > 0) parts.push(groups.length === 1 ? groups[0] : `(${groups.join(' OR ')})`)
  if (phrases.some(isType)) parts.push(TYPE_FILTER)
  if (cats.length > 0) parts.push(cats.length === 1 ? `cat:${cats[0]}` : `(${cats.map((c) => `cat:${c}`).join(' OR ')})`)
  return parts.join(' AND ')
}

async function query(search, sortBy, max) {
  const url = new URL(API)
  url.searchParams.set('search_query', search)
  url.searchParams.set('max_results', String(max))
  url.searchParams.set('sortBy', sortBy)
  url.searchParams.set('sortOrder', 'descending')
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const res = await fetch(url, { headers: { 'User-Agent': 'dsh-reader-proto/1.0' } })
    if (res.status === 429) { await new Promise((r) => setTimeout(r, 3000)); continue }
    if (!res.ok) return { total: '?', rows: [] }
    const xml = await res.text()
    const total = (/<opensearch:totalResults[^>]*>(\d+)</.exec(xml) ?? [])[1] ?? '?'
    const rows = xml.split('<entry>').slice(1).map((c) => c.split('</entry>')[0]).map((e) => ({
      t: (/<title>([\s\S]*?)<\/title>/.exec(e) ?? [])[1]?.replace(/\s+/g, ' ').trim() ?? '',
      d: (/<published>(.*?)<\/published>/.exec(e) ?? [])[1]?.slice(0, 10) ?? '',
    }))
    return { total, rows }
  }
  return { total: '429', rows: [] }
}

const phrases = process.argv.slice(2)
const CATS = process.argv.includes('--allcat')
  ? ['cs.RO', 'cs.AI', 'cs.CV']
  : ['cs.RO']
const list = phrases.filter((p) => !p.startsWith('--'))
console.log(`短语: ${list.join(' | ')}    分类: ${CATS.join(',')}\n`)

// 由粗到细：越细的级别结果集越小，于是可以按相关度"多挖几页"而不会被噪声淹没
const PLAN = [
  ['1 粗·宽松OR+相关度', 'loose', 'relevance', 25],
  ['2 中·实词AND+相关度', 'medium', 'relevance', 25],
  ['3 细·短语ti/abs+相关度', 'strict', 'relevance', 25],
  ['4 最细·只看标题', 'title', 'relevance', 25],
  ['A 旁路·宽松OR+时间倒序', 'loose', 'submittedDate', 10],
]
const seen = new Set()
for (const [label, level, sortBy, max] of PLAN) {
  const search = buildSearch(list, level, CATS)
  const { total, rows } = await query(search, sortBy, max)
  const fresh = rows.filter((r) => !seen.has(r.t))
  console.log(`\n### ${label}\n  totalResults=${total}  取回=${rows.length}  新增(未在前几级出现)=${fresh.length}`)
  console.log(`  query: ${search.slice(0, 180)}`)
  for (const r of fresh.slice(0, 10)) console.log(`   [${r.d}] ${r.t}`)
  for (const r of rows) seen.add(r.t)
  await new Promise((r) => setTimeout(r, 1500))
}
