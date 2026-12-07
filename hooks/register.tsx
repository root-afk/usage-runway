import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, SessionRateLimit } from 'claude-code'

import type { Reading, Spend } from '../types'

const PANE = 'usage-runway'
const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR
const WINDOW_MS: Record<string, number> = { five_hour: 5 * HOUR, seven_day: 7 * DAY }
// The windows a subscription usually reports; one missing from the readings is named as not on this plan.
const EXPECTED = ['five_hour', 'seven_day']
// shortcut: "recent pace" = tokens over the last 10 min; switch to an EWMA if it feels jumpy.
const INST_MS = 10 * MIN

const spend = atom({ plugin: 'usage-runway', key: 'spend' } as const, [], { shape: 'spend-1' })
const readings = atom({ plugin: 'usage-runway', key: 'readings' } as const, [], { shape: 'readings-1' })
const barsHidden = atom({ plugin: 'usage-runway', key: 'barsHidden' } as const, false)
const settingsOpen = atom({ plugin: 'usage-runway', key: 'settingsOpen' } as const, false)
const clock = atom({ plugin: 'usage-runway', key: 'clock' } as const, 'normal') // 'normal' (12-hour) or 'avionics' (24-hour)
const zoneAtom = atom({ plugin: 'usage-runway', key: 'zone' } as const, 'auto') // an IANA zone, or 'auto'
const stamps = atom({ plugin: 'usage-runway', key: 'stamps' } as const, 'on') // 'on' or 'off'
const stampsAsked = atom({ plugin: 'usage-runway', key: 'stampsAsked' } as const, false) // the first-run notice answered
const stampClash = atom({ plugin: 'usage-runway', key: 'stampClash' } as const, false) // another hook gives the time

// Whether a context line already tells the model the time ("Local time now: 18:52", "Current time 6:52 PM"), from
// another plugin or hook: then this mod adds none, so the model never reads two clocks.
// Whether to stamp: on, and no other clock seen.
async function stamping($: EngineInterface) {
  return (await read($, stamps)) === 'on' && !(await read($, stampClash))
}
// The stamp to add after `context`: none while off, or where another clock is there (noted for the pane).
async function stampFor($: EngineInterface, context?: readonly string[]): Promise<string | undefined> {
  if (!(await stamping($))) return undefined
  if (givesTime(context)) return (await update($, stampClash, () => true), undefined)
  return stampLine(await $.clock.now())
}
export const givesTime = (context?: readonly string[]) =>
  !!context?.some(c => /\b\d{1,2}:\d\d\b/.test(c) && /\b(time|now|clock)\b/i.test(c))

export type Projection = {
  kind: string
  pct: number
  resetMs?: number
  windowStart?: number
  avgRate?: number // % per ms, over the window so far
  instRate?: number // % per ms, recent token rate × observed % per token
  pctPerToken?: number
  tokenRate: number // tokens per ms, recent
  avgRunway?: number // ms until 100%
  instRunway?: number
  avgPath?: Point[] // the weekly limit only: [time, % used] from now to the reset or 100%, amended as weekPath says
  instPath?: Point[]
}
export type Point = [number, number]

const runway = (pct: number, rate?: number) =>
  rate === undefined ? undefined : rate > 0 ? (100 - pct) / rate : Infinity

const FIVE = WINDOW_MS.five_hour!

// The weekly limit's % used from now to its reset, or to 100%: `rate` (% per ms) until the current 5-hour window
// resets (`fiveReset`; 5 hours from now when it has already), `later` after it, so a recent burst becomes the average.
// shortcut: 5-hour lockouts are left out, as at a waking pace they bind only in a week's last day or so; add them back,
// with a weekly-per-5-hour ratio fitted over past windows, if a run-out ever comes later than the pane calls it.
export function weekPath(pct: number, reset: number, now: number, rate: number, later: number, fiveReset?: number): Point[] {
  const path: Point[] = [[now, pct]]
  const burst = Math.min(fiveReset !== undefined && fiveReset > now ? fiveReset : now + FIVE, reset)
  let t = now, u = pct
  for (const [end, r] of [[burst, Math.max(0, rate)], [reset, Math.max(0, later)]] as const) {
    if (u >= 100 || end <= t) continue
    if (u + r * (end - t) >= 100) { path.push([t + (100 - u) / r, 100]); break }
    path.push([end, (u += r * (end - t))])
    t = end
  }
  return path
}

// The last 4 AM at or before `ms` on the pane's clock: where one waking day ends and the next begins.
// shortcut: a fixed 4 AM; a night worker's days would want their own cut.
export const dayCut = (ms: number) => startOfDay(ms - 4 * HOUR) + 4 * HOUR

const runOf = (path: Point[] | undefined, now: number) =>
  path === undefined ? undefined : path.at(-1)![1] >= 100 ? path.at(-1)![0] - now : Infinity

export function project(kind: string, all: Reading[], spent: Spend[], now: number): Projection | undefined {
  const mine = all.filter(r => r.kind === kind)
  const last = mine.at(-1)
  if (!last) return undefined
  const resetMs = last.resetsAt ? Date.parse(last.resetsAt) : undefined
  const span = WINDOW_MS[kind]
  const windowStart = resetMs !== undefined && span ? resetMs - span : undefined
  const inWindow = windowStart === undefined ? mine : mine.filter(r => r.t >= windowStart)
  const first = inWindow[0] ?? last

  let avgRate: number | undefined
  if (kind === 'seven_day' && windowStart !== undefined) {
    // Whole days only: the % at the last 4 AM over the week up to it, so a night's sleep never tilts the pace and
    // today's use sits on top of it. None until the week has 12 hours before a 4 AM.
    // shortcut: with no reading at or before that 4 AM, the first after it stands in, counting today's use before it.
    const cut = dayCut(now), at = inWindow.filter(r => r.t <= cut).at(-1) ?? inWindow.find(r => r.t > cut)
    if (at && cut - windowStart >= DAY / 2) avgRate = at.pct / (cut - windowStart)
  } else if (windowStart !== undefined && now > windowStart) avgRate = last.pct / (now - windowStart)
  else if (last.t > first.t) avgRate = (last.pct - first.pct) / (last.t - first.t)

  // % used includes other sessions on the account, so this over-estimates % per token when they run too.
  const tokensBetween = spent.filter(s => s.t > first.t && s.t <= last.t).reduce((n, s) => n + s.tokens, 0)
  const dp = last.pct - first.pct
  const pctPerToken = dp > 0 && tokensBetween > 0 ? dp / tokensBetween : undefined
  const tokenRate = spent.filter(s => s.t > now - INST_MS).reduce((n, s) => n + s.tokens, 0) / INST_MS
  const instRate = pctPerToken === undefined ? undefined : tokenRate * pctPerToken
  const p: Projection = {
    kind, pct: last.pct, resetMs, windowStart, avgRate, instRate, pctPerToken, tokenRate,
    avgRunway: runway(last.pct, avgRate), instRunway: runway(last.pct, instRate),
  }
  if (kind !== 'seven_day' || resetMs === undefined) return p

  const fiveReset = project('five_hour', all, spent, now)?.resetMs
  const path = (rate?: number, later = rate) => rate === undefined ? undefined : weekPath(last.pct, resetMs, now, rate, later!, fiveReset)
  p.avgPath = path(avgRate)
  p.instPath = path(instRate, avgRate ?? instRate)
  p.avgRunway = runOf(p.avgPath, now)
  p.instRunway = runOf(p.instPath, now)
  return p
}

