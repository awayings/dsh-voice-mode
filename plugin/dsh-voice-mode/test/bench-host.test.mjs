/**
 * 试验场 host 半单测（离线纯逻辑，不碰真模型）：
 *  1. 字错率口径（归一化 / 编辑距离 / 参考为空 / 代理对）；
 *  2. wav 编解码往返与坏输入；
 *  3. 落盘存储（保存 / 列举 / 读取 / 删除 / 目录穿越 / 超长拒收 / 枚举兜底）；
 *  4. 真实链路回放的指标统计（用假 runtime 打脚本，验证分段计数与文本拼接）。
 *
 * 为什么用假 runtime：本测试要守的是**统计口径**（端点怎么数、文本怎么拼、onsets 怎么判），
 * 不是模型精度。真模型留给 scripts/bench-asr.mjs 与真机实测。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  BENCH_MAX_ANALYZE_SAMPLES,
  BENCH_MAX_SAMPLES,
  BENCH_RATE,
  cerOf,
  createBench,
  decodePcm16,
  decodeWav,
  editDistance,
  encodePcm16,
  encodeWav,
  normalizeForCer,
} from '../src/bench-host.ts'

let passed = 0
const t = async (name, fn) => {
  await fn()
  passed++
  console.log(`  ✓ ${name}`)
}

/** 造一段静音/正弦（只用于体积与编解码，不参与识别）。 */
const tone = (n, amp = 0.2) => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * 440 * i) / BENCH_RATE))

const tmpDirs = []
const mkTmp = () => {
  const d = mkdtempSync(join(tmpdir(), 'dshvm-bench-'))
  tmpDirs.push(d)
  return d
}

// ── 1. 字错率 ────────────────────────────────────────────────────────────────
await t('归一化：去空白/标点/符号、全角转半角、小写', () => {
  assert.equal(normalizeForCer('你好，世界。'), '你好世界')
  assert.equal(normalizeForCer('  Hello, World!  '), 'helloworld')
  assert.equal(normalizeForCer('ＡＢＣ　１２３'), 'abc123') // 全角字母/空格/数字
})

await t('编辑距离：空串 / 等长 / 插入 / 删除 / 代理对', () => {
  assert.equal(editDistance('', 'abc'), 3)
  assert.equal(editDistance('abc', ''), 3)
  assert.equal(editDistance('abc', 'abc'), 0)
  assert.equal(editDistance('abc', 'abd'), 1)
  assert.equal(editDistance('ac', 'abc'), 1)
  assert.equal(editDistance('abc', 'ac'), 1)
  // 代理对按码位算：一个 emoji 的增删只算 1 次编辑（按 UTF-16 单元会算 2 次）
  assert.equal(editDistance('a😀b', 'ab'), 1)
})

await t('字错率：完全一致 0；错 1 字 = 1/字数；参考为空返回 null', () => {
  assert.deepEqual(cerOf('今天天气不错', '今天天气不错'), { cer: 0, dist: 0, refLen: 6 })
  const r = cerOf('今天天气不错', '今天天气很错')
  assert.equal(r.refLen, 6)
  assert.equal(r.dist, 1) // 只差「不」→「很」一处替换
  assert.ok(Math.abs(r.cer - 1 / 6) < 1e-9)
  const empty = cerOf('', '随便说点什么')
  assert.equal(empty.cer, null)
  assert.equal(empty.refLen, 0)
})

await t('字错率：标点/空白差异不计错（归一化后相同）', () => {
  assert.equal(cerOf('你好，世界', '你好世界。').cer, 0)
})

// ── 2. wav 编解码 ────────────────────────────────────────────────────────────
await t('PCM16 编解码往返（含负值与削顶）', () => {
  const src = Float32Array.from([0, 0.5, -0.5, 1, -1, 2, -2])
  const back = decodePcm16(encodePcm16(src))
  assert.equal(back.length, src.length)
  assert.ok(Math.abs(back[1] - 0.5) < 1e-3)
  assert.ok(Math.abs(back[2] + 0.5) < 1e-3)
  // 越界值必须被夹到 ±1，不得回绕成反相噪声
  assert.ok(back[5] > 0.99 && back[6] < -0.99)
})

