/**
 * 试验场（Test Bench）浏览器半：环境噪声 / 串音的现场测量页。
 *
 * ── 它解决的问题 ──
 * 「安静房间里识别可以，周围有环境音就不行」这类现象没法靠阅读代码判定，只能在不同
 * 场所实测、把结果摆在一起比。本页面把这件事做成**可重复使用的台面**：选场地 → 按按钮
 * 录一段 → 落盘 → 后台按实时节奏回放真实识别链路 → 得到字错率与行为指标 → 汇总对比。
 * 换一个地方（家里书房 / 公司会议室 / 咖啡厅）就再录一轮，数据自然累积。
 *
 * ── 边界（本阶段刻意的）──
 * 只录音、只测量：不碰 AEC / VAD / ASR 的任何行为，也不做目标说话人隔离。等基线数字出来
 * 再决定要不要上隔离方案，免得「先动手后评估」把变量搅在一起。
 *
 * ── 为什么录音自己起一条链路 ──
 * 测量必须与线上采音口径一致（同一个 AudioWorklet、同样 16k 重采样），但**状态不能共用**：
 * 语音模式的 recorder 有自己的会话生命周期（抢占/让出/端点），借它录音会把测量拖进那套
 * 状态机里。所以这里独立起 AudioContext + worklet 节点，只在「采集口径」上对齐。
 * worklet 源码复用同一份（构建期注入的 __AUDIO_WORKLET__ 字符串），不另写一份解码逻辑。
 */
import * as React from 'react'
import { useEffect, useRef, useState } from 'react'

import { lang, t, useLang } from './i18n.ts'
import { BENCH_SAMPLES, estimateReadSeconds } from './bench-samples.ts'
import { errorText } from './error-text.ts'

/** AudioWorklet 源码（构建期由 esbuild define 注入；asr.ts 亦声明同一全局）。 */
declare const __AUDIO_WORKLET__: string

const BASE_PATH = '/voice-mode'
const SAMPLE_RATE = 16000
/** 页面级上限：120s（与 host 的 BENCH_MAX_SAMPLES 同源）。 */
const MAX_SECONDS = 120
/** 低于此时长不落地（误触按钮不会产生垃圾条目）。 */
const MIN_SECONDS = 0.5

type BenchKind = 'noise' | 'speech'
type BenchCaptureMode = 'chain' | 'raw'
type BenchNoise = 'quiet' | 'talk' | 'media' | 'fan' | 'other'

interface BenchAnalysis {
  at: number
  text: string
  cer: number | null
  refLen: number
  dist: number
  endpoints: number
  onsets: number
  speechMs: number
  firstTextMs: number | null
  audioMs: number
  wallMs: number
  rtf: number
  paceMs: number
  truncated: boolean
}

interface BenchEntry {
  id: string
  createdAt: number
  place: string
  noise: BenchNoise
  kind: BenchKind
  reference: string
  note: string
  captureMode: BenchCaptureMode
  durationMs: number
  analysis: BenchAnalysis | null
}

interface BenchJob {
  id: string
  startedAt: number
  progress: number
}

interface BenchPayload {
  dir?: string
  items: BenchEntry[]
  jobs: BenchJob[]
}

const NOISE_OPTIONS: readonly BenchNoise[] = ['quiet', 'talk', 'media', 'fan', 'other']
/**
 * 枚举 → 文案。刻意写成显式分支而不是「查表 + t(表值)」：
 * 死键扫描（test/settings-effective.test.mjs）只认字面量 `t('…')`，查表形式下这些键
 * 看起来零引用，守卫会（正确地）报死键。守卫不该为间接层让路——改成显式分支，
 * 键的引用关系对静态分析可见。
 */
function noiseLabel(n: BenchNoise): string {
  if (n === 'quiet') return t('benchNoiseQuiet')
  if (n === 'talk') return t('benchNoiseTalk')
  if (n === 'media') return t('benchNoiseMedia')
  if (n === 'fan') return t('benchNoiseFan')
  return t('benchNoiseOther')
}

function kindLabel(k: BenchKind): string {
  return k === 'noise' ? t('benchKindNoise') : t('benchKindSpeech')
}

function modeLabel(m: BenchCaptureMode): string {
  return m === 'chain' ? t('benchModeChain') : t('benchModeRaw')
}

/**
 * 采集约束：chain = 与语音模式同款（asr.ts 里的 getUserMedia 口径），
 * raw = 三项全关（看浏览器 DSP 到底拿走了什么）。
 * NS/AGC 在 chain 里同样关闭——见 asr.ts 的注释：二者的时变非线性会破坏 AEC 线性假设。
 */
function captureConstraints(mode: BenchCaptureMode): MediaStreamConstraints {
  return {
    audio: {
      channelCount: 1,
      echoCancellation: mode === 'chain',
      noiseSuppression: false,
      autoGainControl: false,
    },
  }
}

