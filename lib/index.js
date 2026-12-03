// 每轮用量：把会话日志里模型上报的 usage 折成每轮 token，并按本地价目表折算花费。
// 运行在 DSH 引擎里；dsh-go App 只画 package.json 里声明的东西。
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { zstdDecompressSync } from 'node:zlib'

export const name = 'local-turn-usage'

const PRICE_FILE = fileURLToPath(new URL('../prices.json', import.meta.url))
const POLL_MS = 2500
const NOTE_LIMIT = 64
const BAR_LIMIT = 12
const ROW_LIMIT = 20

const isCount = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0
const count = (v) => (isCount(v) ? v : 0)

/* --------------------------------------------------------------- 价目表 */

let priceCache = { stamp: '', table: undefined }

function normalizePrices(raw) {
  const unit = isCount(raw?.unit) && raw.unit > 0 ? raw.unit : 1000000
  const base = raw?.default ?? {}
  const pick = (entry) => {
    const input = Number(entry?.input)
    const cacheRead = Number(entry?.cacheRead)
    const cacheWrite = Number(entry?.cacheWrite)
    const output = Number(entry?.output)
    const row = {
      input: Number.isFinite(input) && input >= 0 ? input : 0,
      cacheRead: Number.isFinite(cacheRead) && cacheRead >= 0 ? cacheRead : 0,
      cacheWrite: Number.isFinite(cacheWrite) && cacheWrite >= 0 ? cacheWrite : 0,
      output: Number.isFinite(output) && output >= 0 ? output : 0,
    }
    return row
  }
  const fallback = pick(base)
  const models = {}
  for (const [key, entry] of Object.entries(raw?.models ?? {})) models[key] = pick(entry)
  return {
    unit,
    currency: typeof raw?.currency === 'string' && raw.currency ? raw.currency : 'CNY',
    default: fallback,
    models,
  }
}

function prices() {
  try {
    const stamp = `${statSync(PRICE_FILE).mtimeMs}`
    if (stamp === priceCache.stamp) return priceCache.table
    const table = normalizePrices(JSON.parse(readFileSync(PRICE_FILE, 'utf8')))
    priceCache = { stamp, table }
    return table
  } catch {
    return priceCache.table
  }
}

function priceFor(table, provider, model) {
  if (!table) return undefined
  const exact = provider && model ? `${provider}/${model}` : undefined
  if (exact && table.models[exact]) return table.models[exact]
  if (model && table.models[model]) return table.models[model]
  return table.default
}

/* --------------------------------------------------------------- 显示 */

function fmt(n) {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1e6) return `${(n / 1e6).toFixed(2).replace(/\.?0+$/, '')}M`
  if (n >= 1000) return `${(n / 1000).toFixed(1).replace(/\.0$/, '')}k`
  return String(Math.round(n))
}

function money(n, currency) {
  if (!Number.isFinite(n)) return '—'
  const sign = currency === 'USD' ? '$' : currency === 'CNY' ? '¥' : ''
  if (n <= 0) return `${sign}0`
  if (n < 0.01) return `${sign}${n.toFixed(4)}`
  if (n < 1) return `${sign}${n.toFixed(3)}`
  return `${sign}${n.toFixed(2)}`
}

function costOf(turn, price, unit) {
  if (!price || !unit) return undefined
  const sum = (turn.input * price.input
    + turn.cacheRead * price.cacheRead
    + turn.cacheWrite * price.cacheWrite
    + turn.out * price.output) / unit
  return Number.isFinite(sum) ? sum : undefined
}

/* --------------------------------------------------------------- 会话日志 */

const snapshots = new Map()

function liveSession(ctx, sessionId) {
  try {
    return ctx.get('sessions')?.get?.(sessionId)
  } catch {
    return undefined
  }
}

function latestSessionId(ctx) {
  try {
    const list = ctx.get('sessions')?.list?.()
    if (Array.isArray(list) && list.length > 0) return list[list.length - 1]?.id
  } catch {}
  return undefined
}

