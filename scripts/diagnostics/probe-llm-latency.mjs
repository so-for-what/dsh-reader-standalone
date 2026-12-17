// 量一次「标题筛」调用的真实延迟，判断瓶颈是网关还是并发度。
const BASE = process.env.LLM_BASE_URL ?? 'http://localhost:4000'
const KEY = process.env.DEEPSEEK_API_KEY ?? ''

const titles = Array.from({ length: 100 }, (_, i) => `${i}. [2026-07-01] Visuotactile world model study number ${i} for dexterous manipulation`).join('\n')
const system = '你是文献初筛助手。用户有一个研究方向，下面是一批候选论文的标题。请挑出最可能属于该方向的至多 9 条。只输出一个 JSON 数组，元素是标题的序号（从 0 开始），不要任何解释。'

async function one(model, tag) {
  const t0 = Date.now()
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
    body: JSON.stringify({ model, messages: [{ role: 'system', content: system }, { role: 'user', content: `研究方向：visuotactile world model\n\n候选标题：\n${titles}` }], stream: false, max_tokens: 300 }),
  })
  const j = await res.json()
  const u = j.usage ?? {}
  console.log(`  ${tag} ${model}: ${Date.now() - t0}ms  prompt=${u.prompt_tokens} completion=${u.completion_tokens}  status=${res.status}`)
}

for (const model of ['deepseek-flash', 'qwen3.8-flash-next']) {
  console.log(`\n--- ${model} 串行 3 次 ---`)
  for (let i = 0; i < 3; i += 1) await one(model, `#${i + 1}`)
  console.log(`--- ${model} 并发 4 次 ---`)
  const t0 = Date.now()
  await Promise.all([0, 1, 2, 3].map((i) => one(model, `并发#${i + 1}`)))
  console.log(`  4 次并发总耗时 ${Date.now() - t0}ms`)
}