/**
 * Float32 [-1,1] → 16bit LE（上行二进制载荷；host 侧 decodePcm16 对称）。
 * 返回 ArrayBuffer 而非 Uint8Array：它同时满足 BlobPart 与 fetch body 的类型
 * （Uint8Array<ArrayBufferLike> 两者都进不去）。
 */
function encodePcm16(pcm: Float32Array): ArrayBuffer {
  const out = new ArrayBuffer(pcm.length * 2)
  const view = new DataView(out)
  for (let i = 0; i < pcm.length; i++) {
    const v = Math.max(-1, Math.min(1, pcm[i]))
    view.setInt16(i * 2, Math.round(v < 0 ? v * 0x8000 : v * 0x7fff), true)
  }
  return out
}

/** 本地试听用的 wav（16k 单声道 16bit）。保存前的「先听一遍」不依赖 host。 */
function encodeWavLocal(pcm: Float32Array): Blob {
  const data = encodePcm16(pcm)
  const dataLen = data.byteLength
  const head = new ArrayBuffer(44)
  const view = new DataView(head)
  const ascii = (off: number, s: string): void => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i))
  }
  ascii(0, 'RIFF')
  view.setUint32(4, 36 + dataLen, true)
  ascii(8, 'WAVE')
  ascii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, SAMPLE_RATE, true)
  view.setUint32(28, SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  ascii(36, 'data')
  view.setUint32(40, dataLen, true)
  return new Blob([head, data], { type: 'audio/wav' })
}

/** 拼接 worklet 块（预分配总量，避免逐块数组拷贝的 O(n²)）。 */
function concatChunks(chunks: Float32Array[]): Float32Array {
  let total = 0
  for (const c of chunks) total += c.length
  const out = new Float32Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return out
}

/** 秒数取整显示（0.1 精度）。 */
const asSeconds = (ms: number): string => (ms / 1000).toFixed(1)

/** 百分比显示（一位小数；null 显示破折号）。 */
const asPercent = (v: number | null): string => (v === null ? '—' : `${(v * 100).toFixed(1)}%`)

/** 空记录占位（host 未返回时避免 undefined 扩散）。 */
const EMPTY_PAYLOAD: BenchPayload = { items: [], jobs: [] }

interface Draft {
  pcm: Float32Array
  durationMs: number
  url: string
}

/**
 * 试验场主页面。
 *
 * 单 tab（基线测量）是有意的：先让这一条跑通并产出可信数字，再按需要长第二个 tab
 * （如「目标说话人隔离 A/B」）——tab 骨架留在这里，加一处 TABS 项即可。
 */
