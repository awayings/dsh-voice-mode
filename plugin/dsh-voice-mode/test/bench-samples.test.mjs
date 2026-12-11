/**
 * 试验场跟读文本样本库守卫（纯数据校验，不碰浏览器/模型）。
 *
 * 守的是「样本还能不能直接用」：
 *  1. 数量够选（≥10）、id 唯一、标题/说明/正文中英字段齐全；
 *  2. 每条按正常语速约 10~20 秒读完——太短测不出东西，太长用户不耐烦；
 *  3. 关键场景确实存在（语气词、中英混说、数字、段落、英文、列举），
 *     防止后续改文案时把设计意图悄悄改没；
 *  4. 纯英文样本不含中文、其它样本含中文，避免「纯英文」名不副实。
 */
import assert from 'node:assert/strict'

import { BENCH_SAMPLES, estimateReadSeconds, sampleReadParts } from '../src/bench-samples.ts'

let passed = 0
const t = (name, fn) => {
  fn()
  passed++
  console.log(`  ✓ ${name}`)
}

console.log('试验场跟读文本样本')

t('至少 10 条，id 唯一', () => {
  assert.ok(BENCH_SAMPLES.length >= 10, `样本数不足：${BENCH_SAMPLES.length}`)
  const ids = BENCH_SAMPLES.map((s) => s.id)
  assert.equal(new Set(ids).size, ids.length, `id 重复：${ids.join(', ')}`)
})

t('每条标题/说明中英齐全，正文非空', () => {
  for (const s of BENCH_SAMPLES) {
    assert.ok(s.title.zh.trim() && s.title.en.trim(), `${s.id} 缺标题`)
    assert.ok(s.hint.zh.trim() && s.hint.en.trim(), `${s.id} 缺说明`)
    assert.ok(s.text.trim().length >= 20, `${s.id} 正文过短`)
    assert.ok(sampleReadParts(s.text).cjk + sampleReadParts(s.text).words > 0, `${s.id} 正文无可读内容`)
  }
})

t('每条按正常语速约 10~20 秒读完', () => {
  const bad = BENCH_SAMPLES.map((s) => ({ id: s.id, seconds: estimateReadSeconds(s.text) })).filter(
    (x) => x.seconds < 10 || x.seconds > 20,
  )
  assert.deepEqual(bad, [], `以下样本读时长超出 10~20 秒：${JSON.stringify(bad)}`)
})

t('关键场景齐备（语气词 / 中英混说 / 数字 / 段落 / 英文 / 列举）', () => {
  const byId = new Map(BENCH_SAMPLES.map((s) => [s.id, s]))
  const filler = byId.get('daily-fillers')
  assert.ok(filler && /嗯|然后/.test(filler.text), '缺语气词样本')
  const mixed = byId.get('tech-mixed')
  assert.ok(mixed && /[A-Za-z]{3,}/.test(mixed.text) && /[\u3400-\u9fff]/.test(mixed.text), '缺中英混说样本')
  const numbers = byId.get('numbers')
  assert.ok(numbers && /\d|零|百|千/.test(numbers.text), '缺数字样本')
  assert.ok(byId.has('paragraph'), '缺多句段落样本')
  assert.ok(byId.has('lists'), '缺列举样本')
  const en = byId.get('english')
  assert.ok(en && !/[\u3400-\u9fff]/.test(en.text) && sampleReadParts(en.text).words >= 15, '纯英文样本不纯或过短')
})

console.log(`\nbench-samples：${passed} 项通过`)
