import { expect, test } from 'claude-code/testing'

import {
  barsSvg, chartSvg, dayName, fullUse, dur, fit, hhmm, offsetMin, pace, project, setClock, setZone, givesTime, stampLine, zonePicked, tzName, utcLabel, utcTime,
  wasted, wedge, weekPath, zoneOptions, zoomView,
} from './register'

const FONT = "system-ui,-apple-system,'Segoe UI',sans-serif"
const H = 3_600_000
const M = 60_000
const NOW = Date.parse('2026-11-25T12:00:00Z')
const RESET = new Date(NOW + 3 * H).toISOString() // 2h into a 5h window

test('average and recent pace, and how they read', () => {
  const readings = [
    { t: NOW - H, kind: 'five_hour', pct: 20, resetsAt: RESET },
    { t: NOW, kind: 'five_hour', pct: 40, resetsAt: RESET },
  ]
  // 20% moved over 200k tokens => 1e-4 % per token; 100k tokens in the last 10 min.
  const spend = [{ t: NOW - 0.5 * H, tokens: 100_000 }, { t: NOW - M, tokens: 100_000 }]
  const p = project('five_hour', readings, spend, NOW)!
  // average: 40% over 2h = 20%/h, 60% left => 3h, which equals time to reset.
  expect(Math.round(p.avgRunway! / M)).toBe(180)
  expect(pace(p, p.avgRunway, NOW, true)).toBe('lasts until reset')
  // recent: 100k tokens/10min * 1e-4 = 60%/h => 1h.
  expect(Math.round(p.instRunway! / M)).toBe(60)
  expect(pace(p, p.instRunway, NOW, false)).toBe(`runs out ${hhmm(NOW + H)} (in 1h)`)
  expect(pace(p, undefined, NOW, true)).toBe('estimating…')
  expect(dur((2 * 24 + 22) * H + 14 * M, true)).toBe('2 days 22 hours')
  expect(dur(3 * H + 10 * M)).toBe('3h 10m')
  expect(dur(M, true)).toBe('1 minute')
  expect(dur(5_000)).toBe('<1m')
})

test('a weekly pace that lasts says how much of the week it would waste', () => {
  // 2 days into the week at 20%: 10%/day, so 70% at the reset in 5 days, 30% wasted.
  const reset = new Date(NOW + 5 * 24 * H).toISOString()
  const p = project('seven_day', [{ t: NOW, kind: 'seven_day', pct: 20, resetsAt: reset }], [], NOW)!
  expect(pace(p, p.avgRunway, NOW, true, p.avgPath)).toBe('lasts until reset, on track to waste 30%')
  expect(pace(p, p.avgRunway, NOW, false, p.avgPath)).toBe('lasts until reset, 30% wasted')
  expect(pace(p, Infinity, NOW, false, weekPath(20, NOW + 5 * 24 * H, NOW, 0, 0))).toBe('lasts until reset, 80% wasted')
  // The chart hatches it between the path and 100%, and names it.
  expect(wasted(p, NOW)!.pct).toBe(30)
  const svg = chartSvg(p, [{ t: NOW, kind: 'seven_day', pct: 20, resetsAt: reset }], NOW)!
  expect(svg.includes('fill="url(#usage-runway-waste)"')).toBe(true)
  expect(svg.includes('>30% wasted<')).toBe(true) // too thin at the reset for two lines
  // The exhaustion line: 80% left over 5 days.
  expect(svg.includes('stroke="#10b981" stroke-width="1.6"')).toBe(true)
  expect(fullUse(p, NOW)).toBe('16.0% a day')
  // A pace running out wastes nothing: no hatching.
  const out = project('seven_day', [{ t: NOW, kind: 'seven_day', pct: 90, resetsAt: reset }], [], NOW)!
  expect(wasted(out, NOW)).toBe(undefined)
  expect(fullUse(out, NOW)).toBe(undefined)
  expect(chartSvg(out, [{ t: NOW, kind: 'seven_day', pct: 90, resetsAt: reset }], NOW)!.includes('usage-runway-waste')).toBe(false)
})

