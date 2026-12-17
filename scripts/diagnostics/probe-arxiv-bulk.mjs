// 可行性探针：arXiv 一次能拉多少、多快、多大；start 分页是否可用。
const API = 'https://export.arxiv.org/api/query'

async function probe(search, maxResults, start = 0, sortBy = 'relevance') {
  const u = new URL(API)
  u.searchParams.set('search_query', search)
  u.searchParams.set('max_results', String(maxResults))
  if (start > 0) u.searchParams.set('start', String(start))
  u.searchParams.set('sortBy', sortBy)
  u.searchParams.set('sortOrder', 'descending')
  const t0 = Date.now()
  const r = await fetch(u, { headers: { 'User-Agent': 'dsh-reader-probe/1.0' } })
  const t1 = Date.now()
  if (!r.ok) return console.log(`  max=${maxResults} start=${start} → HTTP ${r.status}  (${t1 - t0}ms)`)
  const text = await r.text()
  const t2 = Date.now()
  const total = (/<opensearch:totalResults[^>]*>(\d+)</.exec(text) ?? [])[1]
  const entries = text.split('<entry>').length - 1
  console.log(`  max_results=${maxResults} start=${start} sortBy=${sortBy}`)
  console.log(`    → totalResults=${total}  实际返回=${entries} 条  下载 ${(text.length / 1024).toFixed(0)} KB  首字节 ${t1 - t0}ms / 全文 ${t2 - t0}ms`)
  return { entries, total, bytes: text.length, ms: t2 - t0, text }
}

const SEARCH = '(all:"visuotactile world model" OR all:visuotactile OR all:world) AND cat:cs.RO'
console.log('查询:', SEARCH)

for (const n of [100, 500, 1000, 2000]) {
  await probe(SEARCH, n)
  await new Promise((r) => setTimeout(r, 3000))
}

console.log('\n--- start 分页（取第 2 页、第 3 页）---')
const p1 = await probe(SEARCH, 500, 0)
await new Promise((r) => setTimeout(r, 3000))
const p2 = await probe(SEARCH, 500, 500)
await new Promise((r) => setTimeout(r, 3000))
const p3 = await probe(SEARCH, 500, 1000)

// 检查分页是否真的没有重叠
if (p1 && p2 && p3) {
  const ids = (t) => [...t.matchAll(/<id>http:\/\/arxiv\.org\/abs\/([^<]+)<\/id>/g)].map((m) => m[1])
  const a = new Set(ids(p1.text))
  const b = ids(p2.text)
  const c = ids(p3.text)
  console.log(`  页1=${a.size}  页2=${b.length}(与页1重叠 ${b.filter((x) => a.has(x)).length})  页3=${c.length}(与页1重叠 ${c.filter((x) => a.has(x)).length})`)
}
