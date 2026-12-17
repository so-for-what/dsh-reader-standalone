// 诊断用：对比 arXiv / OpenAlex / Semantic Scholar 三种检索后端在同一个需求上的召回质量。
const NEED = 'tactile representation learning'

async function timed(label, fn) {
  const t0 = Date.now()
  try { await fn() } catch (e) { console.log(`\n### ${label}\n  失败: ${e.message}`) }
  console.log(`   (${Date.now() - t0}ms)`)
}

await timed('OpenAlex: search（自带相关度）', async () => {
  const u = new URL('https://api.openalex.org/works')
  u.searchParams.set('search', NEED)
  u.searchParams.set('per-page', '10')
  u.searchParams.set('mailto', 'probe@example.com')
  const r = await fetch(u)
  if (!r.ok) { console.log(`\n### OpenAlex\n  HTTP ${r.status}`); return }
  const j = await r.json()
  console.log(`\n### OpenAlex: search  总命中=${j.meta?.count}`)
  for (const w of j.results ?? []) {
    console.log(`   [${w.publication_year}] (${w.cited_by_count}★) ${w.title}`)
  }
})

await timed('OpenAlex: 近1年 + 相关度', async () => {
  const u = new URL('https://api.openalex.org/works')
  u.searchParams.set('search', NEED)
  u.searchParams.set('filter', 'from_publication_date:2026-01-01')
  u.searchParams.set('per-page', '10')
  const r = await fetch(u)
  if (!r.ok) { console.log(`  HTTP ${r.status}`); return }
  const j = await r.json()
  console.log(`  总命中=${j.meta?.count}`)
  for (const w of j.results ?? []) console.log(`   [${w.publication_year}] (${w.cited_by_count}★) ${w.title}`)
})

await timed('Semantic Scholar: relevance search', async () => {
  const u = new URL('https://api.semanticscholar.org/graph/v1/paper/search')
  u.searchParams.set('query', NEED)
  u.searchParams.set('limit', '10')
  u.searchParams.set('fields', 'title,year,citationCount,externalIds')
  const r = await fetch(u, { headers: { 'User-Agent': 'dsh-reader-probe/1.0' } })
  if (!r.ok) { console.log(`\n### S2\n  HTTP ${r.status}`); return }
  const j = await r.json()
  console.log(`\n### Semantic Scholar  总命中=${j.total}`)
  for (const p of j.data ?? []) console.log(`   [${p.year}] (${p.citationCount}★) ${p.title}  arxiv=${p.externalIds?.ArXiv ?? '-'}`)
})

await timed('Semantic Scholar: 推荐接口（以某篇为种子）', async () => {
  const u = 'https://api.semanticscholar.org/recommendations/v1/papers/forpaper/arXiv:2505.05538?limit=10&fields=title,year'
  const r = await fetch(u)
  if (!r.ok) { console.log(`  HTTP ${r.status}`); return }
  const j = await r.json()
  for (const p of j.recommendedPapers ?? []) console.log(`   [${p.year}] ${p.title}`)
})
