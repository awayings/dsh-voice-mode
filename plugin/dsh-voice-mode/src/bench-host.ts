/**
 * 试验场（Test Bench）host 半：测量素材落盘 + 「真实链路回放」分析。
 *
 * 为什么需要它：环境噪声 / 串音对识别的影响只能靠**实测**说话，而实测必须可重复、
 * 跨场所可比、指标口径稳定。本模块只做三件事：
 *   1. 把浏览器录到的 PCM 存成标准 wav（16k 单声道 16bit）+ 一条 JSON 元数据；
 *   2. 拿存下来的 wav **回放真实识别链路**（同一个 AsrRuntime、同一个端点 VAD、
 *      同一套确认窗口），产出识别文本与行为指标；
 *   3. 给 CER（字错率）一个与 scripts/bench-asr.mjs 同口径的实现。
 *
 * ── 为什么不自己写一套解码 ──
 * 基线要回答的是「**现在这套链路**在嘈杂环境里表现如何」。自己另起一套离线解码
 * 得到的数字不能代表线上行为（端点确认窗口、VAD 阈值、SenseVoice 定稿都会不同）。
 * 因此分析**直接复用** index.ts 里那个唯一的 AsrRuntime 实例：模型已在内存，不额外
 * 占一份显存/内存，也顺带保证「测的就是跑的」。
 *
 * ── 为什么按实时节奏回放 ──
 * 端点判定含**墙钟**成分（`pendingEndpoint.at + confirmMs`，confirmMs 200~800ms）。
 * 全速灌数据时墙钟几乎不动，端点会被推迟到「处理时间」而非「音频时间」上触发，
 * 分段次数随之失真。故默认按录音时长 1:1 回放（64ms 音频 / 64ms 墙钟），
 * 与线上 partial 上行节拍一致；分析耗时 ≈ 录音时长，所以走后台任务 + 轮询，
 * 不长时间占住一个 HTTP 请求（反代读超时会掐断长连接）。
 *
 * ── 本阶段边界 ──
 * 只录音、只测量，**不改动** AEC / VAD / ASR 的任何行为（不做目标说话人隔离）。
 */

import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import type { AsrRuntime } from './asr-host.ts'

/** 采样率（全链路统一 16k；AudioWorklet 已在音频线程重采样到位）。 */
export const BENCH_RATE = 16000
/** 回放块大小：1024 样本 = 64ms，与 AudioWorklet 输出块一致。 */
export const BENCH_CHUNK = 1024
/** 单条录音上限（样本数）：120s。超过直接拒收，避免长录音撑爆内存与目录。 */
export const BENCH_MAX_SAMPLES = BENCH_RATE * 120
/** 单次分析上限（样本数）：分析按实时节奏跑，超过 60s 对体验无益，尾部截断并如实登记。 */
export const BENCH_MAX_ANALYZE_SAMPLES = BENCH_RATE * 60

/** 样本类型：纯噪声（人不说话）/ 有人说话（要对照参考文本）。 */
export type BenchKind = 'noise' | 'speech'
/** 采集口径：chain = 与语音模式同款约束（echoCancellation 开、NS/AGC 关）；raw = 全关。 */
export type BenchCaptureMode = 'chain' | 'raw'
/** 噪声类型标签（与 UI 下拉一致；'other' 为兜底）。 */
export type BenchNoise = 'quiet' | 'talk' | 'media' | 'fan' | 'other'