test('the waste is a wedge under the exhaustion line: 0 now, the waste at the reset, nothing where a burst runs ahead', () => {
  // From 20% now to 100% at +10h; the path bursts to 50% at +2h (the line is at 36%), then crawls to 60% at the reset.
  const w = wedge([[NOW, 20], [NOW + 2 * H, 50], [NOW + 10 * H, 60]], 100)
  expect(w[0]).toEqual([NOW, 20])
  expect(w.at(-1)).toEqual([NOW + 10 * H, 100])
  expect(w.at(-2)).toEqual([NOW + 10 * H, 60]) // 40% wasted at the reset
  expect(w.every(([t, u]) => u <= 20 + 8 * ((t - NOW) / H) + 1e-9)).toBe(true) // never above the line
  // The path crosses back under the line between +2h and +10h: a point on both.
  const x = w.find(([t]) => t > NOW + 2 * H && t < NOW + 10 * H)!
  expect(Math.abs(x[1] - (20 + 8 * ((x[0] - NOW) / H))) < 1e-9).toBe(true)
})

test('the weekly average comes from whole days: the same pace at bedtime as on waking', () => {
  // A week from 4 AM UTC; 16% a day, used between 8 AM and midnight.
  setZone('UTC')
  try {
    const D = 24 * H, ws = Date.parse('2026-11-23T04:00:00Z'), reset = new Date(ws + 7 * D).toISOString()
    const r = (h: number, pct: number) => ({ t: ws + h * H, kind: 'seven_day', pct, resetsAt: reset })
    const week = [r(20, 16), r(44, 32)]
    const perDay = (now: number, rs = week) => { const a = project('seven_day', rs.filter(x => x.t <= now), [], now)!.avgRate; return a && +(a * D).toFixed(9) }
    expect(perDay(ws + 20 * H)).toBe(undefined) // the first bedtime: no 4 AM since the week began, no whole day yet
    expect(perDay(ws + 33 * H)).toBe(16) // waking on day 2: day 1's 16% over its 24 hours
    expect(perDay(ws + 44 * H)).toBe(16) // that night at 32%: still 16% a day, today on top of it
    expect(perDay(ws + 53 * H)).toBe(16) // waking on day 3: 32% over 2 days
    // A session first reading after the 4 AM: that reading stands in for it.
    expect(perDay(ws + 32 * H, [r(32, 20)])).toBe(20)
  } finally {
    setZone(undefined)
  }
})

test('a burst hands over to the average pace at the 5-hour reset', () => {
  const D = 24 * H, at = (path: [number, number][]) => path.at(-1)!
  // A 10%/h burst for the hour left in this 5-hour window, then 0.5%/h.
  const burst = weekPath(20, NOW + 2 * D, NOW, 10 / H, 0.5 / H, NOW + H)
  expect(burst[1]).toEqual([NOW + H, 30])
  expect(Math.abs(at(burst)[1] - (30 + 0.5 * 47)) < 1e-9).toBe(true)
  // Fast enough to run out inside the burst: it stops at 100%.
  expect(weekPath(90, NOW + 2 * D, NOW, 20 / H, 0.5 / H, NOW + H)).toEqual([[NOW, 90], [NOW + H / 2, 100]])
})

test('the weekly chart draws the recent pace only to the 5-hour reset, never bent into the average', () => {
  const D = 24 * H, reset = new Date(NOW + 2 * D).toISOString(), rs = [{ t: NOW, kind: 'seven_day', pct: 20, resetsAt: reset }]
  const base = project('seven_day', rs, [], NOW)!
  // 10%/h for the hour left in this 5-hour window, then the average.
  const p = { ...base, instRate: 10 / H, instPath: weekPath(20, NOW + 2 * D, NOW, 10 / H, 0.5 / H, NOW + H) }
  expect(p.instPath).toHaveLength(3)
  const svg = chartSvg(p, rs, NOW)!
  const amber = [...svg.matchAll(/<polyline points="([^"]+)" fill="none" stroke="#f59e0b"/g)].map(m => m[1]!.split(' '))
  expect(amber).toHaveLength(1)
  expect(amber[0]).toHaveLength(2) // now, and the 5-hour reset: one straight piece
})

