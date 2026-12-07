import { expect, test } from 'claude-code/testing'

import { chartSvg, pace, project } from './register'
import type { Point, Projection } from './register'
import type { Reading, Spend } from '../types'

// Fuzzes the weekly projection end to end: readings -> project -> weekPath -> pace -> both charts. Inputs are drawn
// from edge values most of the time, so the corners come up in a few thousand cases; each case is tagged with the
// corners it reached and the run fails if a tag never came up. Silent on a pass; on a failure, one line: the case
// number, the broken invariant and the case's inputs (times in minutes from now). Same SEED, same cases.
const SEED = 1, CASES = 2000, MIN_HITS = 5
const M = 60_000, H = 60 * M, D = 24 * H, FIVE = 5 * H, NOW = Date.parse('2026-11-25T12:00:00Z'), EPS = 1e-6

function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296
  }
}

test('fuzz: the weekly projection holds its invariants in every corner', () => {
  const r = rng(SEED)
  const pick = <T,>(xs: T[]) => xs[Math.floor(r() * xs.length)]!
  const edge = (edges: number[], lo: number, hi: number) => (r() < 0.6 ? pick(edges) : lo + r() * (hi - lo))
  const hits: Record<string, number> = {}
  const tag = (t: string) => void (hits[t] = (hits[t] ?? 0) + 1)

  for (let i = 0; i < CASES; i++) {
    const wReset = NOW + Math.round(edge([-H, 0, 1, M, H, FIVE, FIVE + 1, 2 * D, 7 * D], 0, 7 * D)) // resets come as ISO strings: whole ms
    const wPct = edge([0, 1, 50, 99, 99.9, 100, 120], 0, 100), wPct0 = Math.max(0, wPct - pick([0, 1, 5, 30]))
    const hasFive = r() < 0.85, paired = r() < 0.8
    const fReset = NOW + Math.round(edge([-H, 0, 1, M, H, FIVE, wReset - NOW, wReset - NOW + H], -H, FIVE))
    const fPct = edge([0, 10, 50, 99, 100, 130], 0, 100), fPct0 = Math.max(0, fPct - pick([0, 5, 10, 11, 50]))
    const t0 = NOW - pick([M, H, 4 * H, 6 * H])
    const tokens = pick([0, 1, 1e3, 1e6]), recent = pick([0, 1, 1e3, 1e6])
    const iso = (ms: number) => new Date(ms).toISOString()
    const readings: Reading[] = [
      { t: t0, kind: 'seven_day', pct: wPct0, resetsAt: iso(wReset) },
      ...(hasFive && paired ? [{ t: t0, kind: 'five_hour', pct: fPct0, resetsAt: iso(fReset) }] : []),
      { t: NOW, kind: 'seven_day', pct: wPct, resetsAt: iso(wReset) },
      ...(hasFive ? [{ t: NOW, kind: 'five_hour', pct: fPct, resetsAt: iso(fReset) }] : []),
    ]
    const spend: Spend[] = [{ t: t0 + 1, tokens }, { t: NOW - M, tokens: recent }]
    const inputs = () => JSON.stringify({
      wReset: (wReset - NOW) / M, wPct, wPct0, five: hasFive && { fReset: (fReset - NOW) / M, fPct, fPct0, paired },
      t0: (t0 - NOW) / M, tokens, recent,
    })
    const fail = (what: string): never => { throw new Error(`fuzz case ${i}: ${what}: ${inputs()}`) }
    const check = (ok: boolean, what: string) => { if (!ok) fail(what) }

    let p!: Projection, five: Projection | undefined
    try {
      p = project('seven_day', readings, spend, NOW)!
      five = project('five_hour', readings, spend, NOW)
    } catch (e) { fail(`project threw ${e}`) }
    tag(!hasFive ? 'no five-hour readings' : fReset <= NOW ? 'five-hour window already reset' : fPct >= 100 ? 'five-hour limit full' : 'five-hour window open')
    if (wReset <= NOW) tag('weekly reset past')
    if (wPct >= 100) tag('weekly limit full')
    if (hasFive && fReset > wReset) tag('weekly reset before the five-hour one')
    if (p.instRate === undefined) tag('no recent pace')
    if (p.avgRate === 0) tag('zero average pace')

    // The same inputs weekPath got, worked out here again so the oracles don't lean on project's wiring.
    const open = five?.resetMs !== undefined && five.resetMs > NOW
    const curEnd = open ? five!.resetMs! : NOW + FIVE
    for (const [name, rate, later, path, run] of [
      ['average', p.avgRate, p.avgRate, p.avgPath, p.avgRunway],
      ['recent', p.instRate, p.avgRate ?? p.instRate, p.instPath, p.instRunway],
    ] as const) {
      if (rate === undefined) { check(path === undefined, `${name}: a path without a pace`); continue }
      if (!path) fail(`${name}: a pace without a path`)
      const at = (q: Point) => `[${(q[0] - NOW) / M}m, ${q[1]}]`
      check(path![0]![0] === NOW && path![0]![1] === wPct, `${name}: starts at ${at(path![0]!)}, not now`)
      for (let j = 1; j < path!.length; j++) {
        const a = path![j - 1]!, b = path![j]!
        check(b[0] > a[0], `${name}: time stalls or goes back at ${at(a)} -> ${at(b)}`)
        check(b[1] >= a[1] - EPS, `${name}: % used falls at ${at(a)} -> ${at(b)}`)
      }
      const end = path!.at(-1)!
      check(end[1] <= Math.max(100, wPct) + EPS, `${name}: ends past 100% at ${at(end)}`)
      check(end[0] <= Math.max(NOW, wReset), `${name}: ends after the weekly reset at ${at(end)}`)
      if (end[1] < 100 && wReset > NOW) check(end[0] === wReset, `${name}: stops short of the reset at ${at(end)}`)
      if (wPct < 100) {
        // `rate` until the 5-hour reset, `later` after it: two straight pieces.
        const line = Math.min(100, wPct + Math.max(0, rate) * Math.max(0, Math.min(curEnd, wReset) - NOW) + Math.max(0, later!) * Math.max(0, wReset - curEnd))
        check(Math.abs(end[1] - line) <= EPS * Math.max(1, line), `${name}: path ends at ${end[1]}, the two-piece line at ${line}`)
      }
      if (rate !== later && wReset > curEnd) tag('burst hands over to the average')
      check(run === (end[1] >= 100 ? end[0] - NOW : Infinity), `${name}: runway ${run} disagrees with the path's end ${at(end)}`)

      const line = pace(p, run, NOW, true, path) + ' | ' + pace(p, run, NOW, false, path)
      check(!/NaN|undefined|Infinity|-\d/.test(line), `${name}: pace reads "${line}"`)
      const waste = line.match(/waste (\d+)%/)?.[1]
      if (waste !== undefined) {
        tag('lasts, with waste')
        check(+waste === Math.round(100 - end[1]) && +waste > 0 && +waste <= 100, `${name}: waste ${waste}% for a path ending at ${end[1]}`)
      } else if (line.includes('runs out')) tag('runs out before the reset')
    }

    for (const [which, draw] of [['weekly', () => chartSvg(p, readings, NOW)], ['5-hour', () => five && chartSvg(five, readings, NOW, p)]] as const) {
      let svg
      try { svg = draw() } catch (e) { fail(`the ${which} chart threw ${e}`) }
      if (svg && /NaN|undefined|Infinity/.test(svg)) fail(`the ${which} chart has ${svg.match(/NaN|undefined|Infinity/)![0]} in it`)
    }
  }

  const want = [
    'no five-hour readings', 'five-hour window already reset', 'five-hour limit full', 'five-hour window open',
    'weekly reset past', 'weekly limit full', 'weekly reset before the five-hour one',
    'no recent pace', 'zero average pace', 'burst hands over to the average',
    'lasts, with waste', 'runs out before the reset',
  ]
  const thin = want.filter(t => (hits[t] ?? 0) < MIN_HITS)
  expect(thin.length ? `corners reached under ${MIN_HITS} times: ${thin.map(t => `${t} (${hits[t] ?? 0})`).join(', ')}` : '').toBe('')
})