/** 一次回放的行为指标（全部由真实链路产出，不做估算）。 */
export interface BenchAnalysis {
  /** 分析完成时刻（ms）。 */
  at: number
  /** 链路最终识别文本（按端点分段拼接）。 */
  text: string
  /** 字错率 0~1（无参考文本时为 null）。 */
  cer: number | null
  /** 参考文本归一化后的字数。 */
  refLen: number
  /** 编辑距离（字级）。 */
  dist: number
  /** 端点次数（链路判定「这句话说完了」的次数）。 */
  endpoints: number
  /** 语音起始次数（VAD isSpeech 由假转真的次数）；纯噪声样本下即「误触发次数」。 */
  onsets: number
  /** VAD 判为语音的累计时长（ms），按块数 × 64ms 估算。 */
  speechMs: number
  /** 首个非空识别结果的到达时刻（相对回放起点，ms）；无识别为 null。 */
  firstTextMs: number | null
  /** 实际参与分析的音频时长（ms，可能因上限被截断）。 */
  audioMs: number
  /** 分析墙钟耗时（ms）。 */
  wallMs: number
  /** 实时率 = 分析墙钟 / 音频时长（1.0 ≈ 实时；<1 快于实时）。 */
  rtf: number
  /** 回放节奏（ms/块）；0 表示全速。 */
  paceMs: number
  /** 音频是否因上限被截断（by design，如实登记）。 */
  truncated: boolean
}

/** 落盘的一条测量记录（`<id>.json` 即本结构；音频在同名 `.wav`）。 */
export interface BenchEntry {
  id: string
  createdAt: number
  /** 场所标签（自由文本，如「家里书房」「公司会议室」）。 */
  place: string
  noise: BenchNoise
  kind: BenchKind
  /** 参考文本（kind=speech 时用于算 CER）。 */
  reference: string
  note: string
  captureMode: BenchCaptureMode
  /** 录音时长（ms）。 */
  durationMs: number
  /** 分析结果；未分析为 null。 */
  analysis: BenchAnalysis | null
}

/** 分析进度（只在内存，不落盘：进程重启即视为未分析）。 */
export interface BenchJob {
  id: string
  startedAt: number
  /** 0~1；按已回放音频比例估算。 */
  progress: number
}

/** 落盘输入（来自 HTTP 层，已做类型校验）。 */
export interface BenchSaveInput {
  place: string
  noise: BenchNoise
  kind: BenchKind
  reference: string
  note: string
  captureMode: BenchCaptureMode
  /** 16k 单声道 f32 PCM。 */
  pcm: Float32Array
}

/** 分析依赖（注入以便单测：不碰真模型、不真睡）。 */
export interface BenchDeps {
  /** 数据目录（`<id>.json` + `<id>.wav`）。 */
  dir: string
  /** 真实识别 runtime（feeds 走与线上完全相同的入口）。 */
  asr: Pick<AsrRuntime, 'feed' | 'reset'>
  now?: () => number
  sleep?: (ms: number) => Promise<void>
}

/** 分析节奏：默认 64ms/块 = 实时；单测可传 0 全速。 */
export interface BenchAnalyzeOptions {
  paceMs?: number
  /** 分段回调（UI 轮询进度用；不是必须）。 */
  onProgress?: (progress: number) => void
}

const NOISES: readonly BenchNoise[] = ['quiet', 'talk', 'media', 'fan', 'other']
const KINDS: readonly BenchKind[] = ['noise', 'speech']
const MODES: readonly BenchCaptureMode[] = ['chain', 'raw']

/**
 * id 形态白名单：仅本模块生成的 id 才允许拼进文件路径（防目录穿越）。
 * 字符集只有 [0-9a-z] 与两个连字符，天然不含 `/` 与 `.`；长度给足余量（时间戳 base36
 * 段在测试的假时钟下可能很短，卡死下限会让记录写进去却读不回来——单测已按住这点）。
 */
const ID_RE = /^b-[0-9a-z]{1,16}-[0-9a-z]{1,24}$/

let idSalt = 0

/** 随机后缀（不用 node:crypto：这里只需要防同毫秒碰撞，不需要密码学强度）。 */
function randSuffix(): string {
  return Math.random().toString(36).slice(2, 8).padEnd(6, '0')
}

/** 生成记录 id（时间基 + 计数器 + 随机段，规避同毫秒碰撞）。 */
function makeId(now: number): string {
  idSalt = (idSalt + 1) % 1_679_616
  const stamp = now.toString(36)
  const salt = idSalt.toString(36).padStart(4, '0')
  return `b-${stamp}-${salt}${randSuffix()}`
}