// The clock: 12-hour ("5:35 PM") or 24-hour ("17:35", UTC alongside), in this computer's zone or a chosen IANA
// zone. Every wall-clock reading (hours, weekdays, midnights) goes through `wall` and `startOfDay`.
// shortcut: format and zone are module state the pane's render sets right before it draws without awaiting; pass
// them down instead if a draw ever awaits part-way.
export type Clock = 'avionics' | 'normal' // stored names: 'avionics' is the 24-hour clock
let clockMode: Clock = 'normal'
let zone: string | undefined // undefined: this computer's zone
export const setClock = (c: Clock) => { clockMode = c }
// An unknown zone (or a runtime without zone data) falls back to this computer's; says whether `z` took.
export const setZone = (z?: string) => {
  try {
    if (z) offsetMin(0, z)
    zone = z
    return true
  } catch {
    zone = undefined
    return false
  }
}
const pad = (n: number) => String(n).padStart(2, '0')
const formats = new Map<string, Intl.DateTimeFormat>()
// Minutes east of UTC at `ms` in zone `z`, daylight saving included.
export function offsetMin(ms: number, z = zone): number {
  if (!z) return -new Date(ms).getTimezoneOffset()
  let f = formats.get(z)
  if (!f) formats.set(z, (f = new Intl.DateTimeFormat('en-US', { timeZone: z, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric' })))
  const p = Object.fromEntries(f.formatToParts(ms).map(x => [x.type, x.value]))
  return Math.round((Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!) - Math.floor(ms / MIN) * MIN) / MIN)
}
// The wall clock in the zone: a Date whose UTC fields read as that zone's local time.
const wall = (ms: number) => new Date(ms + offsetMin(ms) * MIN)
// shortcut: on a daylight-saving day the midnight is found with that afternoon's offset, so it can sit an hour off.
const startOfDay = (ms: number) => { const o = offsetMin(ms) * MIN; return Math.floor((ms + o) / DAY) * DAY - o }
const nextDay = (ms: number) => startOfDay(startOfDay(ms) + 26 * HOUR) // 26 h clears a 25-hour day
export const utcLabel = (off: number) => off === 0 ? 'UTC±0' : `UTC${off < 0 ? '−' : '+'}${Math.floor(Math.abs(off) / 60)}${Math.abs(off) % 60 ? `:${pad(Math.abs(off) % 60)}` : ''}`
export const hhmm = (ms: number) => {
  const d = wall(ms), h = d.getUTCHours(), m = d.getUTCMinutes()
  if (clockMode === 'normal') return `${h % 12 || 12}${m ? `:${pad(m)}` : ''} ${h < 12 ? 'AM' : 'PM'}`
  return `${pad(h)}:${pad(m)}`
}
export const utcTime = (ms: number) => { const d = new Date(ms); return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())} UTC` }
// The clock as the header reads it: "5:35 PM PST", or "17:35 PST · 01:35 UTC".
const clockLine = (ms: number, zoneName: string) => (clockMode === 'normal' ? `${hhmm(ms)} ${zoneName}` : `${hhmm(ms)} ${zoneName} · ${utcTime(ms)}`)
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
export const dayName = (ms: number, long = false) => { const d = wall(ms), w = WEEKDAYS[d.getUTCDay()]!; return `${long ? w : w.slice(0, 3)} ${d.getUTCDate()}` }
// Within 20 hours of now: "4:55 AM"; further: "Saturday 4:55 AM" (long) or "Sat 4:55 AM".
const when = (ms: number, now: number, long = false) => (Math.abs(ms - now) < 20 * HOUR ? hhmm(ms) : `${dayName(ms, long).split(' ')[0]} ${hhmm(ms)}`)
// Every label is written out in full unless it doesn't fit: the first option within `cols` characters, else the last.
export const fit = (cols: number, ...options: string[]) => options.find(o => o.length <= cols) ?? options.at(-1)!
// "PST UTC−8", or "UTC+5:30" where the zone has no short name of its own.
export function tzName(ms: number): string {
  const utc = utcLabel(offsetMin(ms))
  const abbr = new Intl.DateTimeFormat('en-US', { timeZone: zone, timeZoneName: 'short' }).formatToParts(new Date(ms)).find(x => x.type === 'timeZoneName')?.value
  return abbr && !abbr.startsWith('GMT') ? `${abbr} ${utc}` : utc
}
const tzAbbr = (ms: number) => tzName(ms).split(' ')[0] ?? ''
// The line the model reads after each prompt and tool call when the `timeStamps` option is on, on the pane's zone:
// "Local time now: 14:05:09 UTC", so the model never has to guess the time.
export const stampLine = (ms: number) => {
  const d = wall(ms)
  return `Local time now: ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} ${tzAbbr(ms)}`
}
// How long until something: "3h 10m" or, long, "3 hours 10 minutes"; "2d 4h" past a day.
export function dur(ms: number, long = false): string {
  const m = Math.max(0, Math.round(ms / MIN)), d = Math.floor(m / 1440), h = Math.floor(m / 60) % 24, mm = m % 60
  if (m < 1) return long ? 'less than a minute' : '<1m'
  const u = (n: number, s: string, word: string) => (long ? `${n} ${word}${n === 1 ? '' : 's'}` : `${n}${s}`)
  const parts = d ? [u(d, 'd', 'day'), h && u(h, 'h', 'hour')] : h ? [u(h, 'h', 'hour'), mm && u(mm, 'm', 'minute')] : [u(mm, 'm', 'minute')]
  return parts.filter(Boolean).join(' ')
}

// Zones to pick from, biggest city first: each UTC offset band is named by the first city in it today.
const CITIES: [string, string][] = [
  ['Tokyo', 'Asia/Tokyo'], ['Delhi', 'Asia/Kolkata'], ['Shanghai', 'Asia/Shanghai'], ['Jakarta', 'Asia/Jakarta'],
  ['Dhaka', 'Asia/Dhaka'], ['São Paulo', 'America/Sao_Paulo'], ['Cairo', 'Africa/Cairo'], ['Mexico City', 'America/Mexico_City'],
  ['New York', 'America/New_York'], ['Karachi', 'Asia/Karachi'], ['Istanbul', 'Europe/Istanbul'], ['Lagos', 'Africa/Lagos'],
  ['Los Angeles', 'America/Los_Angeles'], ['Moscow', 'Europe/Moscow'], ['Paris', 'Europe/Paris'], ['Bogotá', 'America/Bogota'],
  ['London', 'Europe/London'], ['Tehran', 'Asia/Tehran'], ['Chicago', 'America/Chicago'], ['Santiago', 'America/Santiago'],
  ['Johannesburg', 'Africa/Johannesburg'], ['Yangon', 'Asia/Yangon'], ['Caracas', 'America/Caracas'], ['Dubai', 'Asia/Dubai'],
  ['Sydney', 'Australia/Sydney'], ['Kabul', 'Asia/Kabul'], ['Phoenix', 'America/Phoenix'], ['Kathmandu', 'Asia/Kathmandu'],
  ['Brisbane', 'Australia/Brisbane'], ['Adelaide', 'Australia/Adelaide'], ['Auckland', 'Pacific/Auckland'], ['Honolulu', 'Pacific/Honolulu'],
  ['Anchorage', 'America/Anchorage'], ['Halifax', 'America/Halifax'], ['St. John\'s', 'America/St_Johns'], ['Reykjavík', 'Atlantic/Reykjavik'],
  ['Praia', 'Atlantic/Cape_Verde'], ['Azores', 'Atlantic/Azores'], ['Nuuk', 'America/Nuuk'], ['Noronha', 'America/Noronha'],
  ['Darwin', 'Australia/Darwin'], ['Lord Howe', 'Australia/Lord_Howe'], ['Nouméa', 'Pacific/Noumea'], ['Suva', 'Pacific/Fiji'],
  ['Nukuʻalofa', 'Pacific/Tongatapu'], ['Chatham', 'Pacific/Chatham'], ['Kiritimati', 'Pacific/Kiritimati'], ['Pago Pago', 'Pacific/Pago_Pago'],
  ['Marquesas', 'Pacific/Marquesas'], ['Eucla', 'Australia/Eucla'], ['Baker Island', 'Etc/GMT+12'],
]
export const cityOf = (z: string) => CITIES.find(c => c[1] === z)?.[0]

// The zone dropdown: one city per offset band at `now`, west to east (−12 … +14). The picked zone stays listed even
// when a bigger city has taken its band; on 'auto' (no pick yet) the city in this computer's band shows as picked,
// and only an offset no city has gets an entry of its own, named by the offset.
export function zoneOptions(now: number, picked: string): { value: string; label: string }[] {
  const seen = new Set<number>(), out: { value: string; label: string; off: number }[] = []
  for (const [city, z] of CITIES) {
    let off: number
    try { off = offsetMin(now, z) } catch { continue } // a runtime without this zone's data
    if (seen.has(off) && z !== picked) continue
    seen.add(off)
    out.push({ value: z, label: `${utcLabel(off)} · ${city}`, off })
  }
  const local = -new Date(now).getTimezoneOffset()
  if (picked === 'auto' && !out.some(o => o.off === local)) out.push({ value: 'auto', label: utcLabel(local), off: local })
  out.sort((a, b) => a.off - b.off)
  return out.map(({ value, label }) => ({ value, label }))
}
// The dropdown's picked entry: the zone chosen, or on 'auto' the city in this computer's band.
export function zonePicked(now: number, picked: string): string {
  if (picked !== 'auto') return picked
  const local = -new Date(now).getTimezoneOffset()
  return zoneOptions(now, picked).find(o => o.value === 'auto' || offsetMin(now, o.value) === local)!.value
}

export const kindName = (kind: string) =>
  ({ five_hour: '5-hour limit', seven_day: 'Weekly limit', spend_limit: 'Spend limit' } as Record<string, string>)[kind] ??
  `${kind.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase())} limit`

// What a pace means for the window: "runs out 1:15 AM (in 1h 40m)", "lasts until reset", or "estimating…". On the
// weekly limit a pace that lasts also says how much of the week its `path` would leave unused at the reset.
export function pace(p: Projection, run: number | undefined, now: number, long: boolean, path?: Point[]): string {
  if (run === undefined) return 'estimating…'
  if (!isFinite(run) || (p.resetMs !== undefined && run >= p.resetMs - now)) {
    const waste = path ? Math.round(100 - path.at(-1)![1]) : 0
    return waste > 0 ? `lasts until reset, ${long ? `on track to waste ${waste}%` : `${waste}% wasted`}` : 'lasts until reset'
  }
  return `runs out ${when(now + run, now, long)} (in ${dur(run, long)})`
}

// The week a lasting pace leaves unused at the reset. The least of the paces' waste, so "wasted" holds even at the
// faster one; undefined when any pace runs out, nothing rounds to 1%, or the reset is past.
export function wasted(p: Projection, now: number): { path: Point[]; pct: number; top: number } | undefined {
  if (p.resetMs === undefined || p.resetMs <= now) return undefined
  const paths = [p.avgPath, p.instPath].filter((q): q is Point[] => !!q)
  if (!paths.length) return undefined
  const path = paths.reduce((a, b) => (b.at(-1)![1] > a.at(-1)![1] ? b : a)), top = 100
  const pct = Math.round(top - path.at(-1)![1])
  return pct > 0 ? { path, pct, top } : undefined
}

// The waste as it builds: between the exhaustion line (steady from now's % to `top` at the reset) and the path
// beneath it. Its height at t is the use fallen behind by t, 0 now and the waste at the reset; where the path runs
// above the line (a burst) nothing is behind, so the outline follows the line there.
export function wedge(path: Point[], top: number): Point[] {
  const [t0, u0] = path[0]!, t1 = path.at(-1)![0]
  const L = (t: number) => (t1 > t0 ? u0 + ((top - u0) * (t - t0)) / (t1 - t0) : u0)
  const low: Point[] = []
  path.forEach(([t, u], i) => {
    const prev = path[i - 1]
    if (prev) {
      const d0 = prev[1] - L(prev[0]), d1 = u - L(t)
      if (d0 * d1 < 0) { const x = prev[0] + (d0 / (d0 - d1)) * (t - prev[0]); low.push([x, L(x)]) } // crosses the line
    }
    low.push([t, Math.min(u, L(t))])
  })
  return [...low, [t1, top]]
}

// The exhaustion line's pace in words, "9.1% a day", while a lasting pace wastes some of the week; else undefined.
export function fullUse(p: Projection, now: number): string | undefined {
  const w = wasted(p, now)
  return w && `${(((w.top - p.pct) / (p.resetMs! - now)) * DAY).toFixed(1)}% a day`
}

const fmtTok = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : `${Math.round(n)}`)

function bucketSpend(spent: Spend[], now: number, buckets: number, size: number): number[] {
  const out = new Array<number>(buckets).fill(0)
  for (const s of spent) {
    const i = buckets - 1 - Math.floor((now - s.t) / size)
    if (i >= 0 && i < buckets) out[i] = (out[i] ?? 0) + s.tokens
  }
  return out
}

// Neutral greys that read on a light or a dark theme, one blue for usage, amber and violet for the two paces.
const C = {
  grid: 'rgba(136,136,136,0.18)', tick: 'rgba(136,136,136,0.35)', day: 'rgba(136,136,136,0.7)', shade: 'rgba(136,136,136,0.08)',
  label: '#8a8f98', usage: '#3b82f6', avg: '#8b5cf6', inst: '#f59e0b', limit: '#ef4444', caution: 'rgba(239,68,68,0.07)',
  waste: '#10b981',
}
const FONT = "system-ui,-apple-system,'Segoe UI',sans-serif"
const CW = 5.8 // px per character at font-size 10, a little over the average in a system face

export type View = { x0: number; x1: number; y0: number; y1: number; ystep: number; zoomed: boolean }
const TICK_STEPS = [1, 2, 5, 10, 15, 20, 30, 60, 120, 180, 360, 720].map(m => m * MIN)

// Every pace with an estimate lasting until the reset shows the whole window. Otherwise zoom in when this session's
// readings and the projections fill under 60% of the window, reaching just past where each pace runs out; and on %
// when under 40 points. `marks` are other times the view must still show (the weekly limit's exhaustion).
export function zoomView(p: Projection, all: Reading[], now: number, marks: number[] = []): View {
  const x0 = p.windowStart!, x1 = p.resetMs!, span = x1 - x0
  const mine = all.filter(r => r.kind === p.kind && r.t >= x0)
  const past = Math.max(0, now - Math.max(x0, mine[0]?.t ?? now))
  const min = Math.min(span / 10, 6 * HOUR)
  const runs = [p.avgRunway, p.instRunway].filter((r): r is number => r !== undefined)
  const outs = runs.filter(r => isFinite(r) && now + r < x1).map(r => now + r)
  let v0 = Math.max(x0, now - Math.max(past * 1.1, min / 3))
  let v1 = Math.min(x1, now + Math.max(past, (min * 2) / 3))
  for (const m of [...marks, ...outs].sort((a, b) => b - a)) if (m > v1) v1 = Math.min(x1, m + (m - v0) * 0.08)
  const zoomed = (!runs.length || outs.length > 0) && v1 > v0 && v1 - v0 < span * 0.6
  if (!zoomed) (v0 = x0), (v1 = x1)

  const ys = [p.pct, ...mine.filter(r => r.t >= v0).map(r => r.pct)]
  for (const rate of [p.avgRate, p.instRate]) if (rate !== undefined) ys.push(Math.min(100, p.pct + rate * Math.max(0, v1 - now)))
  const waste = wasted(p, now)
  if (waste) ys.push(waste.top) // the waste's wedge reaches up to the most usable by the reset: keep it in view
  const lo = Math.max(0, Math.min(...ys) - 0.5), hi = Math.min(100, Math.max(...ys) + 0.5)
  if (hi - lo >= 40) return { x0: v0, x1: v1, y0: 0, y1: 100, ystep: 25, zoomed }
  const s = [1, 2, 5, 10, 25].find(s => Math.ceil(hi / s) - Math.floor(lo / s) <= 5) ?? 25
  return { x0: v0, x1: v1, y0: Math.floor(lo / s) * s, y1: Math.min(100, Math.ceil(hi / s) * s), ystep: s, zoomed: true }
}

// When the weekly limit's projections run out inside this window: [time, colour, which projection].
const weekMarks = (p: Projection, week: Projection | undefined, now: number) =>
  !week || p.windowStart === undefined || p.resetMs === undefined ? [] :
    ([[week.avgRunway, C.avg, 'avg'], [week.instRunway, C.inst, 'inst']] as const)
      .filter(([run]) => run !== undefined && isFinite(run) && now + run >= p.windowStart! && now + run <= p.resetMs!)
      .map(([run, color, which]) => ({ t: now + run!, color, which }))

// One window's chart: usage so far, the two paces projected to 100% or the reset, days marked. Undefined for a
// window of unknown length (a gateway's spend limit), which the pane shows as text alone.
export function chartSvg(p: Projection, all: Reading[], now: number, week?: Projection): string | undefined {
  if (p.windowStart === undefined || p.resetMs === undefined) return undefined
  const marks = weekMarks(p, week, now)
  const v = zoomView(p, all, now, marks.map(m => m.t))
  const w0 = p.windowStart, w1 = p.resetMs, x0 = v.x0, x1 = v.x1
  const xz = x0 > w0 || x1 < w1
  // Where each pace runs out before the reset, for the overview strip, which names their times in a row above it.
  const runs = !xz ? [] : ([[p.avgRunway, C.avg], [p.instRunway, C.inst]] as const)
    .filter(([run]) => run !== undefined && isFinite(run) && now + run < w1)
    .map(([run, color]) => ({ t: now + run!, color })).sort((a, b) => a.t - b.t)
  const SY = runs.length ? 13 : 2 // the strip's top
  const L = 34, R = 8, W = 360, T = xz ? SY + 18 : 6, CH = 90, AX = T + CH + 12, H = AX + 4
  const parts: string[] = []
  const t = (x: number, y: number, s: string, a = 'start', fill = C.label, extra = '', size = 10) =>
    `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}" font-family="${FONT}" text-anchor="${a}"${extra}>${s}</text>`
  const X = (ms: number) => L + ((Math.min(Math.max(ms, x0), x1) - x0) / (x1 - x0)) * (W - L - R)
  const Y = (pct: number) => T + CH - ((Math.min(Math.max(pct, v.y0), v.y1) - v.y0) / (v.y1 - v.y0)) * CH
  // Each day overlapping [a0, a1], clipped to it; alternate days shaded, each midnight a solid line, so where a day
  // starts and ends is plain on every timeline.
  const days = (a0: number, a1: number) => {
    const out: [number, number, number][] = []
    for (let ms = startOfDay(a0); ms < a1; ms = nextDay(ms)) out.push([ms, Math.max(ms, a0), Math.min(nextDay(ms), a1)])
    return out
  }
  const dayLabels = (ms: number) => [dayName(ms, true), dayName(ms), dayName(ms).split(' ')[0]!, `${wall(ms).getUTCDate()}`]
  const shaded = (ms: number) => Math.round(ms / DAY) % 2 === 1

  if (xz) {
    // Overview strip: the whole window with every day named, the part elapsed, and a bracket on the zoomed span.
    const OX = (ms: number) => L + ((Math.min(Math.max(ms, w0), w1) - w0) / (w1 - w0)) * (W - L - R)
    parts.push(`<rect x="${L}" y="${SY}" width="${W - L - R}" height="13" rx="2" fill="${C.grid}"/>`)
    parts.push(`<rect x="${L}" y="${SY}" width="${OX(now) - L}" height="13" rx="2" fill="${C.tick}" fill-opacity="0.6"/>`)
    for (const [ms, a, b] of days(w0, w1)) {
      if (a > w0) parts.push(`<line x1="${OX(a)}" x2="${OX(a)}" y1="${SY}" y2="${SY + 13}" stroke="${C.day}"/>`)
      const room = OX(b) - OX(a) - 2, labels = dayLabels(ms)
      const label = labels.find(l => l.length * CW * 0.9 <= room) ?? (room >= 4 ? labels[3]!.slice(-1) : undefined)
      if (label) parts.push(t((OX(a) + OX(b)) / 2, SY + 9.5, label, 'middle', C.label, '', 9))
    }
    parts.push(`<rect x="${OX(x0)}" y="${SY - 1}" width="${Math.max(2, OX(x1) - OX(x0))}" height="15" rx="2" fill="${C.usage}" fill-opacity="0.12" stroke="${C.usage}"/>`)
    // Each run-out in its pace's colour with its time above; two close together push their labels apart.
    const tags = runs.map(r => {
      const s = fit(Math.floor((W - L - R) / 2 / (CW * 0.9)), when(r.t, now, true), when(r.t, now))
      return { ...r, x: OX(r.t), s, w: s.length * CW * 0.9 }
    })
    tags.forEach((g, i) => {
      const o = tags[1 - i]
      let cx = g.x
      if (o && o.x - g.x < (o.w + g.w) / 2 + 6 && g.x - o.x < (o.w + g.w) / 2 + 6) cx = (o.x + g.x) / 2 + (i === 0 ? -(g.w / 2 + 3) : g.w / 2 + 3) // tags are sorted by time
      cx = Math.min(Math.max(cx, L + g.w / 2), W - R - g.w / 2)
      parts.push(`<line x1="${g.x}" x2="${g.x}" y1="${SY - 2}" y2="${SY + 15}" stroke="${g.color}" stroke-width="2.5"/>`)
      parts.push(t(cx, 9, g.s, 'middle', g.color, ' font-weight="600"', 9))
    })
  }

  if (v.y1 > 80) parts.push(`<rect x="${L}" y="${Y(100)}" width="${W - L - R}" height="${Y(Math.max(80, v.y0)) - Y(100)}" fill="${C.caution}"/>`)
  for (let g = v.y0; g <= v.y1; g += v.ystep) {
    parts.push(`<line x1="${L}" x2="${W - R}" y1="${Y(g)}" y2="${Y(g)}" stroke="${g === 100 ? C.limit : C.grid}"${g === 100 ? ' stroke-opacity="0.6"' : ''}/>`)
    if (v.ystep < 25 || g % 50 === 0) parts.push(t(L - 5, Y(g) + 3, `${g}%`, 'end'))
  }

  // Days in the body, named along the foot in the longest form that fits (up the height where none fits across).
  for (const [ms, a, b] of days(x0, x1)) {
    if (shaded(ms)) parts.push(`<rect x="${X(a)}" y="${T}" width="${X(b) - X(a)}" height="${CH}" fill="${C.shade}"/>`)
    if (a > x0) parts.push(`<line x1="${X(a)}" x2="${X(a)}" y1="${T}" y2="${T + CH + 4}" stroke="${C.day}"/>`)
    const room = X(b) - X(a) - 4, x = X((a + b) / 2), labels = dayLabels(ms)
    const across = labels.find(l => l.length * CW <= room)
    if (across) parts.push(t(x, T + CH - 5, across, 'middle'))
    else {
      const up = labels.find(l => l.length * CW <= CH - 10)!
      parts.push(t(x + 3.5, T + CH - 5, up, 'start', C.label, ` transform="rotate(-90 ${x + 3.5} ${T + CH - 5})"`))
    }
  }
  // On the five-hour chart, a new day starting past the zoomed view's right edge, before the reset: point to it.
  let next = startOfDay(x1)
  if (next < x1) next = nextDay(next)
  if (p.kind === 'five_hour' && next < w1) {
    parts.push(t(W - R - 4, T + CH - 17, fit(Math.floor((W - R - L) / 2 / CW), `${dayName(next, true)} →`, `${dayName(next)} →`), 'end'))
  }

  // The time axis: of the 1 min … 12 h steps, the one that labels the most ticks, its labels giving way to "now"
  // and the reset.
  const arrow = x1 < w1 ? ' →' : ''
  // The reset in red at the right; the heading above the chart says "resets", so the axis gives the time alone.
  // Only when it falls within a day of the view's end; further off, the heading and the strip say when.
  const reset = w1 - x1 >= DAY ? '' : fit(Math.floor((W - R - X(now) - 16) / CW), `${when(w1, now, true)}${arrow}`, `${when(w1, now)}${arrow}`)
  const taken: [number, number][] = [[X(now) - 10, X(now) + 10], [W - R - reset.length * CW, W - R]]
  const fits = (occ: [number, number][], x: number, w: number) => x - w / 2 >= L - 4 && x + w / 2 <= W - R + 4 && occ.every(([a, b]) => x + w / 2 + 3 < a || x - w / 2 - 3 > b)
  const mid = startOfDay(x0)
  // shortcut: sub-day ticks step from midnight in fixed ms, so a daylight-saving day shifts them an hour.
  const ticks = (s?: number) => {
    const out: number[] = []
    for (let ms = s ? mid + Math.floor((x0 - mid) / s) * s : mid; ms <= x1; ms = s ? ms + s : nextDay(ms)) if (ms >= x0) out.push(ms)
    return out
  }
  // Round times claim their place first (hours before half hours before the rest). A whole hour says AM/PM
  // ("10 PM"); between hours, "9:40", and when no whole hour got a label, the leftmost one with room says it.
  const ROUND = [1440, 720, 360, 180, 60, 30, 15, 10, 5, 1]
  const rank = (ms: number) => { const d = wall(ms); return ROUND.findIndex(k => (d.getUTCHours() * 60 + d.getUTCMinutes()) % k === 0) }
  const lay = (s: number) => {
    const occ = taken.slice(), out: [number, string, number][] = []
    let hour = false
    for (const ms of ticks(s).sort((a, b) => rank(a) - rank(b) || a - b)) {
      const whole = !wall(ms).getUTCMinutes(), label = whole ? hhmm(ms) : hhmm(ms).replace(/ [AP]M$/, ''), x = X(ms)
      if (!fits(occ, x, label.length * CW)) continue
      occ.push([x - (label.length * CW) / 2, x + (label.length * CW) / 2])
      out.push([x, label, ms])
      hour ||= whole
    }
    if (!hour) for (const o of out.slice().sort((a, b) => a[0] - b[0])) {
      const full = hhmm(o[2]), w = (o[1].length * CW) / 2
      if (full === o[1]) break // 24-hour: nothing to say
      if (fits(occ.filter(([a, b]) => a !== o[0] - w || b !== o[0] + w), o[0], full.length * CW)) { o[1] = full; break }
    }
    return out
  }
  // Most labels wins, among steps naming at least half their ticks; on a tie the coarser. None: midnights alone.
  let step: number | undefined, labels: [number, string, number][] = []
  for (const s of TICK_STEPS) {
    if ((x1 - x0) / s > 60) continue
    const l = lay(s)
    if (l.length && l.length * 2 >= ticks(s).length && l.length >= labels.length) (step = s), (labels = l)
  }
  for (const ms of ticks(step)) {
    const d = wall(ms)
    if (ms === x0 || d.getUTCHours() || d.getUTCMinutes()) parts.push(`<line x1="${X(ms)}" x2="${X(ms)}" y1="${T}" y2="${T + CH + 3}" stroke="${C.grid}"/>`) // a midnight has its own line
  }
  for (const [x, label] of labels) parts.push(t(x, AX, label, 'middle'))

  // The week left unused at the reset, hatched as it builds (the wedge under the exhaustion line), named at the reset.
  const waste = wasted(p, now)
  if (waste) {
    const pts = wedge(waste.path, waste.top).map(q => `${X(q[0])},${Y(q[1])}`).join(' ')
    parts.push(`<defs><pattern id="usage-runway-waste" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="6" stroke="${C.waste}" stroke-width="1.5" stroke-opacity="0.45"/></pattern></defs>`)
    parts.push(`<polygon points="${pts}" fill="${C.waste}" fill-opacity="0.1"/><polygon points="${pts}" fill="url(#usage-runway-waste)"/>`)
    // Named inside the wedge's wide end, "40%" over "wasted"; too thin for that, in one line under the pace's end.
    const top = Y(waste.top), bottom = Y(waste.path.at(-1)![1]), mid = (top + bottom) / 2, bold = ' font-weight="700"'
    if (bottom - top >= 30) parts.push(t(X(w1) - 6, mid - 1, `${waste.pct}%`, 'end', C.waste, bold, 12), t(X(w1) - 6, mid + 10, 'wasted', 'end', C.waste, bold))
    else parts.push(t(X(w1) - 4, bottom + 13, `${waste.pct}% wasted`, 'end', C.waste, bold, 11))
    // The exhaustion line: the steady pace that uses all of it by the reset, the wedge's upper edge.
    parts.push(`<line x1="${X(now)}" y1="${Y(p.pct)}" x2="${X(w1)}" y2="${top}" stroke="${C.waste}" stroke-width="1.6"/>`)
    parts.push(`<circle cx="${X(w1)}" cy="${top}" r="3" fill="${C.waste}"/>`)
  }

  const seen = all.filter(r => r.kind === p.kind && r.t >= w0)
  parts.push(`<polyline points="${[...seen.map(r => `${X(r.t)},${Y(r.pct)}`), `${X(now)},${Y(p.pct)}`].join(' ')}" fill="none" stroke="${C.usage}" stroke-width="2" stroke-linejoin="round"/>`)
  if (v.zoomed && seen.length <= 120) for (const r of seen) parts.push(`<circle cx="${X(r.t)}" cy="${Y(r.pct)}" r="1.6" fill="${C.usage}"/>`)
  // The recent pace is drawn only until the current 5-hour window resets, its path's first piece: past that it
  // hands over to the average, which the average's own line already shows, so drawing it on would bend the line.
  for (const [rate, color, path] of [[p.avgRate, C.avg, p.avgPath], [p.instRate, C.inst, p.instPath?.slice(0, 2)]] as const) {
    if (rate === undefined) continue
    if (path) {
      // The amended path, cut at the view's right edge.
      const pts = path.filter(q => q[0] <= x1), cut = path.find(q => q[0] > x1), lastIn = pts.at(-1)
      if (!lastIn) continue // a stale reading: the reset is already past, nothing ahead to draw
      if (cut) pts.push([x1, lastIn[1] + ((cut[1] - lastIn[1]) * (x1 - lastIn[0])) / (cut[0] - lastIn[0])])
      parts.push(`<polyline points="${pts.map(q => `${X(q[0])},${Y(q[1])}`).join(' ')}" fill="none" stroke="${color}" stroke-width="1.6" stroke-dasharray="5 3" stroke-linejoin="round"/>`)
      const end = path.at(-1)!
      if (end[1] >= 100 && end[0] <= x1) parts.push(`<circle cx="${X(end[0])}" cy="${Y(100)}" r="3" fill="${color}"/>`)
      continue
    }
    const end = rate > 0 ? Math.min(x1, now + (100 - p.pct) / rate) : x1
    const ex = X(end), ey = Y(p.pct + rate * (end - now))
    parts.push(`<line x1="${X(now)}" y1="${Y(p.pct)}" x2="${ex}" y2="${ey}" stroke="${color}" stroke-width="1.6" stroke-dasharray="5 3"/>`)
    if (end < x1) parts.push(`<circle cx="${ex}" cy="${ey}" r="3" fill="${color}"/>`) // where it reaches 100%
  }
  // The weekly limit running out inside this window: a dotted line at that time, and a ring where this window's
  // projection of the same pace stands then.
  marks.forEach((m, i) => {
    const x = X(m.t), y = T + 10 + i * 12, right = x < (L + W - R) / 2
    const room = Math.floor(((right ? W - R - x : x - L) - 4) / CW)
    parts.push(`<line x1="${x}" x2="${x}" y1="${T}" y2="${T + CH}" stroke="${m.color}" stroke-dasharray="1 3"/>`)
    parts.push(t(right ? x + 3 : x - 3, y, fit(room, `weekly limit ${hhmm(m.t)}`, `weekly ${hhmm(m.t)}`), right ? 'start' : 'end', m.color))
    const rate = m.which === 'avg' ? p.avgRate : p.instRate
    const at = rate === undefined ? undefined : p.pct + rate * (m.t - now)
    if (at !== undefined && at <= 100) parts.push(`<circle cx="${x}" cy="${Y(at)}" r="3.5" fill="none" stroke="${m.color}" stroke-width="1.5"/>`)
  })
  parts.push(`<line x1="${X(now)}" x2="${X(now)}" y1="${T}" y2="${T + CH + 3}" stroke="${C.label}"/>`)
  parts.push(t(X(now), AX, 'now', 'middle', C.label, ' font-weight="600"'))
  if (reset) parts.push(t(W - R, AX, reset, 'end', C.limit))
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${parts.join('')}</svg>`
}

// The last hour's token spend in 2-minute bars, its own picture so the pane can collapse it.
export function barsSvg(spent: Spend[], now: number): string {
  const L = 34, R = 8, W = 360, BT = 4, BH = 36, H = BT + BH + 14
  const t = (x: number, y: number, s: string, a = 'start') =>
    `<text x="${x}" y="${y}" font-size="10" fill="${C.label}" font-family="${FONT}" text-anchor="${a}">${s}</text>`
  const vals = bucketSpend(spent, now, 30, 2 * MIN)
  const peak = Math.max(1, ...vals)
  const bw = (W - L - R) / vals.length
  const parts = vals.map((v, i) => {
    const h = (v / peak) * BH
    return `<rect x="${L + i * bw + 1}" y="${BT + BH - h}" width="${bw - 2}" height="${h}" rx="1" fill="${C.usage}" fill-opacity="${v === peak && v > 0 ? 0.9 : 0.55}"/>`
  })
  parts.push(t(L - 5, BT + 8, fmtTok(peak), 'end'))
  parts.push(`<line x1="${L}" x2="${W - R}" y1="${BT + BH}" y2="${BT + BH}" stroke="${C.tick}"/>`)
  parts.push(t(L, BT + BH + 12, hhmm(now - HOUR)), t((L + W - R) / 2, BT + BH + 12, hhmm(now - 30 * MIN), 'middle'), t(W - R, BT + BH + 12, 'now', 'end'))
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${parts.join('')}</svg>`
}

