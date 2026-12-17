// 验证「标题保护级」：当短语其实是整条论文标题时，medium 级退化为 ti/abs 限定的宽松查询。
const API = 'https://export.arxiv.org/api/query'
const GENERIC = new Set([
  'force', 'based', 'vision', 'arrays', 'array', 'sensing', 'sensor',
  'flexible', 'learning', 'model', 'models', 'system', 'systems', 'data',
  'method', 'methods', 'approach', 'framework', 'towards', 'toward', 'using',
  'use', 'real', 'large', 'multi', 'new', 'object', 'objects', 'robot',
  'robots', 'task', 'tasks', 'paper', 'deep', 'neural', 'networks', 'network',
])
const STOP = new Set(['a', 'an', 'the', 'of', 'for', 'and', 'or', 'in', 'on', 'with', 'to', 'from', 'at', 'by', 'via', 'over', 'under', 'its', 'their', 'our', 'this', 'that', 'is', 'are', 'was', 'were', 'be', 'been', 'as', 'it', 'we', 'can', 'do'])
const words = (p) => p.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== '' && !STOP.has(w) && w.length >= 4 && !GENERIC.has(w))

async function run(label, q) {
  const u = new URL(API)
  u.searchParams.set('search_query', q)
  u.searchParams.set('max_results', '8')
  u.searchParams.set('sortBy', 'relevance')
  u.searchParams.set('sortOrder', 'descending')
  const r = await fetch(u, { headers: { 'User-Agent': 'probe/1.0' } })
  const x = await r.text()
  const total = (/<opensearch:totalResults[^>]*>(\d+)</.exec(x) ?? [])[1]
  console.log(`\n### ${label}  total=${total}`)
  console.log(`   ${q.slice(0, 220)}`)
  for (const e of x.split('<entry>').slice(1)) {
    const t = (/<title>([\s\S]*?)<\/title>/.exec(e) ?? [])[1]?.replace(/\s+/g, ' ').trim()
    console.log(`    · ${t}`)
  }
}

const titles = [
  'ViTacFormer: Learning Cross-Modal Representation for Visuo-Tactile Dexterous Manipulation',
  'RETRO: REthinking Tactile Representation Learning with Material PriOrs',
]
for (const p of titles) {
  const ws = words(p)
  const guard = `(ti:"${p}" OR abs:"${p}" OR ${ws.map((w) => `ti:${w} OR abs:${w}`).join(' OR ')}) AND cat:cs.RO`
  await run('标题保护级 medium（ti/abs 限定）', guard)
  await new Promise((r) => setTimeout(r, 1600))
}