/** 字错率的归一化：全角转半角、小写、去空白/标点/符号（中英混排都按字符算）。 */
export function normalizeForCer(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]/gu, '')
}

/**
 * 字级编辑距离（Levenshtein，按 Unicode 码位而非 UTF-16 单元，避免代理对算错）。
 * 两行滚动数组：O(min(n,m)) 空间。
 */
export function editDistance(a: string, b: string): number {
  const left = Array.from(a)
  const right = Array.from(b)
  if (left.length === 0) return right.length
  if (right.length === 0) return left.length
  let prev = new Array<number>(right.length + 1)
  let cur = new Array<number>(right.length + 1)
  for (let j = 0; j <= right.length; j++) prev[j] = j
  for (let i = 1; i <= left.length; i++) {
    cur[0] = i
    for (let j = 1; j <= right.length; j++) {
      const cost = left[i - 1] === right[j - 1] ? 0 : 1
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost)
    }
    const swap = prev
    prev = cur
    cur = swap
  }
  return prev[right.length]
}

/** 字错率：编辑距离 / 参考字数（参考为空时返回 null——没有分母就没有意义）。 */
export function cerOf(reference: string, hypothesis: string): { cer: number | null; dist: number; refLen: number } {
  const ref = normalizeForCer(reference)
  const hyp = normalizeForCer(hypothesis)
  if (ref.length === 0) return { cer: null, dist: editDistance(ref, hyp), refLen: 0 }
  const dist = editDistance(ref, hyp)
  return { cer: dist / ref.length, dist, refLen: ref.length }
}

/** f32 [-1,1] → 16bit LE 字节（写 wav / 上行二进制共用）。 */
export function encodePcm16(pcm: Float32Array): Buffer {
  const out = Buffer.allocUnsafe(pcm.length * 2)
  for (let i = 0; i < pcm.length; i++) {
    const v = Math.max(-1, Math.min(1, pcm[i]))
    out.writeInt16LE(Math.round(v < 0 ? v * 0x8000 : v * 0x7fff), i * 2)
  }
  return out
}

/** 16bit LE 字节 → f32（HTTP 上行解码）。 */
export function decodePcm16(buf: Buffer): Float32Array {
  const n = Math.floor(buf.length / 2)
  const out = new Float32Array(n)
  for (let i = 0; i < n; i++) out[i] = buf.readInt16LE(i * 2) / 0x8000
  return out
}

/** 44 字节 RIFF 头 + PCM 载荷（16k 单声道 16bit；播放与外部工具都直接认）。 */
export function encodeWav(pcm: Float32Array): Buffer {
  const data = encodePcm16(pcm)
  const head = Buffer.alloc(44)
  head.write('RIFF', 0, 'ascii')
  head.writeUInt32LE(36 + data.length, 4)
  head.write('WAVE', 8, 'ascii')
  head.write('fmt ', 12, 'ascii')
  head.writeUInt32LE(16, 16) // fmt 块长度
  head.writeUInt16LE(1, 20) // PCM
  head.writeUInt16LE(1, 22) // 单声道
  head.writeUInt32LE(BENCH_RATE, 24)
  head.writeUInt32LE(BENCH_RATE * 2, 28) // 字节率
  head.writeUInt16LE(2, 32) // 块对齐
  head.writeUInt16LE(16, 34) // 位深
  head.write('data', 36, 'ascii')
  head.writeUInt32LE(data.length, 40)
  return Buffer.concat([head, data])
}

/**
 * 解析 16bit PCM wav 的 data 块。只认本模块写出的形态（单声道 16bit），
 * 其余一律 null——试验场的素材都由本插件录制，不需要通用解码器。
 */
export function decodeWav(buf: Buffer): Float32Array | null {
  if (buf.length < 44) return null
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null
  if (buf.readUInt16LE(20) !== 1 || buf.readUInt16LE(34) !== 16) return null
  // 顺序扫块：容忍将来在前面插入 LIST/fact 之类附加块。
  let off = 12
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4)
    const size = buf.readUInt32LE(off + 4)
    const body = off + 8
    if (id === 'data') {
      const end = Math.min(body + size, buf.length)
      return decodePcm16(buf.subarray(body, end))
    }
    off = body + size + (size % 2)
  }
  return null
}