test('the clock: 12-hour by default, 24-hour with UTC, weekdays in words', () => {
  expect(hhmm(new Date(2026, 0, 1, 17, 5).getTime())).toBe('5:05 PM')
  expect(hhmm(new Date(2026, 0, 1, 17, 0).getTime())).toBe('5 PM')
  expect(hhmm(new Date(2026, 0, 1, 0, 0).getTime())).toBe('12 AM')
  expect(hhmm(new Date(2026, 0, 1, 12, 30).getTime())).toBe('12:30 PM')
  setClock('avionics')
  try {
    expect(hhmm(new Date(2026, 0, 1, 14, 5).getTime())).toBe('14:05')
    expect(hhmm(new Date(2026, 0, 1, 0, 0).getTime())).toBe('00:00')
  } finally {
    setClock('normal')
  }
  expect(utcTime(Date.UTC(2026, 0, 1, 9, 37))).toBe('09:37 UTC')
  expect(dayName(new Date(2026, 10, 25, 12).getTime())).toBe('Wed 25')
  expect(dayName(new Date(2026, 10, 25, 12).getTime(), true)).toBe('Wednesday 25')
  expect(/UTC([+−]\d{1,2}(:\d\d)?|±0)$/.test(tzName(NOW))).toBe(true)
})

// Tick labels come from the runtime's local timezone, so expectations use the same formatters.
test('the time axis: hours for five-hour, every day named for seven-day, midnights drawn', () => {
  // A reading at the window's start: the data fills it, so no zoom.
  const five = [{ t: NOW - 2 * H, kind: 'five_hour', pct: 0, resetsAt: RESET }, { t: NOW, kind: 'five_hour', pct: 40, resetsAt: RESET }]
  const svg5 = chartSvg(project('five_hour', five, [], NOW)!, five, NOW)!
  // 2h into the window: the start hour sits on the left edge and now's hour under "now", both dropped; the reset is in red.
  for (const ms of [NOW - H, NOW + H]) expect(svg5.includes(`>${hhmm(ms)}<`)).toBe(true)
  for (const ms of [NOW - 2 * H, NOW]) expect(svg5.includes(`>${hhmm(ms)}<`)).toBe(false)
  expect(svg5.includes(`>${hhmm(NOW + 3 * H)}<`)).toBe(true)
  expect(svg5.includes('>now<')).toBe(true)

  const bars = barsSvg([], NOW)
  for (const s of [hhmm(NOW - H), hhmm(NOW - 30 * M), 'now']) expect(bars.includes(`>${s}<`)).toBe(true)

  const WR = new Date(NOW + 3.5 * 24 * H).toISOString()
  const week = [{ t: NOW - 3.4 * 24 * H, kind: 'seven_day', pct: 1, resetsAt: WR }, { t: NOW, kind: 'seven_day', pct: 12, resetsAt: WR }]
  const svg7 = chartSvg(project('seven_day', week, [], NOW)!, week, NOW)!
  expect(svg7.includes(`>${dayName(NOW + 3.5 * 24 * H, true).split(' ')[0]} ${hhmm(NOW + 3.5 * 24 * H)}<`)).toBe(true)
  // Every day is named in the chart's body, short, as a full name won't fit a seventh of it; none past the reset.
  expect(svg7.includes(`>${dayName(NOW + 5 * 24 * H)}<`)).toBe(false)
  for (const ms of [NOW - 24 * H, NOW, NOW + 24 * H]) expect(svg7.includes(`>${dayName(ms)}<`)).toBe(true)
  // Every midnight inside the window is a line, and alternate days are shaded.
  let midnights = 0
  for (let m = new Date(NOW - 3.5 * 24 * H).setHours(0, 0, 0, 0); m < NOW + 3.5 * 24 * H; m = new Date(m).setDate(new Date(m).getDate() + 1)) if (m > NOW - 3.5 * 24 * H) midnights++
  expect((svg7.match(/stroke="rgba\(136,136,136,0\.7\)"/g) ?? []).length).toBe(midnights)
  expect((svg7.match(/fill="rgba\(136,136,136,0\.08\)"/g) ?? []).length >= 3).toBe(true)
  // 12% of the week, on pace to waste most of it: the % axis keeps 100% in view for the hatched waste; the time axis
  // keeps the whole window (no overview strip).
  for (const g of [0, 50, 100]) expect(svg7.includes(`>${g}%<`)).toBe(true)
  expect(svg7.includes('fill-opacity="0.12"')).toBe(false)
})

