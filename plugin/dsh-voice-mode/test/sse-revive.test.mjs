/**
 * SSE 自愈重连（Issue：状态同步断连后永久失联 →「绿条在、不识别、不发送」）。
 * 运行：node test/sse-revive.test.mjs（npm test 串联）。
 *
 * 背景：浏览器 EventSource 只在「连接失败」时自动重试；一旦收到非 200（网关
 * 502/504/429 等）或非 text/event-stream 响应，规范要求把 readyState 置 CLOSED
 * 后**永久放弃**。而宿主侧 owner tab 断流 8s 宽限超时就会让出语音会话
 * （active=null）——页面却仍停在「聆听中」，此后点麦克风只是在跟已清空的会话
 * 发 toggle，用户看到的就是「录条有、不识别、不发送」，只能刷新页面自救。
 *
 * 修复契约（本文件锁住，反向变异必须变红）：
 *  1) client.tsx 自己接管重连：scheduleSseRevive(delay) 在 readyState=CLOSED(2)
 *     时按指数退避重建 EventSource（不是只在 CONNECTING 态等浏览器）；
 *  2) open 撤计时器 + 退避计数归零（否则一次抖动后永远慢半拍）；
 *  3) 断线恢复后宿主已让出会话（mode.active=null）时给出明确提示，而不是静默
 *     停在「聆听中」；
 *  4) 双语键齐全（zh/en 键一一对应）；
 *  5) 产物锁：lib/client.js 必须真含 scheduleSseRevive——改源码忘了 build 会红。
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = fileURLToPath(new URL('.', import.meta.url))
const root = join(here, '..')
const read = (f) => readFileSync(join(root, f), 'utf8')

let passed = 0
const t = (name, fn) => {
  fn()
  passed++
  console.log('  ✓ ' + name)
}

const clientSrc = read('src/client.tsx')
const stringsSrc = read('src/strings.ts')

t('client：存在 scheduleSseRevive 且定义早于 connect 使用点', () => {
  const def = clientSrc.indexOf('const scheduleSseRevive =')
  assert.ok(def >= 0, '缺 scheduleSseRevive——EventSource 永久 CLOSED 后无人重建')
  const connectDef = clientSrc.indexOf('const connect = (): void =>', def)
  assert.ok(connectDef > def, 'scheduleSseRevive 必须在 connect 之前定义（闭包调用 connect）')
})

t('client：重建体真的关掉旧连接、清空 source 后再 connect（否则 connect 首行 return 直接空转）', () => {
  const def = clientSrc.indexOf('const scheduleSseRevive =')
  const win = clientSrc.slice(def, def + 700)
  assert.ok(win.includes('source?.close()'), '未关闭旧 EventSource——句柄泄漏且旧连接继续占 owner')
  assert.ok(/source = null\s*\n\s*sseReviveAttempt \+= 1\s*\n\s*connect\(\)/.test(win), '未按「清 source → 计失败 → connect」顺序重建（connect 首行 if (source) return 会吞掉重建）')
  assert.ok(win.includes('readyState === 1'), '缺「浏览器自己已连上就别动它」的保护')
})

t('client：error 监听区分 CLOSED(2) 与 CONNECTING(0) 两种退避', () => {
  const idx = clientSrc.indexOf("source.addEventListener('error'")
  assert.ok(idx >= 0, '缺 SSE error 监听')
  const win = clientSrc.slice(idx, idx + 900)
  assert.ok(win.includes('scheduleSseRevive('), 'error 未触发自愈重建——规范明确 CLOSED 后不再重试')
  assert.ok(win.includes('readyState === 2'), '未识别 CLOSED(2) 终态——CONNECTING 的 20s 看门狗与终态退避必须分开')
  assert.ok(win.includes('20_000'), '缺 CONNECTING 态兜底看门狗（后台标签页定时器节流会僵死）')
})

t('client：open 撤计时器 + 退避计数归零', () => {
  const idx = clientSrc.indexOf("source.addEventListener('open'")
  assert.ok(idx >= 0, '缺 open 监听')
  const win = clientSrc.slice(idx, idx + 900)
  assert.ok(win.includes('clearTimeout(sseReviveTimer)'), 'open 未撤自愈计时器——会在已连上时白重建一次')
  assert.ok(win.includes('sseReviveAttempt = 0'), 'open 未清零退避计数——下次断线直接吃最长退避')
})

t('client：断线恢复 + 宿主已让出 → 明确提示，不再静默停在聆听中', () => {
  const idx = clientSrc.indexOf("source.addEventListener('mode'")
  assert.ok(idx >= 0, '缺 mode 监听')
  const win = clientSrc.slice(idx, idx + 2000)
  assert.ok(win.includes('sseRecoveredFromDrop'), 'mode 未消费「刚断线恢复」标志——无法区分别的标签页接管与断线被让出')
  assert.ok(win.includes("t('statusLostNotice')"), '断线被让出时没有提示，用户只会看到「点了麦克风没反应」')
  assert.ok(win.includes('sseRecoveredFromDrop = false'), '恢复标志未消费——之后每次让出都会误报')
})

t('strings：statusLostNotice 双语齐全', () => {
  const zhIdx = stringsSrc.indexOf("statusLostNotice: '")
  assert.ok(zhIdx >= 0, 'zh 缺 statusLostNotice')
  const after = stringsSrc.slice(zhIdx + 10)
  assert.ok(after.indexOf("statusLostNotice: '") > 0, 'en 缺 statusLostNotice（键必须一一对应）')
})

t('产物锁：lib/client.js 已重建（含 scheduleSseRevive）', () => {
  const bundle = read('lib/client.js')
  assert.ok(bundle.includes('scheduleSseRevive'), 'lib/client.js 里没有自愈逻辑——改完源码忘了 node build.mjs，线上仍是旧行为')
  assert.ok(bundle.includes('statusLostNotice'), 'lib/client.js 缺 statusLostNotice 文案键')
})

console.log(`\n${passed} 个用例通过（sse-revive）`)
