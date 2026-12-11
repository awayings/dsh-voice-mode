/**
 * 试验场「跟读文本」样本库（纯数据 + 读时长估算）。
 *
 * ── 为什么要有这一组现成文本 ──
 * 说话样本的字错率需要「参考文本」才能算。让用户录完再手打一遍自己说过的话，既麻烦
 * 又容易打错——参考文本一错，字错率就失真。这里预置 10 条覆盖不同识别难点的短文本，
 * 用户选一条照着读即可，参考文本直接取原文，不需要任何手工输入。
 *
 * ── 选样口径 ──
 * 每条按正常语速约 10~20 秒读完；场景刻意分开，便于定位「哪一类话识别不好」：
 *   · 日常语气词 / 中英混说 / 数字金额 / 多句段落 / 人名地名
 *   · 犹豫改口 / 疑问短句 / 纯英文 / 顿号列举 / 感叹情绪
 * 文本本身不随界面语言变化（读什么由样本决定），只有标题与说明做中英双语。
 */

export interface BenchSample {
  /** 稳定 id：测试与用户选择都以它为准，改文案不要改 id。 */
  id: string
  /** 下拉框里的场景名。 */
  title: { zh: string; en: string }
  /** 这条样本压测什么（显示在文本上方，帮用户理解为什么选它）。 */
  hint: { zh: string; en: string }
  /** 用户要照读的原文；同时原样作为参考文本计算字错率。 */
  text: string
}

export const BENCH_SAMPLES: readonly BenchSample[] = [
  {
    id: 'daily-fillers',
    title: { zh: '日常叙述 · 语气词', en: 'Everyday speech · fillers' },
    hint: {
      zh: '连续的语气词和重复词（嗯、然后然后），看识别会不会吞字或自行删词。',
      en: 'Back-to-back fillers and repeats (um, and-and); watch for dropped or silently removed words.',
    },
    text: '嗯，今天早上的会开得有点久，然后然后，我就先去楼下买了杯咖啡，回来的时候差点走错楼层，还好电梯没等太久。',
  },
  {
    id: 'tech-mixed',
    title: { zh: '中英混说 · 术语', en: 'Mixed Chinese/English · jargon' },
    hint: {
      zh: '中文句子里夹英文术语和产品名，看英文词是否被转成中文或拆错。',
      en: 'English jargon and product names mid-sentence; check whether they get translated or split.',
    },
    text: '这个接口我下午再测一遍，主要看 response 的延迟，然后在 Chrome 里打开 DevTools，确认没有多余的请求，顺便把日志也导出来。',
  },
  {
    id: 'numbers',
    title: { zh: '数字 · 金额 · 时间', en: 'Numbers · money · time' },
    hint: {
      zh: '连续数字、金额与时刻，测逆文本归一化（ITN）与同音数字。',
      en: 'Digit strings, amounts and clock times; tests inverse text normalization and homophones.',
    },
    text: '订单号是零零七三二八，总价三百四十九块九毛，明天下午三点之前送到，记得留人收货，谢谢啊，发票也一起寄过来。',
  },
  {
    id: 'paragraph',
    title: { zh: '多句段落 · 停顿', en: 'Paragraph · pauses' },
    hint: {
      zh: '两句以上连读、句间有自然停顿，测端点切分与跨句拼接。',
      en: 'Several sentences with natural pauses; tests endpoint splitting and cross-sentence stitching.',
    },
    text: '如果周末天气好的话，我们打算去城郊那个湿地公园走走，顺便带上相机。中午就在附近找家小馆子随便吃点，下午早点回来休息。',
  },
  {
    id: 'names',
    title: { zh: '人名 · 地名', en: 'Names · places' },
    hint: {
      zh: '人名、地名与场所名，测专有名词识别和同音混淆。',
      en: 'People, places and venue names; tests proper nouns and homophone confusion.',
    },
    text: '我联系一下杭州的周明远，让他把灵隐寺附近的民宿地址发到群里，我们周五晚上七点在西湖文化广场碰头。',
  },
  {
    id: 'self-correct',
    title: { zh: '犹豫 · 自我纠正', en: 'Hesitation · self-correction' },
    hint: {
      zh: '说到一半改口，看识别保留前一版、后一版，还是两版都留下。',
      en: 'A mid-sentence correction; see whether the first version, the second, or both survive.',
    },
    text: '那个方案我是说先做灰度，不对，是先做小范围测试，然后再决定要不要全量推，嗯，大概下周给结论。',
  },
  {
    id: 'questions',
    title: { zh: '疑问 · 短句', en: 'Questions · short clauses' },
    hint: {
      zh: '反问、疑问和短句连读，测问号处理与断句。',
      en: 'Rhetorical questions and short clauses; tests question marks and segmentation.',
    },
    text: '真的假的？他昨天不是说还在改吗？啊……行吧，那我晚点再问他一遍，顺便把会议纪要发过去，辛苦啦，我先去把材料整理一下。',
  },
  {
    id: 'english',
    title: { zh: '纯英文', en: 'English only' },
    hint: {
      zh: '整段英文连读，测英文识别以及标点、大小写表现。',
      en: 'A full English paragraph; tests English recognition, punctuation and casing.',
    },
    text: "Could you send me the latest build before the meeting? I want to check the startup time and the microphone permission flow on a clean profile. If anything looks off, I'll leave a note in the shared doc.",
  },
  {
    id: 'lists',
    title: { zh: '列举 · 顿号', en: 'Lists · enumeration' },
    hint: {
      zh: '顿号并列的连续短词，测并列项之间的切分。',
      en: 'A run of comma-separated items; tests splitting between enumerations.',
    },
    text: '需要准备的有：笔记本、充电器、转接头、录音笔，还有两份打印好的材料；对了，别忘了把门口的快递一起带上。',
  },
  {
    id: 'emotion',
    title: { zh: '感叹 · 情绪', en: 'Exclamation · emotion' },
    hint: {
      zh: '音量和语气起伏较大，测感叹句与情绪对识别的影响。',
      en: 'Big swings in volume and tone; tests exclamations and emotional delivery.',
    },
    text: '哇，这个效果也太明显了吧！刚才那段噪声几乎完全被压下去了，不过人声好像也有点闷，我们再调一版试试，说不定会更好。',
  },
]

/** 归一化后用于估时的字/词计数（标点不占读的时间）。 */
export function sampleReadParts(text: string): { cjk: number; words: number; digits: number } {
  const cjk = (text.match(/[\u3400-\u9fff]/g) ?? []).length
  const words = (text.match(/[A-Za-z]+(?:['’][A-Za-z]+)*/g) ?? []).length
  const digits = (text.match(/\d/g) ?? []).length
  return { cjk, words, digits }
}

/**
 * 按正常语速估算朗读时长（秒，四舍五入）。
 * 中文约 4.2 字/秒，英文约 2.4 词/秒，阿拉伯数字按中文一字读——只用于 UI 提示，
 * 不参与任何测量口径；样本库守卫测试用它防止新样本明显超长/过短。
 */
export function estimateReadSeconds(text: string): number {
  const { cjk, words, digits } = sampleReadParts(text)
  const seconds = (cjk + digits) / 4.2 + words / 2.4
  return Math.max(1, Math.round(seconds))
}