test('no readings, no projection; flat usage lasts; a window of unknown length has no chart', () => {
  expect(project('five_hour', [], [], NOW)).toBe(undefined)
  const p = project('five_hour', [{ t: NOW, kind: 'five_hour', pct: 0, resetsAt: RESET }], [], NOW)!
  expect(p.avgRunway).toBe(Infinity)
  expect(p.instRunway).toBe(undefined)
  const spendLimit = [{ t: NOW, kind: 'spend_limit', pct: 30 }]
  expect(chartSvg(project('spend_limit', spendLimit, [], NOW)!, spendLimit, NOW)).toBe(undefined)
})

// 20 minutes of data, 2h into a 5h window. At 32% the average pace lasts until the reset; at 80% it runs out in 30 minutes.
const LASTS = [{ t: NOW - 20 * M, kind: 'five_hour', pct: 30, resetsAt: RESET }, { t: NOW, kind: 'five_hour', pct: 32, resetsAt: RESET }]
const ZOOMED = [{ t: NOW - 20 * M, kind: 'five_hour', pct: 70, resetsAt: RESET }, { t: NOW, kind: 'five_hour', pct: 80, resetsAt: RESET }]

test('every pace lasting until the reset shows the whole window, with no overview strip', () => {
  const p = project('five_hour', LASTS, [], NOW)!
  const v = zoomView(p, LASTS, NOW)
  expect([v.x0, v.x1]).toEqual([NOW - 2 * H, NOW + 3 * H])
  expect(chartSvg(p, LASTS, NOW)!.includes('fill-opacity="0.12"')).toBe(false)
  // No estimate yet (a lone reading, no spend): the short stretch still zooms in.
  const lone = [{ t: NOW - 20 * M, kind: 'five_hour', pct: 30 }, { t: NOW, kind: 'five_hour', pct: 32 }]
  const q = { ...project('five_hour', lone, [], NOW)!, windowStart: NOW - 2 * H, resetMs: NOW + 3 * H, avgRunway: undefined }
  expect(zoomView(q, lone, NOW).x1 < NOW + H).toBe(true)
})

test('a pace running out zooms in to just past it, with an overview strip and every % line labelled', () => {
  const p = project('five_hour', ZOOMED, [], NOW)!
  expect(Math.round(p.avgRunway! / M)).toBe(30)
  const v = zoomView(p, ZOOMED, NOW)
  expect(v.zoomed).toBe(true)
  expect(Math.round((NOW - v.x0) / M)).toBe(22)
  expect(Math.round((v.x1 - NOW) / M)).toBe(34) // 30 minutes, and 8% of the view beyond
  expect([v.y0, v.y1, v.ystep]).toEqual([60, 100, 10])
  const svg = chartSvg(p, ZOOMED, NOW)!
  expect(svg.includes('fill-opacity="0.12"')).toBe(true) // the bracket on the overview strip
  for (const g of [60, 70, 80, 90, 100]) expect(svg.includes(`>${g}%<`)).toBe(true)
  expect(svg.includes(`>${hhmm(NOW + 3 * H)} →<`)).toBe(true)
  expect((svg.match(/<circle/g) ?? []).length).toBe(3) // a dot per reading, and where the average reaches 100%
})

test('the overview strip marks where a pace runs out, inside the zoomed view', () => {
  // 30% → 60% in 20 minutes, 2h in: the average (30%/h) runs out in 1h 20m; the view reaches just past it.
  const r = [{ t: NOW - 20 * M, kind: 'five_hour', pct: 30, resetsAt: RESET }, { t: NOW, kind: 'five_hour', pct: 60, resetsAt: RESET }]
  const p = project('five_hour', r, [], NOW)!
  const x1 = zoomView(p, r, NOW).x1
  expect(x1 > NOW + p.avgRunway! && x1 < NOW + 1.2 * p.avgRunway!).toBe(true)
  const svg = chartSvg(p, r, NOW)!
  expect(svg.includes('stroke="#8b5cf6" stroke-width="2.5"')).toBe(true)
  // Its time named above the strip, in its colour.
  expect(svg.includes(`fill="#8b5cf6" font-family="${FONT}" text-anchor="middle" font-weight="600">${hhmm(NOW + p.avgRunway!)}<`)).toBe(true)
})

