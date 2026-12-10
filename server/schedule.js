import { randomUUID } from 'node:crypto'
import { endAfterCrewChange, scaledWallMinutes, wallEndFromEvents } from '../shared/timeline.js'
import { HttpError } from './errors.js'
import { formatTime, labelTime, parseTime } from './time.js'

export function baseMinutesFor(db, stop, knownDuration) {
  if (stop.base_minutes != null && stop.base_minutes > 0) return stop.base_minutes
  if (typeof knownDuration === 'function') return knownDuration(db, stop)
  const span = stop.window_end - stop.window_start
  return span > 0 ? span : 120
}

export function starterSeats(seats) {
  return (seats || []).filter((seat) => seat.join_at == null)
}

export function crewEvents(seats, startMinute) {
  const events = []
  for (const seat of seats || []) {
    if (seat.join_at != null && seat.join_at > startMinute) events.push({ at: seat.join_at, delta: 1 })
    if (seat.release_at != null && seat.release_at > startMinute) events.push({ at: seat.release_at, delta: -1 })
  }
  return events
}

export function writeStopCrew(db, stopId, seats) {
  db.prepare('DELETE FROM crew WHERE stop_id = ?').run(stopId)
  seats.forEach((seat, index) => {
    db.prepare(
      'INSERT INTO crew (id, stop_id, operator_id, machine_id, sort_order, join_at, release_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    ).run(
      randomUUID(),
      stopId,
      seat.operatorId,
      seat.machineId || null,
      index + 1,
      seat.joinAt ?? null,
      seat.releaseAt ?? null,
    )
  })
}

export function movesFor(db, dayId, workflow) {
  return db.prepare(
    'SELECT * FROM crew_moves WHERE day_id = ? AND workflow = ? ORDER BY at_minute, id',
  ).all(dayId, workflow)
}

export function publicMoves(db, day, publicStop) {
  if (!day) return []
  const rows = db.prepare(`SELECT crew_moves.*, operators.label AS operator_label
    FROM crew_moves
    JOIN operators ON operators.id = crew_moves.operator_id
    WHERE crew_moves.day_id = ?
    ORDER BY crew_moves.at_minute, crew_moves.id`).all(day.id)
  return rows.map((row) => {
    const fromStop = db.prepare('SELECT * FROM stops WHERE id = ?').get(row.from_stop_id)
    const toStop = db.prepare('SELECT * FROM stops WHERE id = ?').get(row.to_stop_id)
    return {
      id: row.id,
      workflow: row.workflow,
      operatorId: row.operator_id,
      operatorLabel: row.operator_label,
      fromStopId: row.from_stop_id,
      toStopId: row.to_stop_id,
      fromSiteName: fromStop ? publicStop(db, fromStop).siteName : '',
      toSiteName: toStop ? publicStop(db, toStop).siteName : '',
      at: formatTime(row.at_minute),
      atLabel: labelTime(row.at_minute),
      atMinute: row.at_minute,
    }
  })
}

export function operatorBusyUntil(db, dayId, workflow, operatorId, { beforeSort = null, ignoreStopId = null, stopsFor, presence } = {}) {
  let free = null
  for (const stop of stopsFor(db, dayId, workflow)) {
    if (ignoreStopId && stop.id === ignoreStopId) continue
    if (beforeSort != null && stop.sort_order >= beforeSort) continue
    const span = presence(db, stop, operatorId)
    if (!span) continue
    free = free == null ? span.end : Math.max(free, span.end)
  }
  return free
}

export function machineBusyUntil(db, dayId, workflow, machineId, { beforeSort = null, ignoreStopId = null, stopsFor, presence } = {}) {
  if (!machineId) return null
  let free = null
  for (const stop of stopsFor(db, dayId, workflow)) {
    if (ignoreStopId && stop.id === ignoreStopId) continue
    if (beforeSort != null && stop.sort_order >= beforeSort) continue
    const seats = db.prepare('SELECT operator_id, machine_id FROM crew WHERE stop_id = ?').all(stop.id)
    for (const seat of seats) {
      if (seat.machine_id !== machineId) continue
      const span = presence(db, stop, seat.operator_id)
      if (!span || span.machineId !== machineId) continue
      free = free == null ? span.end : Math.max(free, span.end)
    }
  }
  return free
}