/** 场所/参考文本等自由文本的长度上限（超长截断，不报错——录制本身更贵）。 */
function clampText(v: unknown, max: number): string {
  const s = typeof v === 'string' ? v : ''
  return s.length > max ? s.slice(0, max) : s
}

/** 类型守卫：把 HTTP 层的任意字符串收窄成枚举。 */
function pick<T extends string>(v: unknown, allowed: readonly T[], fallback: T): T {
  return typeof v === 'string' && (allowed as readonly string[]).includes(v) ? (v as T) : fallback
}

/**
 * 试验场接口。**全部异步**：宿主是单线程事件循环，同步读一条几 MB 的 wav 会卡住
 * SSE 心跳与 ASR 上行；目录列举也用异步版，避免慢盘拖住整帧。
 */
export interface Bench {
  /** 全部记录（按创建时间倒序；损坏文件跳过不抛）。 */
  list(): Promise<BenchEntry[]>
  /** 落盘一条录音，返回新记录。 */
  save(input: BenchSaveInput): Promise<BenchEntry>
  /** 读一条（不存在/损坏返回 null）。 */
  read(id: string): Promise<BenchEntry | null>
  /** wav 绝对路径（id 非法或文件不存在返回 null）。 */
  wavPath(id: string): Promise<string | null>
  /** wav 原始字节（回放路由直接下发；不存在返回 null）。 */
  readWav(id: string): Promise<Buffer | null>
  /** 删除一条（连同 wav）。 */
  remove(id: string): Promise<boolean>
  /** 启动后台分析；同一时刻只允许一个（runtime 是共享资源）。 */
  analyze(id: string, opts?: BenchAnalyzeOptions): Promise<{ started: boolean; busy?: string }>
  /** 进行中的任务（UI 轮询进度）。 */
  jobs(): BenchJob[]
  /** 直接分析一条（单测与离线脚本用；不经过后台任务表）。 */
  analyzeNow(id: string, opts?: BenchAnalyzeOptions): Promise<BenchAnalysis | null>
}

/**
 * 创建试验场实例。
 *
 * 目录布局刻意扁平（`<id>.json` + `<id>.wav`）：素材量级是「几十条」，不值得上数据库，
 * 也让用户可以直接把目录拷走做二次分析。
 */
