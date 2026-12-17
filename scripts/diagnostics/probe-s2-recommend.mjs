// 诊断用：验证 Semantic Scholar 的“相似论文”推荐接口（以真实 arXiv id 为种子）。
const seeds = ['arXiv:2505.14319', 'arXiv:2401.12024', 'arXiv:2506.15953']
for (const s of seeds) {
  const u = `https://api.semanticscholar.org/recommendations/v1/papers/forpaper/${encodeURIComponent(s)}?limit=8&fields=title,year,citationCount,externalIds`
  const r = await fetch(u, { headers: { 'User-Agent': 'dsh-reader-probe/1.0' } })
  console.log(`\n### seed ${s}  HTTP ${r.status}`)
  if (!r.ok) { console.log('  ' + (await r.text()).slice(0, 200)); continue }
  const j = await r.json()
  for (const p of j.recommendedPapers ?? []) {
    console.log(`   [${p.year}] (${p.citationCount}★) ${p.title}  arxiv=${p.externalIds?.ArXiv ?? '-'}`)
  }
  await new Promise((res) => setTimeout(res, 1200))
}

// 批量取论文元数据（用于把库里的论文变成种子）
const u2 = 'https://api.semanticscholar.org/graph/v1/paper/batch?fields=title,year,abstract,citationCount,externalIds'
const r2 = await fetch(u2, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ ids: ['arXiv:2505.14319', 'arXiv:2401.12024'] }),
})
console.log(`\n### batch  HTTP ${r2.status}`)
if (r2.ok) {
  const j2 = await r2.json()
  for (const p of j2) console.log(`   ${p?.title} | abstract=${p?.abstract ? p.abstract.length + '字' : '无'}`)
}
