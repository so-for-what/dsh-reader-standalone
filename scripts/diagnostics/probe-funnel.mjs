// 漏斗设计探针：拉 1000 条后，本地按标题/摘要粗筛各规则的留存率与样例。
const API = 'https://export.arxiv.org/api/query'
const GENERIC = new Set([
  'force', 'based', 'vision', 'arrays', 'array', 'sensing', 'sensor',
  'flexible', 'learning', 'model', 'models', 'system', 'systems', 'data',
  'method', 'methods', 'approach', 'framework', 'towards', 'toward', 'using',
  'use', 'real', 'large', 'multi', 'new', 'object', 'objects', 'robot',
  'robots', 'task', 'tasks', 'paper', 'deep', 'neural', 'networks', 'network',
  'world', 'action', 'policy', 'control', 'manipulation', 'dexterous',
])
const STOP = new Set(['a', 'an', 'the', 'of', 'for', 'and', 'or', 'in', 'on', 'with', 'to', 'from', 'at', 'by', 'via', 'over', 'under', 'its', 'their', 'our', 'this', 'that', 'is', 'are', 'was', 'were', 'be', 'been', 'as', 'it', 'we', 'can', 'do'])
const signal = (p) => p.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w !== '' && !STOP.has(w) && w.length >= 4 && !GENERIC.has(w))

const PHRASES = ['visuotactile world model', 'tactile world model', 'visuotactile representation learning']
const SIGNAL = [...new Set(PHRASES.flatMap(signal))]
console.log('短语:', PHRASES.join(' | '))
console.log('高信号词:', SIGNAL.join(', '), '\n')

const SEARCH = `(${PHRASES.map((p) => `(all:"${p}" OR ${signal(p).map((w) => `all:${w}`).join(' OR ')})`).join(' OR ')}) AND cat:cs.RO`
const u = new URL(API)
u.searchParams.set('search_query', SEARCH)
u.searchParams.set('max_results', '1000')
u.searchParams.set('sortBy', 'relevance')
u.searchParams.set('sortOrder', 'descending')
console.log('拉取中…')
console.log('查询:', SEARCH, '\n')
const t0 = Date.now()
let xml = ''
for (let attempt = 1; attempt <= 4; attempt += 1) {
  const res = await fetch(u, { headers: { 'User-Agent': 'probe/1.0' } })
  if (!res.ok) {
    console.log(`  第 ${attempt} 次：HTTP ${res.status} ${(await res.text()).slice(0, 200)}`)
    await new Promise((r) => setTimeout(r, 5000 * attempt))
    continue
  }
  xml = await res.text()
  if (/<entry>/.test(xml)) break
  console.log(`  第 ${attempt} 次：非 Atom 响应 → ${xml.slice(0, 300)}`)
  await new Promise((r) => setTimeout(r, 5000 * attempt))
}
console.log(`拿到 ${(xml.length / 1024).toFixed(0)} KB，用时 ${Date.now() - t0}ms\n`)

const rows = xml.split('<entry>').slice(1).map((c) => {
  const e = c.split('</entry>')[0]
  return {
    title: (/<title>([\s\S]*?)<\/title>/.exec(e) ?? [])[1]?.replace(/\s+/g, ' ').trim() ?? '',
    abstract: (/<summary>([\s\S]*?)<\/summary>/.exec(e) ?? [])[1]?.replace(/\s+/g, ' ').trim() ?? '',
    date: (/<published>(.*?)<\/published>/.exec(e) ?? [])[1]?.slice(0, 10) ?? '',
  }
})
console.log(`解析出 ${rows.length} 条\n`)

const has = (text, w) => text.toLowerCase().includes(w)
const inTitle = (r, w) => has(r.title, w)
const inEither = (r, w) => has(r.title, w) || has(r.abstract, w)

const rules = [
  ['标题含 ≥1 个高信号词', (r) => SIGNAL.some((w) => inTitle(r, w))],
  ['标题含 ≥2 个高信号词', (r) => SIGNAL.filter((w) => inTitle(r, w)).length >= 2],
  ['标题含 visuotactile 或 tactile', (r) => inTitle(r, 'visuotactile') || inTitle(r, 'tactile')],
  ['标题含「触觉类」词', (r) => ['visuotactile', 'tactile', 'touch', 'haptic'].some((w) => inTitle(r, w))],
  ['标题或摘要含 ≥2 个高信号词', (r) => SIGNAL.filter((w) => inEither(r, w)).length >= 2],
  ['标题或摘要含 visuotactile/tactile', (r) => ['visuotactile', 'tactile'].some((w) => inEither(r, w))],
]
for (const [label, fn] of rules) {
  const kept = rows.filter(fn)
  console.log(`【${label}】留存 ${kept.length}/${rows.length}（${(kept.length / rows.length * 100).toFixed(0)}%）`)
  for (const r of kept.slice(0, 4)) console.log(`    · [${r.date}] ${r.title}`)
  console.log()
}

console.log('--- 前 20 条（未筛，相关度排序）---')
for (const r of rows.slice(0, 20)) console.log(`  [${r.date}] ${r.title}`)
console.log('\n--- 第 501-520 条（相关度排序的下半部分还是不是对口的？）---')
for (const r of rows.slice(500, 520)) console.log(`  [${r.date}] ${r.title}`)
