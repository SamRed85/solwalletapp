import { correctCounts, picksFromSystem } from './program.js'
import { keptCounts } from '../utils/reduce.js'

// A winning row paid less than this rolls its whole tier into the next event.
export const MIN_ROW_PAYOUT_LAMPORTS = 10_000_000n

// Only the full-time score counts, so a match in extra time or penalties reads FT, like one
// that ended after 90 minutes. Half time uses the status. Added time is shown as 90+'.
// Otherwise the minute.
export function matchClock (game) {
  if (!game) return ''
  if (game.final || ['FT', 'ET', 'BT', 'P', 'AET', 'PEN'].includes(game.status)) return 'FT'
  if (game.status === 'HT') return 'HT'
  if (game.elapsed != null && game.extra > 0) return `${game.elapsed}+'`
  if (game.elapsed != null) return `${game.elapsed}'`
  return game.status || ''
}

export function kickoffStamp (kickoff) {
  const date = new Date(kickoff)
  if (Number.isNaN(date.getTime())) return ''
  const day = date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  return `${day}, ${time}`
}

export function kickoffLabel (kickoff, now = new Date()) {
  const date = new Date(kickoff)
  if (Number.isNaN(date.getTime())) return ''
  const time = date.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
  const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate()
  if (sameDay) return `Today ${time}`
  const day = date.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })
  return `${day} ${time}`
}

const NOT_STARTED = new Set(['', 'NS', 'TBD', 'PST', 'CANC', 'ABD', 'AWD', 'WO'])

// True once any game in the projection has kicked off.
export function projectionStarted (projection) {
  return (projection?.games || []).some(game => game.final || game.elapsed != null || game.homeGoals != null || !NOT_STARTED.has(game.status || ''))
}

// The expected payout is shown from the first kickoff, after the matches finish,
// and until the result signers approve. A match that has not started counts as X.
export function showStandingPayout (projection) {
  return !!projection && projectionStarted(projection)
}

// Standing results are the live 1, X, 2 for each game. A match that has not started is X.
export function standingResults (projection) {
  const games = projection?.games
  if (!games?.length || games.some(game => !game.projected)) return ''
  return games.map(game => game.projected).join('')
}

// The figure is what this coupon would pay if the current scores do not change.
// Each tier pot is split equally across every revealed row in that tier. Until those
// rows are known, the figure is the maximum for this coupon alone.
export function projectCoupon (system, projection, colors = []) {
  if (!projection?.complete || !system?.length || system.some(game => !game)) return null
  if (projection.games.length !== system.length) return null
  const results = projection.games.map(game => game.projected).join('')
  const picks = picksFromSystem(system)
  const counts = colors.length ? keptCounts(picks, colors, results) : correctCounts(picks, results)
  let best = 0
  for (let score = counts.length - 1; score > 0; score--) {
    if (counts[score]) {
      best = score
      break
    }
  }
  const lines = (projection.tiers ?? []).flatMap(tier => {
    const rows = counts[tier.correct] ?? 0
    if (!rows) return []
    const pot = BigInt(tier.potLamports || 0)
    const each = projection.maximum ? pot / BigInt(rows) : BigInt(tier.perWinnerLamports || 0)
    if (each < MIN_ROW_PAYOUT_LAMPORTS) return []
    const total = projection.maximum ? rows : Number(tier.winners || rows)
    return [{ correct: tier.correct, rows, each, total }]
  }).sort((a, b) => b.correct - a.correct)
  const total = lines.reduce((sum, line) => sum + line.each * BigInt(line.rows), 0n)
  return { best, games: system.length, lines, total, maximum: !!projection.maximum }
}

// Every coupon on this event is added into one row count, the same columns a single coupon shows.
export function combinedScore (systems, results, tiers, maximum) {
  if (!results || !systems?.length) return null
  if (systems.some(system => system.length !== results.length || system.some(game => !game))) return null
  const counts = new Array(results.length + 1).fill(0)
  for (const system of systems) {
    correctCounts(picksFromSystem(system), results).forEach((rows, score) => {
      counts[score] += rows
    })
  }
  let best = 0
  for (let score = counts.length - 1; score > 0; score--) {
    if (counts[score]) {
      best = score
      break
    }
  }
  const lines = (tiers ?? []).flatMap(tier => {
    const rows = counts[tier.correct] ?? 0
    if (!rows) return []
    const pot = BigInt(tier.potLamports || 0)
    const each = maximum ? pot / BigInt(rows) : BigInt(tier.perWinnerLamports || 0)
    if (each < MIN_ROW_PAYOUT_LAMPORTS) return []
    return [{ correct: tier.correct, rows, each, total: rows }]
  }).sort((a, b) => b.correct - a.correct)
  return { best, games: results.length, lines, maximum: !!maximum }
}
