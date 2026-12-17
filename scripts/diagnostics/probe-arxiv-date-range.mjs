// 验证 arXiv 的 submittedDate 范围语法：能不能在「相关度排序」的同时把时间窗做成硬过滤。
const API = 'https://export.arxiv.org/api/query'

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}0000`
}

async function probe(label, search, sortBy = 'relevance') {
  const u = new URL(API)
  u.searchParams.set('search_query', search)
  u.searchParams.set('max_results', '50')
  u.searchParams.set('sortBy', sortBy)
  u.searchParams.set('sortOrder', 'descending')
  const t0 = Date.now()
  const res = await fetch(u, { headers: { 'User-Agent': 'probe/1.0' } })
  if (!res.ok) return console.log(`\n### ${label}\n  HTTP ${res.status}`)
  const xml = await res.text()
  const total = (/<opensearch:totalResults[^>]*>(\d+)</.exec(xml) ?? [])[1]
  const dates = [...xml.matchAll(/<published>(.*?)<\/published>/g)].map((m) => m[1].slice(0, 10))
  const titles = [...xml.matchAll(/<title>([\s\S]*?)<\/title>/g)].map((m) => m[1].replace(/\s+/g, ' ').trim()).slice(1, 4)
  console.log(`\n### ${label}   total=${total}  ${Date.now() - t0}ms  sortBy=${sortBy}`)
  console.log(`  返回 ${dates.length} 条，日期范围 ${dates[dates.length - 1]} ~ ${dates[0]}（最新 ${dates[0]}）`)
  for (const t of titles) console.log(`    · ${t}`)
  console.log(`  query: ${decodeURIComponent(search).slice(0, 200)}`)
}

const LOOSE = '((all:"visuotactile world model" OR all:visuotactile OR all:world) OR (all:"tactile world model" OR all:tactile OR all:world)) AND cat:cs.RO'
const now = new Date()
const d90 = new Date(now.getTime() - 90 * 86_400_000)
const d365 = new Date(now.getTime() - 365 * 86_400_000)

await probe('无时间窗 + 相关度', LOOSE)
await probe('submittedDate:[近90天] + 相关度', `${LOOSE} AND submittedDate:[${stamp(d90)} TO ${stamp(now)}]`)
await probe('submittedDate:[近一年] + 相关度', `${LOOSE} AND submittedDate:[${stamp(d365)} TO ${stamp(now)}]`)
await probe('submittedDate:[近90天] + 时间倒序', `${LOOSE} AND submittedDate:[${stamp(d90)} TO ${stamp(now)}]`, 'submittedDate')