await t('wav 往返：头部合法、样本一致', () => {
  const pcm = tone(1600)
  const wav = encodeWav(pcm)
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF')
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE')
  assert.equal(wav.readUInt32LE(24), BENCH_RATE) // 采样率
  assert.equal(wav.readUInt16LE(22), 1) // 单声道
  const back = decodeWav(wav)
  assert.ok(back)
  assert.equal(back.length, pcm.length)
  for (let i = 0; i < 100; i++) assert.ok(Math.abs(back[i] - pcm[i]) < 1e-3)
})

await t('wav 解码：坏输入一律 null（不抛）', () => {
  assert.equal(decodeWav(Buffer.alloc(10)), null)
  assert.equal(decodeWav(Buffer.alloc(100)), null) // 全零：无 RIFF
  const bad = encodeWav(tone(64))
  bad.writeUInt16LE(8, 34) // 位深改成 8
  assert.equal(decodeWav(bad), null)
})

// ── 3. 存储 ──────────────────────────────────────────────────────────────────
await t('保存 → 列举 → 读取 → 删除（含 wav 落盘）', async () => {
  const dir = mkTmp()
  const bench = createBench({ dir, asr: { feed: async () => ({ text: '' }), reset: () => {} } })
  const pcm = tone(BENCH_RATE) // 1s
  const saved = await bench.save({ place: '家里书房', noise: 'quiet', kind: 'noise', reference: '', note: 'n', captureMode: 'chain', pcm })
  assert.match(saved.id, /^b-[0-9a-z]+-[0-9a-z]+$/)
  assert.equal(saved.durationMs, 1000)
  assert.equal(saved.analysis, null)
  assert.equal(readdirSync(dir).length, 2) // json + wav
  assert.ok(await bench.readWav(saved.id))
  assert.equal((await bench.list()).length, 1)
  assert.equal((await bench.read(saved.id))?.place, '家里书房')
  assert.equal(await bench.remove(saved.id), true)
  assert.equal((await bench.list()).length, 0)
  assert.equal(await bench.read(saved.id), null)
  assert.equal(await bench.remove(saved.id), false)
})

await t('列举按时间倒序（新记录在前）', async () => {
  const dir = mkTmp()
  let clock = 1000
  const bench = createBench({
    dir,
    asr: { feed: async () => ({ text: '' }), reset: () => {} },
    now: () => (clock += 1000),
  })
  const a = await bench.save({ place: 'A', noise: 'quiet', kind: 'noise', reference: '', note: '', captureMode: 'chain', pcm: tone(160) })
  const b = await bench.save({ place: 'B', noise: 'quiet', kind: 'noise', reference: '', note: '', captureMode: 'chain', pcm: tone(160) })
  assert.deepEqual((await bench.list()).map((x) => x.id), [b.id, a.id])
})

await t('目录穿越：非法 id 一律拒绝（读/删/wav 都不碰 fs）', async () => {
  const dir = mkTmp()
  const bench = createBench({ dir, asr: { feed: async () => ({ text: '' }), reset: () => {} } })
  for (const bad of ['../etc/passwd', 'b-1-1/../../x', 'b-../../x', '', 'b-', 'B-11-22']) {
    assert.equal(await bench.read(bad), null, `read ${bad}`)
    assert.equal(await bench.remove(bad), false, `remove ${bad}`)
    assert.equal(await bench.wavPath(bad), null, `wavPath ${bad}`)
    assert.equal(await bench.readWav(bad), null, `readWav ${bad}`)
  }
})

await t('超长录音拒收（>120s）与空录音拒收', async () => {
  const dir = mkTmp()
  const bench = createBench({ dir, asr: { feed: async () => ({ text: '' }), reset: () => {} } })
  const tooLong = new Float32Array(BENCH_MAX_SAMPLES + 1)
  await assert.rejects(() => bench.save({ place: '', noise: 'quiet', kind: 'noise', reference: '', note: '', captureMode: 'chain', pcm: tooLong }))
  await assert.rejects(() => bench.save({ place: '', noise: 'quiet', kind: 'noise', reference: '', note: '', captureMode: 'chain', pcm: new Float32Array(0) }))
})

