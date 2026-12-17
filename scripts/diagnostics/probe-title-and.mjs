// 边界验证：把一整条论文标题当短语时，medium 级（实词 AND）会不会踩空？
// 对比三种 AND 词集选法：全部实词 / 取最长的 3 个 / 取最长的 4 个。
const API = 'https://export.arxiv.org/api/query'
const GENERIC = new Set([
  'force', 'based', 'vision', 'arrays', 'array', 'sensing', 'sensor',
  'flexible', 'learning', 'model', 'models', 'system', 'systems', 'data',
  'method', 'methods', 'approach', 'framework', 'towards', 'toward', 'using',
  'use', 'real', 'large', 'multi', 'new', 'object', 'objects', 'robot',
  'robots', 'task', 'tasks', 'paper', 'deep', 'neural', 'networks', 'network',
])
const STOP = new Set(['a', 'an', 'the', 'of', 'for', 'and', 'or', 'in', 'on', 'with', 'to', 'from', 'at', 'by', 'via', 'over', 'under', 'its', 'their', 'our', 'this', 'that', 'is', 'are', 'was', 'were', 'be', 'been', 'as', 'it', 'we', 'can', 'do'])
const signal = (p) => p.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== '' && !STOP.has(w) && w.length >= 4 && !GENERIC.has(w))

async function count(search, sortBy, max = 5) {
  const url = new URL(API)
  url.searchParams.set('search_query', search)
  url.searchParams.set('max_results', String(max))
  url.searchParams.set('sortBy', sortBy)
  url.searchParams.set('sortOrder', 'descending')
  const res = await fetch(url, { headers: { 'User-Agent': 'dsh-reader-probe/1.0' } })
  if (res.status === 429) return { total: '429', rows: [] }
  if (!res.ok) return { total: `HTTP${res.status}`, rows: [] }
  const xml = await res.text()
  return {
    total: (/<opensearch:totalResults[^>]*>(\d+)</.exec(xml) ?? [])[1] ?? '?',
    rows: xml.split('<entry>').slice(1).map((c) => c.split('</entry>')[0])
      .map((e) => (/<title>([\s\S]*?)<\/title>/.exec(e) ?? [])[1]?.replace(/\s+/g, ' ').trim() ?? ''),
  }
}
const andQ = (words) => words.map((w) => `(ti:${w} OR abs:${w})`).join(' AND ')
const CAT = 'cat:cs.RO'

const phrases = process.argv.slice(2)
for (const p of phrases) {
  const words = signal(p)
  const byLen = [...words].sort((a, b) => b.length - a.length)
  console.log(`\n=== 短语: ${p}`)
  console.log(`    实词(${words.length}): ${words.join(', ')}`)
  for (const [label, set] of [['全部实词', words], ['最长3', byLen.slice(0, 3)], ['最长4', byLen.slice(0, 4)]]) {
    if (set.length === 0) { console.log(`  ${label}: (无实词)`); continue }
    const { total, rows } = await count(`(${andQ(set)}) AND ${CAT}`, 'relevance')
    console.log(`  ${label} [${set.join('+')}] → total=${total}`)
    if (label === '最长3') for (const t of rows) console.log(`      · ${t}`)
    await new Promise((r) => setTimeout(r, 1600))
  }
}