export function placeStopWindow(db, stop, {
  planStart,
  stopsFor,
  presence,
  stepDuration,
  handoffMinute,
}) {
  if (stop.started_at) return stop
  const seats = db.prepare('SELECT * FROM crew WHERE stop_id = ? ORDER BY sort_order').all(stop.id)
  const starters = starterSeats(seats)
  const starterIds = starters.map((seat) => seat.operator_id)
  let start
  if (stop.fixed_start != null) {
    start = stop.fixed_start
  } else {
    start = planStart
    if (start == null) start = stop.window_start
    for (const operatorId of starterIds) {
      const busy = operatorBusyUntil(db, stop.day_id, stop.workflow, operatorId, {
        beforeSort: stop.sort_order,
        ignoreStopId: stop.id,
        stopsFor,
        presence,
      })
      if (busy != null) start = Math.max(start, busy)
    }
    for (const seat of starters) {
      const busy = machineBusyUntil(db, stop.day_id, stop.workflow, seat.machine_id, {
        beforeSort: stop.sort_order,
        ignoreStopId: stop.id,
        stopsFor,
        presence,
      })
      if (busy != null) start = Math.max(start, busy)
    }
  }
  const base = stop.base_minutes != null && stop.base_minutes > 0
    ? stop.base_minutes
    : stepDuration(db, stop)
  const initial = Math.max(1, starterIds.length || seats.length || 1)
  const end = wallEndFromEvents(base, start, initial, crewEvents(seats, start))
  const releaseOffset = stop.release_at == null ? null : stop.release_at - stop.window_start
  let release = releaseOffset == null ? null : start + releaseOffset
  // Leave-at earlier than the new end stays; Leave-at past the new end pulls up to the end (never drop it).
  if (release != null && release <= start) release = null
  else if (release != null && release > end) release = end
  db.prepare('UPDATE stops SET window_start = ?, window_end = ?, release_at = ?, base_minutes = ? WHERE id = ?')
    .run(start, end, release, base, stop.id)
  return db.prepare('SELECT * FROM stops WHERE id = ?').get(stop.id)
}

export function retimeByCrew(db, dayId, workflow, {
  readPlanStart,
  stopsFor,
  presence,
  stepDuration,
  handoffMinute,
  fallbackStart,
}) {
  const planStart = readPlanStart(db, dayId, workflow)
  if (planStart == null) return
  const stops = stopsFor(db, dayId, workflow).slice().sort((a, b) => a.sort_order - b.sort_order || a.window_start - b.window_start)
  for (const stop of stops) {
    if (stop.started_at) continue
    placeStopWindow(db, stop, {
      planStart: planStart ?? fallbackStart,
      stopsFor,
      presence,
      stepDuration,
      handoffMinute,
    })
  }
}

export function recalcStopAfterCrewChange(db, stopId, changeAt, {
  stepDuration,
}) {
  const stop = db.prepare('SELECT * FROM stops WHERE id = ?').get(stopId)
  if (!stop || stop.started_at) return stop
  const seats = db.prepare('SELECT * FROM crew WHERE stop_id = ? ORDER BY sort_order').all(stop.id)
  const base = stop.base_minutes != null && stop.base_minutes > 0 ? stop.base_minutes : stepDuration(db, stop)
  const start = stop.window_start
  const before = seats.filter((seat) => {
    const joined = seat.join_at == null || seat.join_at <= changeAt
    const left = seat.release_at != null && seat.release_at <= changeAt
    return joined && !left
  }).length
  // Count after applying events at changeAt: leavers at changeAt are gone; joiners at changeAt are in.
  const after = seats.filter((seat) => {
    const joined = seat.join_at == null || seat.join_at <= changeAt
    const left = seat.release_at != null && seat.release_at < changeAt
    const leavesNow = seat.release_at === changeAt
    const joinsNow = seat.join_at === changeAt
    if (leavesNow && !joinsNow) return false
    return (joined || joinsNow) && !left
  }).length
  const end = changeAt > start
    ? endAfterCrewChange(base, start, changeAt, Math.max(1, before), after)
    : after <= 0
      ? start
      : start + scaledWallMinutes(base, Math.max(1, after || before || 1))
  const finalEnd = wallEndFromEvents(base, start, Math.max(1, starterSeats(seats).length || 1), crewEvents(seats, start))
  const chosen = after <= 0 ? Math.min(end, finalEnd) : Math.max(end, finalEnd)
  db.prepare('UPDATE stops SET window_end = ?, base_minutes = ? WHERE id = ?').run(chosen, base, stop.id)
  return db.prepare('SELECT * FROM stops WHERE id = ?').get(stop.id)
}

export function inheritOperatorIds(db, dayId, workflow, explicitIds, {
  stopsFor,
  crewFor,
  teamCrewRows = null,
  team = 1,
} = {}) {
  const unique = [...new Set(explicitIds || [])]
  if (unique.length) return unique
  if (typeof teamCrewRows === 'function') {
    const teamRows = teamCrewRows(db, dayId, workflow, team)
    if (teamRows.length) return teamRows.map((row) => row.operator_id)
  }
  const previous = stopsFor(db, dayId, workflow)
    .filter((stop) => (stop.team_no || 1) === team)
    .slice()
    .sort((a, b) => b.sort_order - a.sort_order)[0]
  if (!previous) return []
  return crewFor(db, previous.id)
    .filter((seat) => seat.join_at == null && seat.release_at == null)
    .map((seat) => seat.operator_id)
}

export function parseMoveTime(value) {
  const when = parseTime(value)
  if (when == null) throw new HttpError(400, 'Enter the leave time.')
  return when
}