export function VoiceBenchPage(): React.ReactElement {
  useLang() // 语言切换即时生效
  const [tab, setTab] = useState<'baseline'>('baseline')
  const [data, setData] = useState<BenchPayload>(EMPTY_PAYLOAD)
  const [place, setPlace] = useState('')
  const [noise, setNoise] = useState<BenchNoise>('quiet')
  const [kind, setKind] = useState<BenchKind>('noise')
  const [mode, setMode] = useState<BenchCaptureMode>('chain')
  const [reference, setReference] = useState('')
  const [sampleId, setSampleId] = useState(BENCH_SAMPLES[0].id)
  const [customOpen, setCustomOpen] = useState(false)
  const [note, setNote] = useState('')
  const [notice, setNotice] = useState('')
  const [busy, setBusy] = useState(false)
  const [recording, setRecording] = useState(false)
  const [elapsedMs, setElapsedMs] = useState(0)
  const [level, setLevel] = useState(0)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [helpOpen, setHelpOpen] = useState(true)

  /** 录音期资源（不走 state：每块都改会触发重渲染）。 */
  const rec = useRef<{
    ctx: AudioContext
    node: AudioWorkletNode
    source: MediaStreamAudioSourceNode
    stream: MediaStream
    chunks: Float32Array[]
    startedAt: number
    timer: number
  } | null>(null)
  /** 试听用的对象 URL（换草稿/卸载时回收）。 */
  const draftUrl = useRef<string | null>(null)

  const load = async (): Promise<void> => {
    try {
      const res = await fetch(`${BASE_PATH}/bench/list`)
      if (!res.ok) return
      const payload = (await res.json()) as BenchPayload
      setData({ dir: payload.dir, items: payload.items ?? [], jobs: payload.jobs ?? [] })
    } catch {
      // 网络抖动：保持上一次视图，不弹错（轮询会再试）
    }
  }

  useEffect(() => {
    void load()
  }, [])

  // 有后台分析在跑时轮询；任务清空即停（不设常驻定时器）。
  useEffect(() => {
    if (data.jobs.length === 0) return
    const timer = window.setInterval(() => void load(), 800)
    return () => window.clearInterval(timer)
  }, [data.jobs.length, load])

  // 卸载清理：录音中/试听 URL 都要收干净（AudioContext 不关会留下占用麦克风的进程句柄）。
  useEffect(() => () => {
    const r = rec.current
    if (r) {
      window.clearInterval(r.timer)
      try {
        r.node.disconnect()
        r.source.disconnect()
      } catch {
        // 已断开
      }
      for (const track of r.stream.getTracks()) track.stop()
      void r.ctx.close().catch(() => undefined)
      rec.current = null
    }
    if (draftUrl.current) URL.revokeObjectURL(draftUrl.current)
  }, [])

  const clearDraft = (): void => {
    if (draftUrl.current) {
      URL.revokeObjectURL(draftUrl.current)
      draftUrl.current = null
    }
    setDraft(null)
  }

  const selectedSample = BENCH_SAMPLES.find((s) => s.id === sampleId) ?? BENCH_SAMPLES[0]
  /** 实际写进参考文本的内容：预设直接取原文，自定义取输入框（去首尾空白）。 */
  const effectiveReference = customOpen ? reference.trim() : selectedSample.text

  /** 参考文本一变，旧草稿就作废——它是照着上一段话录的，留着会算出错误的字错率。 */
  const dropDraftOnTextChange = (): void => {
    if (!draft) return
    clearDraft()
    setNotice(t('benchSampleChanged'))
  }

  const chooseSample = (id: string): void => {
    setSampleId(id)
    setCustomOpen(false)
    dropDraftOnTextChange()
  }

  const nextSample = (): void => {
    const i = BENCH_SAMPLES.findIndex((s) => s.id === selectedSample.id)
    chooseSample(BENCH_SAMPLES[(i + 1) % BENCH_SAMPLES.length].id)
  }

  const toggleCustom = (): void => {
    if (customOpen) {
      setCustomOpen(false)
      dropDraftOnTextChange()
      return
    }
    // 以当前预设为起点，用户只需改要改的部分，不必从空白开始打。
    if (!reference.trim()) setReference(selectedSample.text)
    setCustomOpen(true)
    dropDraftOnTextChange()
  }

  const stopRecording = (): void => {
    const r = rec.current
    if (!r) return
    rec.current = null
    window.clearInterval(r.timer)
    setRecording(false)
    setLevel(0)
    const durationMs = Date.now() - r.startedAt
    try {
      r.node.disconnect()
      r.source.disconnect()
    } catch {
      // 已断开
    }
    for (const track of r.stream.getTracks()) track.stop()
    void r.ctx.close().catch(() => undefined)

    const pcm = concatChunks(r.chunks)
    r.chunks = []
    if (pcm.length < SAMPLE_RATE * MIN_SECONDS) {
      setNotice(t('benchTooShort'))
      setElapsedMs(0)
      return
    }
    const blob = encodeWavLocal(pcm)
    const url = URL.createObjectURL(blob)
    if (draftUrl.current) URL.revokeObjectURL(draftUrl.current)
    draftUrl.current = url
    setDraft({ pcm, durationMs, url })
    setElapsedMs(durationMs)
    setNotice('')
  }

  const startRecording = async (): Promise<void> => {
    setNotice('')
    clearDraft()
    setElapsedMs(0)
    let stream: MediaStream | null = null
    try {
      stream = await navigator.mediaDevices.getUserMedia(captureConstraints(mode))
    } catch {
      setNotice(t('benchMicDenied'))
      return
    }
    let ctx: AudioContext | null = null
    try {
      ctx = new AudioContext()
      await ctx.resume().catch(() => undefined)
      const blobUrl = URL.createObjectURL(new Blob([__AUDIO_WORKLET__], { type: 'text/javascript' }))
      try {
        await ctx.audioWorklet.addModule(blobUrl)
      } finally {
        URL.revokeObjectURL(blobUrl)
      }
      const node = new AudioWorkletNode(ctx, 'voice-capture', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      })
      const source = ctx.createMediaStreamSource(stream)
      const chunks: Float32Array[] = []
      let peak = 0
      node.port.onmessage = (e: MessageEvent<Float32Array>) => {
        const chunk = e.data
        if (!(chunk instanceof Float32Array) || chunk.length === 0) return
        chunks.push(chunk)
        let sum = 0
        for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i]
        const rms = Math.sqrt(sum / chunk.length)
        if (rms > peak) peak = rms
        // 电平表按峰值衰减显示：测量时关心「有没有削顶/太远」，不是实时波形。
        setLevel((prev) => Math.max(rms, prev * 0.85))
      }
      source.connect(node)
      node.connect(ctx.destination) // 保持图活跃；worklet 不写输出 = 静音
      const startedAt = Date.now()
      const timer = window.setInterval(() => {
        const ms = Date.now() - startedAt
        setElapsedMs(ms)
        if (ms >= MAX_SECONDS * 1000) {
          setNotice(t('benchMaxReached'))
          stopRecording()
        }
      }, 200)
      rec.current = { ctx, node, source, stream, chunks, startedAt, timer }
      setRecording(true)
    } catch {
      setNotice(t('benchMicUnavailable'))
      try {
        ctx?.close?.()
      } catch {
        // 已关闭
      }
      for (const track of stream?.getTracks() ?? []) track.stop()
    }
  }

  /** 保存草稿并启动后台分析（两步：先落盘，再让 host 回放）。 */
  const saveDraft = async (): Promise<void> => {
    if (!draft) return
    setBusy(true)
    setNotice('')
    try {
      const params = new URLSearchParams({
        place: place.trim(),
        noise,
        kind,
        reference: kind === 'speech' ? effectiveReference : '',
        note: note.trim(),
        mode,
      })
      const res = await fetch(`${BASE_PATH}/bench/save?${params.toString()}`, {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream' },
        body: encodePcm16(draft.pcm),
      })
      if (!res.ok) {
        setNotice(errorText(await res.json().catch(() => null), 'benchSaveFailed'))
        return
      }
      const saved = (await res.json()) as { item?: BenchEntry }
      const id = saved.item?.id
      if (id) {
        const ar = await fetch(`${BASE_PATH}/bench/analyze?id=${encodeURIComponent(id)}`, { method: 'POST' })
        if (!ar.ok) setNotice(t('benchAnalyzeBusy'))
      }
      clearDraft()
      setElapsedMs(0)
      await load()
    } catch {
      setNotice(t('benchSaveFailed'))
    } finally {
      setBusy(false)
    }
  }

  const analyzeItem = async (id: string): Promise<void> => {
    try {
      const res = await fetch(`${BASE_PATH}/bench/analyze?id=${encodeURIComponent(id)}`, { method: 'POST' })
      if (!res.ok) setNotice(t('benchAnalyzeBusy'))
      await load()
    } catch {
      setNotice(t('benchAnalyzeFailed'))
    }
  }

  const removeItem = async (id: string): Promise<void> => {
    try {
      await fetch(`${BASE_PATH}/bench/delete?id=${encodeURIComponent(id)}`, { method: 'POST' })
      await load()
    } catch {
      setNotice(t('benchAnalyzeFailed'))
    }
  }

  const jobFor = (id: string): BenchJob | undefined => data.jobs.find((j) => j.id === id)

  // ── 汇总：同一「场所 + 噪声类型」的样本聚成一行，给均值（样本少时均值意义有限，故并列显示条数）。
  const summary = ((): Array<{ place: string; noise: BenchNoise; n: number; cerAvg: number | null; onsetsAvg: number | null; endpointsAvg: number | null }> => {
    const groups = new Map<string, { place: string; noise: BenchNoise; n: number; cer: number[]; onsets: number[]; endpoints: number[] }>()
    for (const item of data.items) {
      const a = item.analysis
      if (!a) continue
      const key = `${item.place}\u0000${item.noise}`
      let g = groups.get(key)
      if (!g) {
        g = { place: item.place, noise: item.noise, n: 0, cer: [], onsets: [], endpoints: [] }
        groups.set(key, g)
      }
      g.n++
      if (a.cer !== null) g.cer.push(a.cer)
      g.onsets.push(a.onsets)
      g.endpoints.push(a.endpoints)
    }
    const avg = (xs: number[]): number | null => (xs.length === 0 ? null : xs.reduce((s, x) => s + x, 0) / xs.length)
    return [...groups.values()]
      .map((g) => ({ ...g, cerAvg: avg(g.cer), onsetsAvg: avg(g.onsets), endpointsAvg: avg(g.endpoints) }))
      .sort((a, b) => (a.place || '\uffff').localeCompare(b.place || '\uffff') || a.noise.localeCompare(b.noise))
  })()

  return (
    <div style={styles.root}>
      <div style={styles.header}>
        <div>
          <div style={styles.title}>{t('benchTitle')}</div>
          <div style={styles.subtitle}>{t('benchSubtitle')}</div>
        </div>
        <button type="button" style={styles.ghostBtn} onClick={() => void load()}>
          {t('benchRefresh')}
        </button>
      </div>

      <div role="tablist" aria-label={t('benchTitle')} style={styles.tabBar}>
        <button
          type="button"
          role="tab"
          aria-selected={tab === 'baseline'}
          onClick={() => setTab('baseline')}
          style={{ ...styles.tab, ...(tab === 'baseline' ? styles.tabActive : null) }}
        >
          {t('benchTabBaseline')}
        </button>
      </div>

      {/* ── 操作说明：常驻在页面上，换人换场地也不需要另找文档 ── */}
      <section style={styles.card}>
        <button type="button" style={styles.sectionToggle} onClick={() => setHelpOpen((v) => !v)} aria-expanded={helpOpen}>
          <span>{t('benchHelpTitle')}</span>
          <span style={styles.chevron}>{helpOpen ? '▾' : '▸'}</span>
        </button>
        {helpOpen && (
          <div style={styles.helpBody}>
            <ol style={styles.helpList}>
              <li>{t('benchHelpStep1')}</li>
              <li>{t('benchHelpStep2')}</li>
              <li>{t('benchHelpStep3')}</li>
              <li>{t('benchHelpStep4')}</li>
            </ol>
            <div style={styles.helpHead}>{t('benchHelpMetricTitle')}</div>
            <ul style={styles.helpList}>
              <li>{t('benchHelpMetricCer')}</li>
              <li>{t('benchHelpMetricOnsets')}</li>
              <li>{t('benchHelpMetricEndpoints')}</li>
              <li>{t('benchHelpMetricRtf')}</li>
            </ul>
            <div style={styles.helpHead}>{t('benchHelpPlanTitle')}</div>
            <ul style={styles.helpList}>
              <li>{t('benchHelpPlanQuiet')}</li>
              <li>{t('benchHelpPlanTalk')}</li>
              <li>{t('benchHelpPlanMedia')}</li>
              <li>{t('benchHelpPlanFan')}</li>
            </ul>
            {data.dir && <div style={styles.helpData}>{t('benchHelpDataDir')} {data.dir}</div>}
          </div>
        )}
      </section>

      {/* ── 录制面板 ── */}
      <section style={styles.card}>
        <div style={styles.fieldGrid}>
          <label style={styles.field}>
            <span style={styles.fieldLabel}>{t('benchPlaceLabel')}</span>
            <input
              style={styles.input}
              value={place}
              placeholder={t('benchPlacePlaceholder')}
              onChange={(e) => setPlace(e.target.value)}
            />
          </label>
          <label style={styles.field}>
            <span style={styles.fieldLabel}>{t('benchNoiseLabel')}</span>
            <select style={styles.input} value={noise} onChange={(e) => setNoise(e.target.value as BenchNoise)}>
              {NOISE_OPTIONS.map((n) => (
                <option key={n} value={n}>
                  {noiseLabel(n)}
                </option>
              ))}
            </select>
          </label>
          <label style={styles.field}>
            <span style={styles.fieldLabel}>{t('benchKindLabel')}</span>
            <select style={styles.input} value={kind} onChange={(e) => setKind(e.target.value as BenchKind)}>
              {(['noise', 'speech'] as const).map((k) => (
                <option key={k} value={k}>
                  {kindLabel(k)}
                </option>
              ))}
            </select>
          </label>
          <label style={styles.field}>
            <span style={styles.fieldLabel}>{t('benchModeLabel')}</span>
            <select style={styles.input} value={mode} onChange={(e) => setMode(e.target.value as BenchCaptureMode)}>
              {(['chain', 'raw'] as const).map((m) => (
                <option key={m} value={m}>
                  {modeLabel(m)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <div style={styles.hint}>{kind === 'noise' ? t('benchKindNoiseHint') : t('benchKindSpeechHint')}</div>
        {kind === 'speech' && (
          <div style={styles.sampleCard}>
            <div style={styles.sampleHead}>
              <span style={styles.fieldLabel}>{t('benchSampleLabel')}</span>
              <span style={styles.sampleMeta}>
                {t('benchSampleTaken', {
                  seconds: estimateReadSeconds(customOpen ? reference : selectedSample.text),
                })}
              </span>
            </div>
            <div style={styles.sampleBar}>
              <select
                style={{ ...styles.input, flex: 1, minWidth: 180 }}
                value={selectedSample.id}
                aria-label={t('benchSampleLabel')}
                disabled={recording}
                onChange={(e) => chooseSample(e.target.value)}
              >
                {BENCH_SAMPLES.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title[lang()]}
                  </option>
                ))}
              </select>
              <button type="button" style={styles.ghostBtn} onClick={nextSample} disabled={recording}>
                {t('benchSampleNext')}
              </button>
              <button type="button" style={styles.ghostBtn} onClick={toggleCustom} disabled={recording}>
                {customOpen ? t('benchSampleUsePreset') : t('benchSampleCustom')}
              </button>
            </div>
            {customOpen ? (
              <label style={styles.field}>
                <span style={styles.fieldLabel}>{t('benchReferenceLabel')}</span>
                <textarea
                  style={{ ...styles.input, minHeight: 84, resize: 'vertical', lineHeight: 1.7 }}
                  value={reference}
                  placeholder={t('benchReferencePlaceholder')}
                  onChange={(e) => setReference(e.target.value)}
                />
                <span style={styles.hint}>{t('benchSampleCustomHint')}</span>
              </label>
            ) : (
              <>
                <div style={styles.hint}>{selectedSample.hint[lang()]}</div>
                <div style={styles.sampleText}>{selectedSample.text}</div>
              </>
            )}
          </div>
        )}
        <label style={styles.field}>
          <span style={styles.fieldLabel}>{t('benchNoteLabel')}</span>
          <input
            style={styles.input}
            value={note}
            placeholder={t('benchNotePlaceholder')}
            onChange={(e) => setNote(e.target.value)}
          />
        </label>
        <div style={styles.hint}>{t('benchModeHint')}</div>

        <div style={styles.recordRow}>
          {!recording ? (
            <button type="button" style={styles.recordBtn} onClick={() => void startRecording()} disabled={busy}>
              {t('benchRecordStart')}
            </button>
          ) : (
            <button type="button" style={{ ...styles.recordBtn, ...styles.recordBtnStop }} onClick={stopRecording}>
              {t('benchRecordStop')}
            </button>
          )}
          <div style={styles.meter} aria-hidden="true">
            <div style={{ ...styles.meterFill, width: `${Math.min(100, Math.round(level * 320))}%` }} />
          </div>
          <div style={styles.timer}>
            {recording ? `${t('benchRecording')} ${asSeconds(elapsedMs)}s` : `${t('benchDuration')} ${asSeconds(elapsedMs)}s`}
          </div>
        </div>

        {draft && !recording && (
          <div style={styles.draftRow}>
            <audio src={draft.url} controls style={styles.audio} />
            <button type="button" style={styles.primaryBtn} onClick={() => void saveDraft()} disabled={busy}>
              {busy ? t('benchSaving') : t('benchSaveAnalyze')}
            </button>
            <button type="button" style={styles.ghostBtn} onClick={clearDraft} disabled={busy}>
              {t('benchRerecord')}
            </button>
          </div>
        )}
        {notice && <div style={styles.notice}>{notice}</div>}
      </section>

      {/* ── 汇总对比 ── */}
      <section style={styles.card}>
        <div style={styles.sectionHead}>{t('benchSummaryTitle')}</div>
        {summary.length === 0 ? (
          <div style={styles.hint}>{t('benchSummaryEmpty')}</div>
        ) : (
          <table style={styles.table}>
            <thead>
              <tr>
                <th style={styles.th}>{t('benchColPlace')}</th>
                <th style={styles.th}>{t('benchNoiseLabel')}</th>
                <th style={styles.thNum}>{t('benchSummaryCount')}</th>
                <th style={styles.thNum}>{t('benchColCer')}</th>
                <th style={styles.thNum}>{t('benchColOnsets')}</th>
                <th style={styles.thNum}>{t('benchColEndpoints')}</th>
              </tr>
            </thead>
            <tbody>
              {summary.map((g) => (
                <tr key={`${g.place}\u0000${g.noise}`}>
                  <td style={styles.td}>{g.place || t('benchPlaceUnknown')}</td>
                  <td style={styles.td}>{noiseLabel(g.noise)}</td>
                  <td style={styles.tdNum}>{g.n}</td>
                  <td style={styles.tdNum}>{asPercent(g.cerAvg)}</td>
                  <td style={styles.tdNum}>{g.onsetsAvg === null ? '—' : g.onsetsAvg.toFixed(1)}</td>
                  <td style={styles.tdNum}>{g.endpointsAvg === null ? '—' : g.endpointsAvg.toFixed(1)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {/* ── 测量记录 ── */}
      <section style={styles.card}>
        <div style={styles.sectionHead}>{t('benchListTitle')}</div>
        {data.items.length === 0 ? (
          <div style={styles.hint}>{t('benchEmpty')}</div>
        ) : (
          <table style={styles.table}>
            <thead>
              <tr>
                <th style={styles.th}>{t('benchColTime')}</th>
                <th style={styles.th}>{t('benchColPlace')}</th>
                <th style={styles.th}>{t('benchNoiseLabel')}</th>
                <th style={styles.th}>{t('benchKindLabel')}</th>
                <th style={styles.thNum}>{t('benchColDuration')}</th>
                <th style={styles.thNum}>{t('benchColCer')}</th>
                <th style={styles.thNum}>{t('benchColOnsets')}</th>
                <th style={styles.thNum}>{t('benchColEndpoints')}</th>
                <th style={styles.th} />
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => {
                const a = item.analysis
                const job = jobFor(item.id)
                return (
                  <React.Fragment key={item.id}>
                    <tr>
                      <td style={styles.td}>{new Date(item.createdAt).toLocaleString()}</td>
                      <td style={styles.td}>{item.place || t('benchPlaceUnknown')}</td>
                      <td style={styles.td}>{noiseLabel(item.noise)}</td>
                      <td style={styles.td}>
                        {kindLabel(item.kind)}
                        {item.kind === 'speech' && !item.reference ? ` · ${t('benchNoReference')}` : ''}
                      </td>
                      <td style={styles.tdNum}>{asSeconds(item.durationMs)}s</td>
                      <td style={styles.tdNum}>{a ? asPercent(a.cer) : '—'}</td>
                      <td style={styles.tdNum}>{a ? a.onsets : '—'}</td>
                      <td style={styles.tdNum}>{a ? a.endpoints : '—'}</td>
                      <td style={styles.tdActions}>
                        <audio
                          src={`${BASE_PATH}/bench/audio?id=${encodeURIComponent(item.id)}`}
                          controls
                          preload="none"
                          style={styles.audioSmall}
                        />
                        {job ? (
                          <span style={styles.badge}>{`${t('benchAnalyzing')} ${Math.round(job.progress * 100)}%`}</span>
                        ) : (
                          <button type="button" style={styles.linkBtn} onClick={() => void analyzeItem(item.id)}>
                            {a ? t('benchReanalyze') : t('benchAnalyze')}
                          </button>
                        )}
                        <button type="button" style={styles.linkBtnDanger} onClick={() => void removeItem(item.id)}>
                          {t('benchDelete')}
                        </button>
                      </td>
                    </tr>
                    {a && (
                      <tr>
                        <td style={styles.tdDetail} colSpan={9}>
                          <div style={styles.detailText}>
                            {a.text ? a.text : t('benchNoText')}
                            {a.truncated ? ` · ${t('benchTruncated')}` : ''}
                            {` · RTF ${a.rtf.toFixed(2)}`}
                            {a.firstTextMs !== null ? ` · ${t('benchColFirstText')} ${a.firstTextMs}ms` : ''}
                            {item.note ? ` · ${item.note}` : ''}
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                )
              })}
            </tbody>
          </table>
        )}
      </section>
    </div>
  )
}

/** 侧边栏图标（与 gantt/worktable 同尺寸约定：18px，active 时描边加粗）。 */
export function BenchGlyph({ size = 18, active = false }: { size?: number; active?: boolean }): React.ReactElement {
  return React.createElement(
    'svg',
    {
      width: size,
      height: size,
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      strokeWidth: active ? 2 : 1.8,
      strokeLinecap: 'round',
      strokeLinejoin: 'round',
      'aria-hidden': 'true',
      style: { display: 'block', opacity: active ? 1 : 0.85 },
    },
    React.createElement('path', { d: 'M3 14h3l2 4h3l3-9h3l2 5h2' }),
    React.createElement('circle', { cx: 18.5, cy: 19.5, r: 1.6 }),
  )
}

/**
 * 样式集中在底部：全是内联对象，不用外部 CSS——本插件不注入全局样式表
 * （client.tsx 既有 UI 同样走内联），避免与宿主/其他插件的选择器打架。
 * 颜色一律取宿主主题变量（--dsw-alias-*），深色模式自动跟随。
 */
const styles: Record<string, React.CSSProperties> = {
  root: {
    display: 'flex',
    flexDirection: 'column',
    gap: 14,
    padding: '18px 22px 40px',
    height: '100%',
    overflowY: 'auto',
    boxSizing: 'border-box',
    color: 'var(--dsw-alias-label-primary)',
    fontSize: 13,
  },
  header: { display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 12 },
  title: { fontSize: 18, fontWeight: 600 },
  subtitle: { marginTop: 4, color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: 1.5 },
  tabBar: { display: 'flex', gap: 4, borderBottom: '1px solid var(--dsw-alias-border-l3)' },
  tab: {
    padding: '7px 14px',
    border: 'none',
    background: 'transparent',
    color: 'var(--dsw-alias-label-secondary)',
    cursor: 'pointer',
    fontSize: 13,
    borderBottom: '2px solid transparent',
    marginBottom: -1,
  },
  tabActive: { color: 'var(--dsw-alias-label-primary)', borderBottomColor: 'var(--dsw-alias-label-primary)', fontWeight: 600 },
  card: {
    border: '1px solid var(--dsw-alias-border-l3)',
    borderRadius: 10,
    padding: 14,
    display: 'flex',
    flexDirection: 'column',
    gap: 10,
  },
  sectionHead: { fontWeight: 600, fontSize: 13 },
  sectionToggle: {
    display: 'flex',
    justifyContent: 'space-between',
    alignItems: 'center',
    background: 'transparent',
    border: 'none',
    color: 'inherit',
    padding: 0,
    cursor: 'pointer',
    fontWeight: 600,
    fontSize: 13,
  },
  chevron: { color: 'var(--dsw-alias-label-secondary)' },
  helpBody: { display: 'flex', flexDirection: 'column', gap: 8, lineHeight: 1.6 },
  helpHead: { fontWeight: 600, color: 'var(--dsw-alias-label-primary)' },
  helpList: { margin: 0, paddingLeft: 20, color: 'var(--dsw-alias-label-secondary)' },
  helpData: { color: 'var(--dsw-alias-label-caption)', fontSize: 11, wordBreak: 'break-all' },
  fieldGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 10 },
  field: { display: 'flex', flexDirection: 'column', gap: 4 },
  fieldLabel: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)' },
  input: {
    padding: '6px 8px',
    borderRadius: 6,
    border: '1px solid var(--dsw-alias-border-l3)',
    background: 'var(--dsw-alias-bg-base)',
    color: 'inherit',
    fontSize: 13,
    fontFamily: 'inherit',
  },
  hint: { fontSize: 12, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5 },
  sampleCard: {
    display: 'flex',
    flexDirection: 'column',
    gap: 8,
    padding: 12,
    borderRadius: 8,
    border: '1px dashed var(--dsw-alias-border-l3)',
  },
  sampleHead: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' },
  sampleMeta: { fontSize: 11, color: 'var(--dsw-alias-label-caption)' },
  sampleBar: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
  sampleText: {
    padding: '10px 12px',
    borderLeft: '3px solid var(--dsw-alias-state-business-primary, #3b82f6)',
    background: 'var(--dsw-alias-bg-base)',
    borderRadius: 6,
    fontSize: 15,
    lineHeight: 1.8,
    letterSpacing: 0.2,
    userSelect: 'text',
  },
  recordRow: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
  recordBtn: {
    padding: '9px 18px',
    borderRadius: 8,
    border: 'none',
    background: 'var(--dsw-alias-label-primary)',
    color: 'var(--dsw-alias-bg-base)',
    fontWeight: 600,
    cursor: 'pointer',
    fontSize: 13,
  },
  recordBtnStop: { background: 'var(--dsw-alias-state-error-primary, #c0392b)', color: '#fff' },
  meter: {
    flex: 1,
    minWidth: 120,
    height: 8,
    borderRadius: 4,
    background: 'var(--dsw-alias-border-l3)',
    overflow: 'hidden',
  },
  meterFill: { height: '100%', background: 'var(--dsw-alias-state-business-primary, #3b82f6)', transition: 'width 80ms linear' },
  timer: { fontVariantNumeric: 'tabular-nums', color: 'var(--dsw-alias-label-secondary)', fontSize: 12 },
  draftRow: { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
  audio: { height: 32, maxWidth: 260 },
  audioSmall: { height: 26, maxWidth: 150 },
  primaryBtn: {
    padding: '7px 14px',
    borderRadius: 7,
    border: 'none',
    background: 'var(--dsw-alias-state-business-primary, #3b82f6)',
    color: '#fff',
    fontWeight: 600,
    cursor: 'pointer',
    fontSize: 12,
  },
  ghostBtn: {
    padding: '6px 12px',
    borderRadius: 7,
    border: '1px solid var(--dsw-alias-border-l3)',
    background: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
    fontSize: 12,
  },
  notice: { fontSize: 12, color: 'var(--dsw-alias-state-error-primary, #c0392b)' },
  table: { width: '100%', borderCollapse: 'collapse', fontSize: 12 },
  th: { textAlign: 'left', padding: '6px 8px', borderBottom: '1px solid var(--dsw-alias-border-l3)', color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 },
  thNum: { textAlign: 'right', padding: '6px 8px', borderBottom: '1px solid var(--dsw-alias-border-l3)', color: 'var(--dsw-alias-label-secondary)', fontWeight: 500 },
  td: { padding: '6px 8px', borderBottom: '1px solid var(--dsw-alias-border-l3)' },
  tdNum: { padding: '6px 8px', borderBottom: '1px solid var(--dsw-alias-border-l3)', textAlign: 'right', fontVariantNumeric: 'tabular-nums' },
  tdDetail: { padding: '0 8px 8px', borderBottom: '1px solid var(--dsw-alias-border-l3)' },
  tdActions: { padding: '6px 8px', borderBottom: '1px solid var(--dsw-alias-border-l3)', display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
  linkBtn: { background: 'transparent', border: 'none', color: 'var(--dsw-alias-state-business-primary, #3b82f6)', cursor: 'pointer', padding: 0, fontSize: 12 },
  linkBtnDanger: { background: 'transparent', border: 'none', color: 'var(--dsw-alias-state-error-primary, #c0392b)', cursor: 'pointer', padding: 0, fontSize: 12 },
  badge: { color: 'var(--dsw-alias-label-secondary)', fontSize: 11 },
  detailText: { color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.5, fontFamily: 'var(--ds-font-family-code, monospace)', fontSize: 11 },
}