function sessionFile(sessionId) {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  const root = join(home, 'sessions')
  let spaces
  try {
    spaces = readdirSync(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  for (const space of spaces) {
    if (!space.isDirectory()) continue
    const dir = join(root, space.name, sessionId)
    let files
    try {
      files = readdirSync(dir)
    } catch {
      continue
    }
    const hit = files.find((f) => /^session\.v\d+\.jsonl\.zstd$/.test(f))
    if (hit) return join(dir, hit)
  }
  return undefined
}

function readEventsFromDisk(sessionId) {
  const file = sessionFile(sessionId)
  if (!file || !existsSync(file)) return undefined
  const text = zstdDecompressSync(readFileSync(file)).toString('utf8')
  const events = []
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      events.push(JSON.parse(trimmed))
    } catch {}
  }
  return events.length > 0 ? events : undefined
}

async function readEvents(ctx, sessionId) {
  try {
    const query = ctx.get('sessionQuery')
    if (query?.readSession) {
      const loaded = await query.readSession(sessionId)
      if (Array.isArray(loaded?.events) && loaded.events.length > 0) return loaded.events
    }
  } catch {}
  try {
    return readEventsFromDisk(sessionId)
  } catch {
    return undefined
  }
}

function fold(events) {
  const turns = []
  let open
  let context = 0
  let systemSeen = false
  const start = () => {
    open = {
      n: turns.length + 1,
      input: 0, cacheRead: 0, cacheWrite: 0, out: 0,
      calls: 0, steps: 0, errors: 0, rewrites: 0,
      provider: '', model: '',
      tools: {}, paths: {}, skills: {},
    }
    turns.push(open)
    return open
  }
  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    if (event.type === 'turn/start') {
      start()
      continue
    }
    if (event.type === 'step/end') {
      if (open) open.steps += 1
      continue
    }
    if (event.type === 'system/message') {
      if (!systemSeen) systemSeen = true
      else if (open) open.rewrites += 1
      continue
    }
    if (event.type === 'tool/call') {
      const turn2 = open ?? start()
      const tool = String(event.data?.name ?? '?')
      turn2.tools[tool] = (turn2.tools[tool] ?? 0) + 1
      let args
      try {
        args = JSON.parse(event.data?.arguments ?? '{}')
      } catch {
        args = undefined
      }
      if (tool === 'skill' && typeof args?.name === 'string') {
        turn2.skills[args.name] = (turn2.skills[args.name] ?? 0) + 1
      }
      const path = args?.file_path ?? args?.path
      if (typeof path === 'string' && path) turn2.paths[path] = (turn2.paths[path] ?? 0) + 1
      continue
    }
    if (event.type === 'tool/result') {
      if (open && event.data?.message?.isError === true) open.errors += 1
      continue
    }
    if (event.type !== 'assistant/message') continue
    const usage = event.data?.usage
    if (!usage || typeof usage !== 'object') continue
    const turn = open ?? start()
    turn.input += count(usage.inputTokens)
    turn.cacheRead += count(usage.cacheReadTokens)
    turn.cacheWrite += count(usage.cacheWriteTokens)
    turn.out += count(usage.outputTokens)
    turn.calls += 1
    const source = event.data?.message?.source
    if (typeof source?.model === 'string' && source.model) turn.model = source.model
    if (typeof source?.provider === 'string' && source.provider) turn.provider = source.provider
    context = turn.input + turn.cacheRead + turn.cacheWrite
  }
  for (const turn of turns) turn.total = turn.input + turn.cacheRead + turn.cacheWrite + turn.out
  return { turns, context }
}

async function snapshot(ctx, sessionId, force) {
  const previous = snapshots.get(sessionId)
  const live = liveSession(ctx, sessionId)
  const seq = typeof live?.seq === 'number' ? live.seq : undefined
  if (!force && previous) {
    if (seq !== undefined) {
      if (previous.seq === seq) return previous
    } else if (Date.now() - previous.at < 10000) {
      return previous
    }
  }
  const events = await readEvents(ctx, sessionId)
  if (!Array.isArray(events)) return previous
  const folded = fold(events)
  const next = { seq, at: Date.now(), turns: folded.turns, context: folded.context }
  snapshots.set(sessionId, next)
  return next
}

function poll(ctx, sessionId, render) {
  let stopped = false
  let timer
  const step = async () => {
    if (stopped) return
    try {
      const snap = await snapshot(ctx, sessionId, false)
      if (!stopped && snap) render(snap)
    } catch {}
    if (!stopped) {
      timer = setTimeout(step, POLL_MS)
      timer.unref?.()
    }
  }
  timer = setTimeout(step, 0)
  timer.unref?.()
  return () => {
    stopped = true
    if (timer) clearTimeout(timer)
  }
}

/* --------------------------------------------------------------- 渲染 */