await t('枚举兜底：非法 noise/kind/mode 落默认值，文本超长截断', async () => {
  const dir = mkTmp()
  const bench = createBench({ dir, asr: { feed: async () => ({ text: '' }), reset: () => {} } })
  const saved = await bench.save({
    place: 'x'.repeat(500),
    noise: 'nope',
    kind: 'nope',
    reference: 'r'.repeat(5000),
    note: 'n'.repeat(5000),
    captureMode: 'nope',
    pcm: tone(160),
  })
  assert.equal(saved.noise, 'other')
  assert.equal(saved.kind, 'noise')
  assert.equal(saved.captureMode, 'chain')
  assert.equal(saved.place.length, 120)
  assert.equal(saved.reference.length, 2000)
  assert.equal(saved.note.length, 500)
})

await t('损坏的 json 文件：跳过而不是整体失败', async () => {
  const dir = mkTmp()
  const bench = createBench({ dir, asr: { feed: async () => ({ text: '' }), reset: () => {} } })
  const good = await bench.save({ place: 'ok', noise: 'quiet', kind: 'noise', reference: '', note: '', captureMode: 'chain', pcm: tone(160) })
  writeFileSync(join(dir, 'b-zzzzzz-zzzzzz.json'), '{ not json')
  assert.deepEqual((await bench.list()).map((x) => x.id), [good.id])
})

// ── 4. 真实链路回放的统计口径 ────────────────────────────────────────────────
/**
 * 造一个按脚本应答的假 runtime：第 i 次 partial 用 script[i] 应答（超出脚本给空）。
 *
 * final 调用复述**上一条 partial 的文本**（可用 script[i].finalText 覆盖）——这正是真实
 * runtime 的语义（定稿返回该段文本），若让 final 返回空，端点段落的文本与 CER 就全丢了。
 */
function fakeAsr(script, onReset) {
  let i = 0
  let last = {}
  const calls = []
  return {
    calls,
    runtime: {
      feed: async (sid, samples, final, offset, epoch, manual) => {
        calls.push({ sid, len: samples.length, final, offset, epoch, manual })
        if (final) return { text: last.finalText ?? last.text ?? '' }
        last = script[i] ?? {}
        i++
        return last
      },
      reset: (sid) => onReset?.(sid),
    },
  }
}

await t('回放：端点即 final 并换 epoch，文本按段拼接；onsets 计语音起始次数', async () => {
  const dir = mkTmp()
  // 4 次 partial：第 2 次起有文本，第 3 次 false→true 再算一次起始，第 4 次端点
  const { runtime, calls } = fakeAsr([
    { isSpeech: false, text: '' },
    { isSpeech: true, text: '你好' },
    { isSpeech: false, text: '你好' },
    { isSpeech: true, text: '你好世界', endpoint: true },
  ])
  const bench = createBench({ dir, asr: runtime, sleep: async () => {} })
  // 4 块 audio = 4×1024 样本
  const pcm = tone(1024 * 4)
  const saved = await bench.save({ place: 'p', noise: 'quiet', kind: 'speech', reference: '你好世界', note: '', captureMode: 'chain', pcm })
  const a = await bench.analyzeNow(saved.id, { paceMs: 0 })
  assert.ok(a)
  assert.equal(a.endpoints, 1)
  assert.equal(a.onsets, 2) // false→true 两次
  assert.equal(a.cer, 0)
  assert.equal(a.paceMs, 0)
  assert.equal(a.truncated, false)
  // 端点那次必须带 final=true 且 epoch 已推进
  const finalCall = calls.find((c) => c.final)
  assert.ok(finalCall)
  assert.equal(finalCall.epoch, 0)
  assert.equal(finalCall.manual, true) // manual 打断模式下必须放行，否则空结果
  assert.equal((await bench.read(saved.id))?.analysis?.text, '你好世界')
})