export function createBench(deps: BenchDeps): Bench {
  const now = deps.now ?? (() => Date.now())
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const dir = deps.dir
  const active = new Map<string, BenchJob>()

  const jsonPath = (id: string): string => join(dir, `${id}.json`)
  const wavFile = (id: string): string => join(dir, `${id}.wav`)

  /** 惰性建目录（每次写都幂等调用，省掉构造期的同步 IO 与首次写失败窗口）。 */
  const ensureDir = (): Promise<string | undefined> => mkdir(dir, { recursive: true })

  const readEntry = async (id: string): Promise<BenchEntry | null> => {
    if (!ID_RE.test(id)) return null
    try {
      const raw = JSON.parse(await readFile(jsonPath(id), 'utf8')) as BenchEntry
      if (!raw || raw.id !== id) return null
      return raw
    } catch {
      return null
    }
  }

  const writeEntry = async (entry: BenchEntry): Promise<void> => {
    await writeFile(jsonPath(entry.id), JSON.stringify(entry, null, 2), { encoding: 'utf8', mode: 0o600 })
  }

  const list = async (): Promise<BenchEntry[]> => {
    let names: string[] = []
    try {
      names = await readdir(dir)
    } catch {
      return []
    }
    const out: BenchEntry[] = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const entry = await readEntry(name.slice(0, -5))
      if (entry) out.push(entry)
    }
    out.sort((a, b) => b.createdAt - a.createdAt)
    return out
  }

  const save = async (input: BenchSaveInput): Promise<BenchEntry> => {
    const pcm = input.pcm
    if (!(pcm instanceof Float32Array) || pcm.length === 0) throw new Error('empty pcm')
    if (pcm.length > BENCH_MAX_SAMPLES) throw new Error('recording too long')
    const at = now()
    const entry: BenchEntry = {
      id: makeId(at),
      createdAt: at,
      place: clampText(input.place, 120).trim(),
      noise: pick(input.noise, NOISES, 'other'),
      kind: pick(input.kind, KINDS, 'noise'),
      reference: clampText(input.reference, 2000).trim(),
      note: clampText(input.note, 500).trim(),
      captureMode: pick(input.captureMode, MODES, 'chain'),
      durationMs: Math.round((pcm.length / BENCH_RATE) * 1000),
      analysis: null,
    }
    await ensureDir()
    await writeFile(wavFile(entry.id), encodeWav(pcm), { mode: 0o600 })
    await writeEntry(entry)
    return entry
  }

  const readWav = async (id: string): Promise<Buffer | null> => {
    if (!ID_RE.test(id)) return null
    try {
      return await readFile(wavFile(id))
    } catch {
      return null
    }
  }

  const wavPath = async (id: string): Promise<string | null> => {
    const buf = await readWav(id)
    return buf ? wavFile(id) : null
  }

  const remove = async (id: string): Promise<boolean> => {
    const entry = await readEntry(id)
    if (!entry) return false
    active.delete(id)
    for (const p of [jsonPath(id), wavFile(id)]) {
      try {
        await rm(p)
      } catch {
        // 已被删除/无权限：记录本身已不可读，忽略
      }
    }
    return true
  }

  /**
   * 回放一段 PCM 走真实链路。
   *
   * 关键点（与线上一致，别改）：
   *  - 每块**重发整段**（offset=0）：host 侧按 `seg.fed` 跳过已喂部分，等价于线上
   *    「全量重发」路径；本调用在进程内，不产生序列化开销。
   *  - manualPressed 恒 true：设置了 manual 打断模式时 feed 会直接拒收未按住的帧，
   *    试验场的回放没有「按住」概念，必须显式放行，否则全是空结果。
   *  - 端点出现即 final 并换 epoch：线上客户端正是这么做的（端点 → 定稿 → 新段），
   *    否则分段文本会串在一起，CER 与分段次数都不可信。
   */
  const runAnalysis = async (entry: BenchEntry, opts: BenchAnalyzeOptions): Promise<BenchAnalysis | null> => {
    const wav = await readWav(entry.id)
    if (!wav) return null
    const pcm = decodeWav(wav)
    if (!pcm || pcm.length === 0) return null
    const truncated = pcm.length > BENCH_MAX_ANALYZE_SAMPLES
    const audio = truncated ? pcm.subarray(0, BENCH_MAX_ANALYZE_SAMPLES) : pcm
    const paceMs = opts.paceMs ?? Math.round((BENCH_CHUNK / BENCH_RATE) * 1000)
    // 会话 id 带随机段：同一条记录重复分析不会撞上一次的 segments/finalized 缓存。
    const sid = `bench-${entry.id}-${randSuffix()}`
    const startedAt = now()
    const transcripts: string[] = []
    let endpoints = 0
    let onsets = 0
    let speechFrames = 0
    let firstTextMs: number | null = null
    let prevSpeech = false
    let segStart = 0
    let epoch = 0
    try {
      for (let i = Math.min(BENCH_CHUNK, audio.length); i <= audio.length; i += BENCH_CHUNK) {
        const cur = audio.subarray(segStart, i)
        const r = await deps.asr.feed(sid, cur, false, 0, epoch, true)
        if (r.isSpeech === true) {
          speechFrames++
          if (!prevSpeech) onsets++
          prevSpeech = true
        } else if (r.isSpeech === false) {
          prevSpeech = false
        }
        if (firstTextMs === null && r.text) firstTextMs = now() - startedAt
        if (r.endpoint) {
          const fin = await deps.asr.feed(sid, audio.subarray(segStart, i), true, 0, epoch, true)
          if (fin.text) transcripts.push(fin.text)
          endpoints++
          epoch++
          segStart = i
        }
        opts.onProgress?.(Math.min(1, i / audio.length))
        if (paceMs > 0) await sleep(paceMs)
      }
      // 尾段定稿：不足一块的余量 + 最后一段未端点的话。
      if (segStart < audio.length) {
        const fin = await deps.asr.feed(sid, audio.subarray(segStart, audio.length), true, 0, epoch, true)
        if (fin.text) transcripts.push(fin.text)
      }
    } catch {
      // 解码异常（模型被热重建/卸载）：返回 null，UI 侧显示「分析失败，可重试」
      return null
    } finally {
      deps.asr.reset(sid)
    }
    const wallMs = now() - startedAt
    const text = transcripts.join('')
    const { cer, dist, refLen } = cerOf(entry.reference, text)
    return {
      at: now(),
      text,
      cer,
      refLen,
      dist,
      endpoints,
      onsets,
      speechMs: Math.round((speechFrames * BENCH_CHUNK * 1000) / BENCH_RATE),
      firstTextMs,
      audioMs: Math.round((audio.length / BENCH_RATE) * 1000),
      wallMs,
      rtf: audio.length > 0 ? wallMs / ((audio.length / BENCH_RATE) * 1000) : 0,
      paceMs,
      truncated,
    }
  }

  const analyzeNow = async (id: string, opts: BenchAnalyzeOptions = {}): Promise<BenchAnalysis | null> => {
    const entry = await readEntry(id)
    if (!entry) return null
    const analysis = await runAnalysis(entry, opts)
    if (!analysis) return null
    const fresh = await readEntry(id)
    if (!fresh) return null // 分析期间被删除：不要复活记录
    fresh.analysis = analysis
    await writeEntry(fresh)
    return analysis
  }

  const analyze = async (id: string, opts: BenchAnalyzeOptions = {}): Promise<{ started: boolean; busy?: string }> => {
    if (active.size > 0) {
      const running = active.keys().next().value
      return { started: false, busy: running ?? '' }
    }
    const entry = await readEntry(id)
    if (!entry) return { started: false, busy: '' }
    const job: BenchJob = { id, startedAt: now(), progress: 0 }
    active.set(id, job)
    const progress = opts.onProgress
    void analyzeNow(id, {
      ...opts,
      onProgress: (p) => {
        job.progress = p
        progress?.(p)
      },
    })
      .catch(() => null)
      .finally(() => {
        active.delete(id)
      })
    return { started: true }
  }

  const jobs = (): BenchJob[] => [...active.values()]

  return { list, save, read: readEntry, wavPath, readWav, remove, analyze, jobs, analyzeNow }
}

/**
 * 二进制请求体收集（试验场录音上行用）。
 *
 * 与 index.ts 的 collectBody（UTF-8 字符串、16KB 上限）刻意分开：录音是 MB 级二进制，
 * 不能按 utf8 解码（会丢帧），也不该共用 16KB 的 JSON 上限。
 */
export function collectBinary(
  req: import('node:http').IncomingMessage,
  maxBytes: number,
  onTooLarge: () => void,
  onBody: (buf: Buffer) => void,
): void {
  const chunks: Buffer[] = []
  let received = 0
  let tooLarge = false
  req.on('data', (c: Buffer) => {
    if (tooLarge) return
    received += c.length
    if (received > maxBytes) {
      tooLarge = true
      onTooLarge()
      // 与 collectBody 同一收口：先止读，响应 flush 后再销毁（立即 destroy 会让客户端看不到错误码）。
      req.pause()
      req.once('close', () => req.destroy())
      return
    }
    chunks.push(c)
  })
  req.on('end', () => {
    if (tooLarge) return
    onBody(Buffer.concat(chunks))
  })
  req.on('error', () => {
    // 客户端中断：忽略
  })
}