function summarise(snap) {
  const table = prices()
  const currency = table?.currency ?? 'CNY'
  const unit = table?.unit ?? 1000000
  const rows = snap.turns.map((turn) => {
    const cost = costOf(turn, priceFor(table, turn.provider, turn.model), unit)
    return { turn, cost }
  })
  const sum = rows.reduce((acc, row) => (row.cost === undefined ? acc : acc + row.cost), 0)
  const priced = rows.some((row) => row.cost !== undefined)
  return { rows, currency, priced, sum }
}

/** 每轮的工具行为体检：找出纯探索、重复读写、技能重复载入、缓存重算。 */
function auditTurn(turn) {
  const flags = []
  const toolCount = (name) => turn.tools[name] ?? 0
  const bash = toolCount('bash')
  const product = toolCount('write') + toolCount('edit')
  if (bash >= 10 && product === 0) flags.push(`bash×${bash} 没有产出，纯探索`)
  else if (bash >= 12 && bash > product * 4) flags.push(`bash×${bash} 相对产出偏多`)
  const repeated = Object.entries(turn.paths)
    .filter(([, times]) => times >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 2)
  for (const [path, times] of repeated) {
    const name = path.split('/').filter(Boolean).pop() ?? path
    flags.push(`${name} 读改 ${times} 次`)
  }
  for (const [skill, times] of Object.entries(turn.skills)) {
    if (times >= 2) flags.push(`技能 ${skill} 载入 ${times} 次`)
  }
  if (turn.rewrites > 0) flags.push(`系统提示重写 ${turn.rewrites} 次，缓存全量重算`)
  if (turn.errors > 0) flags.push(`工具失败 ${turn.errors} 次`)
  if (turn.calls >= 25) flags.push(`${turn.calls} 次模型调用，成本偏高`)
  return flags
}

function topTool(turn) {
  const entries = Object.entries(turn.tools).sort((a, b) => b[1] - a[1])
  if (entries.length === 0) return '—'
  const [name, times] = entries[0]
  return `${name.replace(/^mcp__/, '')}×${times}`
}

/* --------------------------------------------------------------- 插件 */