const SPARK = '▁▂▃▄▅▆▇█'
const spark = (vals: number[]) => {
  const peak = Math.max(1, ...vals)
  return vals.map(v => SPARK[Math.min(7, Math.floor((v / peak) * 7.999))]).join('')
}

async function record($: EngineInterface, limits: SessionRateLimit[]) {
  if (limits.length === 0) return
  const now = await $.clock.now()
  await update($, readings, list =>
    [...list, ...limits.map(l => ({ t: now, kind: l.kind, pct: l.percentUsed, resetsAt: l.resetsAt }))].slice(-2000),
  )
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'runway', description: 'Show the usage runway pane' })
    const out = await next(e)
    await record($, (await $.session.usage()).rateLimits)
    // Clock format and zone are preferences, so they outlive the session in $.store; anything else stored is ignored.
    const saved = await $.store.get('clock').catch(() => undefined)
    if (saved === 'normal' || saved === 'avionics') await update($, clock, () => saved)
    const savedZone = await $.store.get('zone').catch(() => undefined)
    if (typeof savedZone === 'string' && savedZone !== 'auto' && setZone(savedZone)) await update($, zoneAtom, () => savedZone)
    const savedStamps = await $.store.get('stamps').catch(() => undefined)
    if (savedStamps === 'on' || savedStamps === 'off') await update($, stamps, () => savedStamps)
    if ((await $.store.get('stampsAsked').catch(() => undefined)) === true) await update($, stampsAsked, () => true)
    void $.ui.open({ id: PANE, title: 'Usage runway' })
    // Times shown are to the minute: redraw every 30 s (the engine otherwise redraws only on new data).
    $.clock.every(30_000, () => $.ui.invalidate('ui.render'))
    return out
  })

  on('command.run', { command: 'runway' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Usage runway' })
    return { text: 'Usage runway pane opened.' }
  })

  // The time, so the model never guesses it: after each prompt, and after each tool call's result, errors included,
  // in subagents too. On until turned off in the pane; adds a line, replaces none, and steps aside for another clock.
  // shortcut: a clock another hook adds below this one at the prompt isn't seen there, only after the next tool call.
  // A stamp that fails is dropped: it must never block the prompt or tool call it rides on.
  on('prompt.submit', async ($, e, next) => {
    const s = await stampFor($, e.context).catch(() => undefined)
    return next(s ? { ...e, context: [...(e.context ?? []), s] } : e)
  })
  on('tool.call', async ($, e, next) => {
    const r = await next(e)
    if (r.deny !== undefined) return r
    const s = await stampFor($, r.context).catch(() => undefined)
    return s ? { ...r, context: [...(r.context ?? []), s] } : r
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits')) await record($, e.rateLimits)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    const u = e.usage
    if (u) {
      // Cache reads are excluded: they are cheap and would swamp the chart.
      const tokens = u.input_tokens + u.output_tokens + u.cache_creation_input_tokens
      const now = await $.clock.now()
      await update($, spend, list => [...list, { t: now, tokens }].slice(-5000))
    }
    return next(e)
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const els = $.ui.resolve(e)
    const { Box, Button, Select, Text } = els
    const now = await $.clock.now()
    const all = await read($, readings)
    const spent = await read($, spend)
    const hidden = await read($, barsHidden)
    const settings = await read($, settingsOpen)
    const clockNow: Clock = (await read($, clock)) === 'avionics' ? 'avionics' : 'normal'
    const zoneNow = await read($, zoneAtom)
    const stampsNow = (await read($, stamps)) === 'off' ? 'off' : 'on'
    const asked = await read($, stampsAsked), clash = await read($, stampClash)
    const setStamps = (v: 'on' | 'off') => {
      void update($, stamps, () => v)
      void update($, stampsAsked, () => true)
      void $.store.set('stamps', v).catch(() => undefined)
      void $.store.set('stampsAsked', true).catch(() => undefined)
    }
    setClock(clockNow) // nothing below awaits, so the whole draw uses this format and zone
    const zoned = zoneNow !== 'auto' && setZone(zoneNow)
    if (!zoned) setZone(undefined)
    const kinds = [...new Set(all.map(r => r.kind))]
    const projs = kinds.map(k => project(k, all, spent, now)).filter((p): p is Projection => !!p)
    projs.sort((a, b) => (EXPECTED.indexOf(a.kind) + 1 || 99) - (EXPECTED.indexOf(b.kind) + 1 || 99))
    const main = projs.find(p => p.kind === 'five_hour') ?? projs[0]
    const week = projs.find(p => p.kind === 'seven_day')
    const cols = e.props.bodyColumns
    const Svg = 'Svg' in els ? els.Svg : undefined // every surface but the terminal
    const rate = fmtTok((main?.tokenRate ?? 0) * MIN), total = fmtTok(spent.reduce((n, s) => n + s.tokens, 0))

    const header = (
      <Box flexDirection="row" justifyContent="space-between">
        <Text weight="semibold">
          {fit(cols - 12, `${clockLine(now, tzAbbr(now))}${zoned ? ` · ${cityOf(zoneNow) ?? zoneNow}` : ''}`, clockLine(now, tzAbbr(now)))}
        </Text>
        <Button key="settings" label={settings ? 'Done' : 'Settings'} dimColor onPress={() => update($, settingsOpen, o => !o)} />
      </Box>
    )
    const settingsRows = settings && (
      <Box flexDirection="column" marginBottom={1}>
        <Select
          key="clock"
          label="Time"
          options={[{ value: 'normal', label: '12-hour (5:35 PM)' }, { value: 'avionics', label: '24-hour (17:35) with UTC' }]}
          value={clockNow}
          onSelect={v => {
            const c: Clock = v === 'avionics' ? 'avionics' : 'normal'
            void update($, clock, () => c)
            void $.store.set('clock', c).catch(() => undefined)
          }}
        />
        <Select
          key="zone"
          label="Time zone"
          options={zoneOptions(now, zoned ? zoneNow : 'auto')}
          value={zonePicked(now, zoned ? zoneNow : 'auto')}
          onSelect={z => {
            void update($, zoneAtom, () => z)
            void $.store.set('zone', z).catch(() => undefined)
          }}
        />
        <Select
          key="stamps"
          label="Time stamps for Claude"
          options={[{ value: 'on', label: 'On: "Local time now" after each prompt and tool result' }, { value: 'off', label: 'Off' }]}
          value={stampsNow}
          onSelect={v => setStamps(v === 'off' ? 'off' : 'on')}
        />
      </Box>
    )
    // First run: stamps are on; say so once, with a way out. A clock another hook already gives wins, and is named.
    const stampNotice = !asked ? (
      <Box flexDirection="column" marginTop={1}>
        <Text>{fit(cols, 'Time stamps are on: Claude reads "Local time now" after each prompt and tool result. It adds a line and replaces nothing.', 'Time stamps for Claude are on.')}</Text>
        <Box flexDirection="row">
          <Button key="stamps-keep" label="Keep" onPress={() => setStamps('on')} />
          <Button key="stamps-off" label="Turn off" dimColor onPress={() => setStamps('off')} />
        </Box>
      </Box>
    ) : undefined
    const clashNote = stampsNow === 'on' && clash
      ? <Text dimColor>{fit(cols, 'Another hook already gives Claude the time, so these time stamps are skipped.', 'Time stamps skipped: another clock.')}</Text>
      : undefined

    // One block per window: what's used and when it resets, its chart, and when each pace would run it out.
    const blocks = projs.map(p => {
      const reset = (long: boolean) => p.resetMs === undefined ? '' : ` · resets ${when(p.resetMs, now, long)} (in ${dur(p.resetMs - now, long)})`
      const chart = Svg ? chartSvg(p, all, now, p.kind === 'five_hour' ? week : undefined) : undefined
      const paceLine = (label: string, run: number | undefined, color: string, path?: Point[]) => (
        <Text>
          <Text color={color}>● </Text>
          <Text dimColor>{fit(cols - 2, `${label}: ${pace(p, run, now, true, path)}`, `${label}: ${pace(p, run, now, false, path)}`)}</Text>
        </Text>
      )
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <Text weight="semibold">{kindName(p.kind)}</Text>
            <Text color={p.pct >= 80 ? C.limit : undefined}>{` ${p.pct}% used`}</Text>
            <Text dimColor>{fit(cols - kindName(p.kind).length - ` ${p.pct}% used`.length, reset(true), reset(false), '')}</Text>
          </Text>
          {chart && Svg && <Svg source={chart} alt={`${kindName(p.kind)}: ${p.pct}% used, with the projected pace${wasted(p, now) ? `, on track to waste ${wasted(p, now)!.pct}%` : ''}`} />}
          {paceLine('Recent pace', p.instRunway, C.inst, p.instPath)}
          {paceLine('Average pace', p.avgRunway, C.avg, p.avgPath)}
          {fullUse(p, now) && (
            <Text>
              <Text color={C.waste}>● </Text>
              <Text dimColor>{fit(cols - 2, `Full-use pace: ${fullUse(p, now)}, uses it all by the reset`, `Full-use pace: ${fullUse(p, now)}`)}</Text>
            </Text>
          )}
        </Box>
      )
    })
    // A window a subscription usually has, missing while others are reported: say so rather than leave a gap.
    const missing = projs.length ? EXPECTED.filter(k => !kinds.includes(k)) : []

    const sparkWidth = Math.max(10, Math.min(60, cols - 2))
    return (
      <Box flexDirection="column">
        {header}
        {settingsRows}
        {stampNotice}
        {clashNote}
        {projs.length === 0 && (
          <Text dimColor>{fit(cols, 'Waiting for usage limits: they arrive with the next reply (subscription plans only).', 'Waiting for usage limits.')}</Text>
        )}
        {blocks}
        {missing.map(k => <Text dimColor>{`${kindName(k)}: none reported for your plan`}</Text>)}
        <Box flexDirection="column" marginTop={1}>
          <Button
            key="tokens"
            label={`${hidden ? '▸' : '▾'} ${fit(cols - 2, `Token use, last hour · ${rate} per minute`, `Tokens · ${rate}/min`)}`}
            dimColor
            onPress={() => update($, barsHidden, h => !h)}
          />
          {!hidden && (Svg
            ? <Svg source={barsSvg(spent, now)} alt="Tokens spent in each 2 minutes of the last hour" />
            : <Text color={C.usage}>{spark(bucketSpend(spent, now, sparkWidth, 2 * MIN))}</Text>)}
        </Box>
        <Text dimColor>{fit(cols, `This session: ${spent.length} turns · ${total} tokens`, `${spent.length} turns · ${total} tokens`)}</Text>
      </Box>
    )
  })
}