test('a zoomed axis labels a tick every 10 minutes or finer, AM/PM said once', () => {
  const svg = chartSvg(project('five_hour', ZOOMED, [], NOW)!, ZOOMED, NOW)!
  const labels = [...svg.matchAll(/font-size="10" fill="[^"]+" font-family="[^"]+" text-anchor="middle">(\d{1,2}(?::\d\d)?(?: [AP]M)?)</g)].map(m => m[1]!)
  expect(labels.length >= 4).toBe(true)
  expect(labels.filter(l => / [AP]M$/.test(l)).length <= 2).toBe(true)
})

test('the weekly limit running out inside the five-hour window is marked on it', () => {
  const p = project('five_hour', LASTS, [], NOW)!
  const week = { kind: 'seven_day', pct: 95, tokenRate: 0, avgRunway: H, instRunway: 10 * H }
  const svg = chartSvg(p, LASTS, NOW, week)!
  // Only the average lands in the window, with a ring on the five-hour average line.
  expect((svg.match(/weekly/g) ?? []).length).toBe(1)
  expect(svg.includes(`>weekly limit ${hhmm(NOW + H)}<`)).toBe(true)
  expect(svg.includes('r="3.5"')).toBe(true)
  expect(chartSvg(p, LASTS, NOW, { ...week, avgRunway: 10 * H })!.includes('weekly')).toBe(false)
  // A zoomed view stretches past its own run-out to show it.
  const z = project('five_hour', ZOOMED, [], NOW)!
  expect(zoomView(z, ZOOMED, NOW, [NOW + H]).x1 > NOW + H).toBe(true)
})

test('zoomed in on a week, the overview strip still names every day to the reset', () => {
  const WR = new Date(NOW + 2.2 * 24 * H).toISOString()
  const wk = [{ t: NOW - 25 * M, kind: 'seven_day', pct: 92, resetsAt: WR }, { t: NOW, kind: 'seven_day', pct: 94, resetsAt: WR }]
  const svg = chartSvg(project('seven_day', wk, [], NOW)!, wk, NOW)!
  // A day cut short by the reset may get its weekday alone.
  for (const ms of [NOW - 2 * 24 * H, NOW, NOW + 24 * H, NOW + 2 * 24 * H]) expect(svg.includes(`>${dayName(ms).split(' ')[0]}`)).toBe(true)
  // No next-day arrow (the five-hour chart's alone), and no reset on the axis: it is over a day past the view's end.
  expect((svg.match(/→</g) ?? []).length).toBe(0)
  expect(svg.includes('fill="#ef4444" font-family')).toBe(false)
})