export function apply(ctx) {
  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.strip('usage-line', (scope, emit, caps) => {
      const en = String(caps?.locale ?? '').startsWith('en')
      const sessionId = scope?.sessionId ?? latestSessionId(ctx)
      if (!sessionId) {
        emit({ text: en ? 'no session' : '暂无会话', icon: 'coin' })
        return () => {}
      }
      return poll(ctx, sessionId, (snap) => {
        const last = snap.turns[snap.turns.length - 1]
        if (!last) {
          emit({ text: en ? 'no usage yet' : '暂无用量', icon: 'coin' })
          return
        }
        const table = prices()
        const cost = costOf(last, priceFor(table, last.provider, last.model), table?.unit ?? 1000000)
        const head = en
          ? `turn ${cost === undefined ? '—' : money(cost, table?.currency)}`
          : `本轮${cost === undefined ? '—' : money(cost, table?.currency)}`
        emit({ text: `${head} ${fmt(last.total)}`, icon: 'coin' })
      })
    })

    ctx.dshGo.turnNote('usage-note', (scope, emit, caps) => {
      const en = String(caps?.locale ?? '').startsWith('en')
      const sessionId = scope?.sessionId
      if (!sessionId) return () => {}
      return poll(ctx, sessionId, (snap) => {
        const table = prices()
        const unit = table?.unit ?? 1000000
        const out = {}
        for (const turn of snap.turns.slice(-NOTE_LIMIT)) {
          const cost = costOf(turn, priceFor(table, turn.provider, turn.model), unit)
          const head = cost === undefined ? '' : `${money(cost, table?.currency)} `
          out[String(turn.n)] = { text: `${head}${en ? 'out' : '出'}${fmt(turn.out)}` }
        }
        emit(out)
      })
    })

    ctx.dshGo.panel('usage', {
      view: () => ({
        type: 'stack',
        title: '每轮用量',
        children: [
          {
            type: 'row',
            children: [
              { type: 'metric', label: '本轮花费', value: { $: 'data.cur.cost' } },
              { type: 'metric', label: '本轮 tokens', value: { $: 'data.cur.total' } },
              { type: 'metric', label: '每轮平均', value: { $: 'data.avg' } },
              { type: 'metric', label: '累计花费', value: { $: 'data.sum' } },
            ],
          },
          {
            type: 'chart',
            kind: 'bar',
            categories: { $: 'data.bars.cats' },
            series: [{ name: '花费', values: { $: 'data.bars.vals' } }],
            caption: '近 12 轮折算花费',
          },
          {
            type: 'table',
            columns: ['轮', '入', '缓读', '出', '合计', '花费'],
            rows: { $: 'data.rows' },
          },
          { type: 'actions', items: [{ label: '刷新', action: 'refresh' }, { label: '工具审计', action: 'audit' }] },
          { type: 'text', text: '按 prices.json 折算，非账单', tone: 'muted' },
        ],
      }),
      data: (scope, emit) => {
        const sessionId = scope?.sessionId ?? latestSessionId(ctx)
        if (!sessionId) {
          emit({ cur: { cost: '—', total: '—' }, avg: '—', sum: '—', bars: { cats: [], vals: [] }, rows: [] })
          return () => {}
        }
        return poll(ctx, sessionId, (snap) => {
          const { rows, currency, sum } = summarise(snap)
          const last = rows[rows.length - 1]
          const priced = rows.filter((row) => row.cost !== undefined)
          const avg = priced.length > 0 ? sum / priced.length : undefined
          emit({
            cur: {
              cost: last?.cost === undefined ? '—' : money(last.cost, currency),
              total: last === undefined ? '—' : fmt(last.turn.total),
            },
            avg: avg === undefined ? '—' : money(avg, currency),
            sum: money(sum, currency),
            bars: {
              cats: rows.slice(-BAR_LIMIT).map((row) => String(row.turn.n)),
              vals: rows.slice(-BAR_LIMIT).map((row) => Number((row.cost ?? 0).toFixed(6))),
            },
            rows: rows.slice(-ROW_LIMIT).map((row) => [
              String(row.turn.n),
              fmt(row.turn.input),
              fmt(row.turn.cacheRead),
              fmt(row.turn.out),
              fmt(row.turn.total),
              row.cost === undefined ? '—' : money(row.cost, currency),
            ]),
          })
        })
      },
      actions: {
        refresh: () => ({ refresh: true }),
        audit: () => ({ open: 'panel:audit' }),
      },
    })

    ctx.dshGo.panel('audit', {
      view: () => ({
        type: 'stack',
        title: '工具审计',
        children: [
          {
            type: 'row',
            children: [
              { type: 'metric', label: '工具调用', value: { $: 'data.calls' } },
              { type: 'metric', label: '失败', value: { $: 'data.errors' } },
              { type: 'metric', label: '有标记轮数', value: { $: 'data.flagged' } },
            ],
          },
          {
            type: 'table',
            columns: ['轮', '步', '调用', '失败', '主要工具', '标记'],
            rows: { $: 'data.rows' },
          },
          { type: 'list', items: { $: 'data.notes' } },
          { type: 'actions', items: [{ label: '刷新', action: 'refresh' }] },
          { type: 'text', text: '只看工具行为，不看内容', tone: 'muted' },
        ],
      }),
      data: (scope, emit) => {
        const sessionId = scope?.sessionId ?? latestSessionId(ctx)
        if (!sessionId) {
          emit({ calls: '—', errors: '—', flagged: '—', rows: [], notes: [] })
          return () => {}
        }
        return poll(ctx, sessionId, (snap) => {
          let calls = 0
          let errors = 0
          let flagged = 0
          const notes = []
          const rows = []
          for (const turn of snap.turns) {
            const total = Object.values(turn.tools).reduce((a, b) => a + b, 0)
            calls += total
            errors += turn.errors
            const flags = auditTurn(turn)
            if (flags.length > 0) flagged += 1
            rows.push([
              String(turn.n),
              String(turn.steps),
              total === 0 ? '0' : String(total),
              turn.errors === 0 ? '0' : String(turn.errors),
              topTool(turn),
              flags.length === 0 ? '—' : String(flags.length),
            ])
            for (const flag of flags) {
              notes.push({ title: `第 ${turn.n} 轮 · ${flag}`, tone: 'warn', icon: 'warning' })
            }
          }
          emit({
            calls: String(calls),
            errors: String(errors),
            flagged: String(flagged),
            rows: rows.slice(-ROW_LIMIT),
            notes: notes.slice(-24),
          })
        })
      },
      actions: {
        refresh: () => ({ refresh: true }),
      },
    })
  })
}