await t('回放：纯噪声样本 onsets 全 0 时误触发为 0', async () => {
  const dir = mkTmp()
  const { runtime } = fakeAsr([{ isSpeech: false }, { isSpeech: false }, { isSpeech: false }, { isSpeech: false }])
  const bench = createBench({ dir, asr: runtime, sleep: async () => {} })
  const saved = await bench.save({ place: 'p', noise: 'quiet', kind: 'noise', reference: '', note: '', captureMode: 'chain', pcm: tone(1024 * 4) })
  const a = await bench.analyzeNow(saved.id, { paceMs: 0 })
  assert.ok(a)
  assert.equal(a.onsets, 0)
  assert.equal(a.endpoints, 0)
  assert.equal(a.cer, null) // 纯噪声无参考文本
})

await t('回放：超过 60s 截断并如实登记 truncated', async () => {
  const dir = mkTmp()
  const { runtime } = fakeAsr([])
  const bench = createBench({ dir, asr: runtime, sleep: async () => {} })
  const pcm = new Float32Array(BENCH_MAX_ANALYZE_SAMPLES + 1024 * 10)
  const saved = await bench.save({ place: 'p', noise: 'quiet', kind: 'noise', reference: '', note: '', captureMode: 'chain', pcm })
  const a = await bench.analyzeNow(saved.id, { paceMs: 0 })
  assert.ok(a)
  assert.equal(a.truncated, true)
  assert.equal(a.audioMs, Math.round((BENCH_MAX_ANALYZE_SAMPLES / BENCH_RATE) * 1000))
})

await t('回放：feed 抛错时返回 null 且 reset 仍被调用（不留残段）', async () => {
  const dir = mkTmp()
  let resetCalls = 0
  const runtime = {
    feed: async () => {
      throw new Error('model rebuilt')
    },
    reset: () => {
      resetCalls++
    },
  }
  const bench = createBench({ dir, asr: runtime, sleep: async () => {} })
  const saved = await bench.save({ place: 'p', noise: 'quiet', kind: 'noise', reference: '', note: '', captureMode: 'chain', pcm: tone(2048) })
  assert.equal(await bench.analyzeNow(saved.id, { paceMs: 0 }), null)
  assert.equal(resetCalls, 1)
  assert.equal((await bench.read(saved.id))?.analysis, null) // 失败不写脏结果
})

await t('后台分析：并发只允许一条，结束后 jobs 清空', async () => {
  const dir = mkTmp()
  const { runtime } = fakeAsr([])
  let release
  const gate = new Promise((r) => {
    release = r
  })
  const gated = {
    feed: async () => {
      await gate
      return {}
    },
    reset: () => {},
  }
  const bench = createBench({ dir, asr: gated, sleep: async () => {} })
  const a = await bench.save({ place: 'p', noise: 'quiet', kind: 'noise', reference: '', note: '', captureMode: 'chain', pcm: tone(2048) })
  const b = await bench.save({ place: 'q', noise: 'quiet', kind: 'noise', reference: '', note: '', captureMode: 'chain', pcm: tone(2048) })
  assert.equal((await bench.analyze(a.id)).started, true)
  const second = await bench.analyze(b.id)
  assert.equal(second.started, false)
  assert.equal(second.busy, a.id)
  assert.equal(bench.jobs().length, 1)
  release()
  // 让后台 promise 走完（analyze 内部不等待，这里轮询到 jobs 清空）
  const deadline = Date.now() + 5000
  while (bench.jobs().length > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5))
  assert.equal(bench.jobs().length, 0)
  assert.ok((await bench.read(a.id))?.analysis) // 结果已落盘
  void runtime
})

await t('分析未知 id：不启动、返回 404 语义（busy 为空）', async () => {
  const dir = mkTmp()
  const bench = createBench({ dir, asr: { feed: async () => ({}), reset: () => {} } })
  assert.deepEqual(await bench.analyze('b-nope-nope'), { started: false, busy: '' })
  assert.equal(bench.jobs().length, 0)
})

for (const d of tmpDirs) rmSync(d, { recursive: true, force: true })
console.log(`bench-host：${passed} 项通过`)