test('a day too narrow to name across is named vertically', () => {
  // The reset 3 hours after a local midnight leaves that last day a 3-hour sliver.
  const reset = new Date(NOW + 3 * 24 * H).setHours(0, 0, 0, 0) + 3 * H
  const wk = [{ t: reset - 7 * 24 * H + H, kind: 'seven_day', pct: 1, resetsAt: new Date(reset).toISOString() }, { t: NOW, kind: 'seven_day', pct: 40, resetsAt: new Date(reset).toISOString() }]
  const svg = chartSvg(project('seven_day', wk, [], NOW)!, wk, NOW)!
  expect((svg.match(/rotate\(-90/g) ?? []).length).toBe(1)
  expect(svg.includes(`>${dayName(reset, true)}<`)).toBe(true)
})

test('a zoomed five-hour view points to the next day when it starts before the reset', () => {
  // 2 hours before a local midnight, with the reset an hour after it; the zoomed view ends 20 minutes from now.
  const midnight = new Date(NOW + 24 * H).setHours(0, 0, 0, 0), now = midnight - 2 * H, reset = new Date(midnight + H).toISOString()
  const r = [{ t: now - 20 * M, kind: 'five_hour', pct: 70, resetsAt: reset }, { t: now, kind: 'five_hour', pct: 80, resetsAt: reset }]
  expect(chartSvg(project('five_hour', r, [], now)!, r, now)!.includes(`>${dayName(midnight, true)} →<`)).toBe(true)
  // The reset before midnight: no next day to point to, only the reset's arrow.
  const early = r.map(x => ({ ...x, resetsAt: new Date(midnight - 10 * M).toISOString() }))
  const svg = chartSvg(project('five_hour', early, [], now)!, early, now)!
  expect(svg.includes(' →<')).toBe(true)
  expect(svg.includes(`>${dayName(midnight, true)} →<`)).toBe(false)
})

test('labels are written out in full unless the space is too narrow', () => {
  expect(fit(20, 'tokens per minute', 'tok/min')).toBe('tokens per minute')
  expect(fit(10, 'tokens per minute', 'tok/min')).toBe('tok/min')
  expect(fit(3, 'tokens per minute', 'tok/min')).toBe('tok/min')
})

test('a chosen zone sets the clock, the weekday and daylight saving', () => {
  const T0 = Date.UTC(2026, 0, 1, 0, 5) // a Thursday
  try {
    expect(setZone('Asia/Tokyo')).toBe(true)
    expect(hhmm(T0)).toBe('9:05 AM')
    expect(dayName(T0, true)).toBe('Thursday 1')
    expect(tzName(T0).endsWith('UTC+9')).toBe(true)
    setZone('Asia/Kolkata')
    expect(hhmm(T0)).toBe('5:35 AM')
    setZone('America/New_York')
    expect(dayName(T0)).toBe('Wed 31')
    expect(offsetMin(T0)).toBe(-300)
    expect(offsetMin(Date.UTC(2026, 6, 1))).toBe(-240)
    // Day labels on a chart follow the zone: New York's Wednesday 31 is named, though it's already Thursday in UTC.
    const r = [{ t: T0 - M, kind: 'five_hour', pct: 0, resetsAt: new Date(T0 + 3 * H).toISOString() }, { t: T0, kind: 'five_hour', pct: 10, resetsAt: new Date(T0 + 3 * H).toISOString() }]
    expect(chartSvg(project('five_hour', r, [], T0)!, r, T0)!.includes('Wednesday 31')).toBe(true)
    expect(setZone('Not/A_Zone')).toBe(false)
    expect(hhmm(T0)).toBe(hhmm(T0 + 0)) // back on this computer's zone, no throw
  } finally {
    setZone()
  }
})

test('the zone dropdown: one city per band, west to east, none for this computer', () => {
  const T1 = Date.UTC(2026, 0, 15)
  const winter = zoneOptions(T1, 'auto')
  const labels = winter.map(o => o.label)
  // No entry of its own for this computer: its band's city shows as picked, wherever this test runs.
  expect(labels.some(l => /this computer/.test(l))).toBe(false)
  const picked = zonePicked(T1, 'auto')
  expect(offsetMin(T1, picked)).toBe(-new Date(T1).getTimezoneOffset())
  expect(zonePicked(T1, 'Asia/Kolkata')).toBe('Asia/Kolkata')
  expect(labels[0]!.startsWith('UTC−12 · Baker Island')).toBe(true)
  expect(labels.at(-1)!.startsWith('UTC+14 · Kiritimati')).toBe(true)
  for (const l of ['UTC±0 · London', 'UTC+5:30 · Delhi', 'UTC−5 · New York', 'UTC+9 · Tokyo']) expect(labels.includes(l)).toBe(true)
  const mins = labels.map(l => {
    const m = /^UTC(?:±0|([+−])(\d+)(?::(\d\d))?) /.exec(l)!
    return m[1] ? (m[1] === '−' ? -1 : 1) * (+m[2]! * 60 + +(m[3] ?? 0)) : 0
  })
  for (let i = 1; i < mins.length; i++) expect(mins[i]! > mins[i - 1]!).toBe(true) // one city per band, in order
  // In July London is on summer time, so Reykjavík names the UTC band; a picked zone stays listed in a taken band.
  const summer = zoneOptions(Date.UTC(2026, 6, 15), 'Europe/London').map(o => o.label)
  expect(summer.some(l => l.startsWith('UTC±0 · Reykjavík'))).toBe(true)
  expect(summer.some(l => l.startsWith('UTC+1 · London'))).toBe(true)
})

const PANE = {
  plugin: 'usage-runway',
  component: 'Pane',
  requestId: 'usage-runway',
  props: { title: 'Usage runway', isFocused: false, bodyColumns: 50, placement: 'dock', scroll: { offset: 0, bodyRows: 30 }, view: {} },
} as const

// A session whose usage reports `limits`, its timer refused and $.store held in `stored`.
async function startWith($: any, on: any, limits: { kind: string; percentUsed: number; resetsAt?: string }[]) {
  const stored: Record<string, unknown> = {}
  on('command.register', () => ({ value: { command: 'runway' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ deny: 'no timer in this test' }))
  on('store.get', (_: unknown, e: { key: string }) => ({ value: stored[e.key] }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => ((stored[e.key] = e.value), { value: undefined }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: limits } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  return stored
}
const FIVE = { kind: 'five_hour', percentUsed: 40, resetsAt: RESET }
const WEEK = { kind: 'seven_day', percentUsed: 12, resetsAt: new Date(NOW + 3 * 24 * H).toISOString() }

// Engine stubs for the stamp tests: the prompt as it reaches the bottom, and a tool that answers, errs or refuses;
// `theirs`, a context another hook gave the result.
function stampStubs(on: any, theirs?: string[]) {
  const seen: { prompt?: any } = {}
  on('prompt.submit', (_: unknown, e: any) => ((seen.prompt = e), { text: e.text }))
  on('tool.call', (_: unknown, e: any) => (e.command === 'bad' ? { result: {}, isError: true } : e.command === 'no' ? { deny: 'refused' } : { result: {}, ...(theirs ? { context: theirs } : {}) }))
  return seen
}

test('time stamps are on by default: after each prompt and tool result, an error too, never a refused call', async ($, on) => {
  const seen = stampStubs(on)
  await startWith($, on, [])
  setZone('UTC')
  try {
    expect(stampLine(NOW)).toBe('Local time now: 12:00:00 UTC')
  } finally {
    setZone(undefined)
  }
  // The plugin under test is its own copy of the module, on this computer's zone: its line is this copy's with none set.
  const line = stampLine(NOW)
  await $.prompt.submit({ text: 'hi', context: ['theirs'], wait: false, origin: { kind: 'composer' } })
  expect(seen.prompt.context).toEqual(['theirs', line])
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toEqual([line])
  expect((await $.tool.call({ tool: 'Bash', command: 'bad' })).context).toEqual([line])
  expect((await $.tool.call({ tool: 'Bash', command: 'no' })).context).toBe(undefined)
})

test('the first run says stamps are on, once; Turn off stops them and is kept', async ($, on) => {
  const seen = stampStubs(on)
  const stored = await startWith($, on, [])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Time stamps (are on|for Claude are on)/ })).toBeTruthy()
  await ui.press({ key: 'stamps-off' })
  expect(await ui.find({ type: 'Text', text: /^Time stamps (are on|for Claude are on)/ })).toBeFalsy()
  expect(stored).toEqual({ stamps: 'off', stampsAsked: true })
  await $.prompt.submit({ text: 'hi', wait: false, origin: { kind: 'composer' } })
  expect(seen.prompt.context ?? []).toEqual([])
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toBe(undefined)
  await ui.unmount()
})

test('a choice made in an earlier session is kept, and its notice not shown again', async ($, on) => {
  const seen = stampStubs(on)
  on('store.get', (_: unknown, e: { key: string }) => ({ value: ({ stamps: 'off', stampsAsked: true } as Record<string, unknown>)[e.key] }))
  on('command.register', () => ({ value: { command: 'runway' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: NOW }))
  on('clock.every', () => ({ deny: 'no timer in this test' }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: [] } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Time stamps (are on|for Claude are on)/ })).toBeFalsy()
  await $.prompt.submit({ text: 'hi', wait: false, origin: { kind: 'composer' } })
  expect(seen.prompt.context ?? []).toEqual([])
  await ui.unmount()
})

test('another clock wins: no second stamp, and the pane says why', async ($, on) => {
  const seen = stampStubs(on, ['Current time: 9:41 AM'])
  await startWith($, on, [])
  expect((await $.tool.call({ tool: 'Bash', command: 'ls' })).context).toEqual(['Current time: 9:41 AM'])
  await $.prompt.submit({ text: 'hi', context: ['theirs'], wait: false, origin: { kind: 'composer' } })
  expect(seen.prompt.context).toEqual(['theirs'])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /another (hook|clock)/i })).toBeTruthy()
  await ui.unmount()
  expect(givesTime(['Exit code 0 after 12:30 of work'])).toBe(false)
  expect(givesTime(['Local time now: 18:52:12 PST'])).toBe(true)
})

test('the pane draws on every surface', async ($, on) => {
  await startWith($, on, [FIVE])
  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect(await ui.find({ type: 'Text', text: '5-hour limit' })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^Average pace: / })).toBeTruthy()
    await ui.unmount()
  }
})

test('each window gets its own chart, with the token bars under them', async ($, on) => {
  await startWith($, on, [FIVE, WEEK])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.findAll({ type: 'Svg' })).toHaveLength(3)
  await ui.unmount()
})

test('a window the plan lacks is named as not reported', async ($, on) => {
  await startWith($, on, [WEEK])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: '5-hour limit: none reported for your plan' })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: 'Weekly limit' })).toBeTruthy()
  await ui.unmount()
})

test('no limits at all: the pane says it is waiting, not that a window is missing', async ($, on) => {
  await startWith($, on, [])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.find({ type: 'Text', text: /^Waiting for usage limits/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /none reported/ })).toBeFalsy()
  await ui.unmount()
})

test('a 30-second timer redraws the pane, so the times stay current', async ($, on) => {
  const periods: number[] = []
  const invalidated: string[] = []
  // The first period fires; the second is refused, which ends the interval.
  on('clock.every', (_, e) => (periods.push(e.ms), periods.length === 1 ? { value: undefined } : { deny: 'test over' }))
  on('ui.invalidate', (_, e) => (invalidated.push(e.event), { value: undefined }))
  on('command.register', () => ({ value: { command: 'runway' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('clock.now', () => ({ value: NOW }))
  on('session.usage', () => ({ value: { startedAt: NOW, context: { window: 200_000 }, rateLimits: [] } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  for (let i = 0; i < 20 && invalidated.length === 0; i++) await Promise.resolve()
  expect(periods[0]).toBe(30_000)
  expect(invalidated).toEqual(['ui.render'])
})

test('the token bars collapse and expand with a press', async ($, on) => {
  await startWith($, on, [FIVE])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.findAll({ type: 'Svg' })).toHaveLength(2) // the five-hour chart and the bars
  await ui.press({ key: 'tokens' })
  expect(await ui.findAll({ type: 'Svg' })).toHaveLength(1)
  await ui.press({ key: 'tokens' })
  expect(await ui.findAll({ type: 'Svg' })).toHaveLength(2)
  await ui.unmount()
})

test('Settings opens the time and zone pickers; 24-hour adds UTC, a zone names its city', async ($, on) => {
  const stored = await startWith($, on, [FIVE])
  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  expect(await ui.findAll({ type: 'Select' })).toHaveLength(0)
  await ui.press({ key: 'settings' })
  expect(await ui.findAll({ type: 'Select' })).toHaveLength(3)
  await ui.select({ key: 'zone', value: 'Asia/Kolkata' })
  expect(await ui.find({ type: 'Text', text: '5:30 PM UTC+5:30 · Delhi' })).toBeTruthy()
  await ui.select({ key: 'clock', value: 'avionics' })
  expect(await ui.find({ type: 'Text', text: '17:30 UTC+5:30 · 12:00 UTC · Delhi' })).toBeTruthy()
  expect(stored).toEqual({ zone: 'Asia/Kolkata', clock: 'avionics' })
  await ui.press({ key: 'settings' })
  expect(await ui.findAll({ type: 'Select' })).toHaveLength(0)
  await ui.unmount()
  setZone()
  setClock('normal')
})
