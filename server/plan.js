import { randomUUID } from 'node:crypto'
import webpush from 'web-push'
import { scaledWallMinutes, wallEndFromEvents } from '../shared/timeline.js'
import { HttpError } from './errors.js'
import { hashPassword } from './passwords.js'
import {
  crewEvents,
  inheritOperatorIds,
  movesFor,
  operatorBusyUntil,
  parseMoveTime,
  publicMoves,
  recalcStopAfterCrewChange,
  retimeByCrew,
  starterSeats,
  writeStopCrew,
} from './schedule.js'
import { addDays, edmontonStamp, formatTime, hoursBetween, labelClock, labelTime, nowIso, parseTime, shiftMinute, shiftOrigin, zonedDate, zonedMinutes } from './time.js'
import { formatMeasure, fromDisplay, SAND_STEPS_YARDS, toDisplay, unitLabel, unitsOf } from './units.js'
import { workflowById, workflows } from './workflows.js'

const TAG = { pushing: 'push_tag', sanding: 'sand_tag', hauling: 'haul_tag' }
const MACHINE_TYPE = { pushing: 'loader', sanding: 'sander', hauling: 'haul_truck' }

export function getSettings(db) {
  const rows = db.prepare('SELECT `key`, `value` FROM settings').all()
  const raw = Object.fromEntries(rows.map((row) => [row.key, row.value]))
  const units = raw.units === 'metric' ? 'metric' : 'imperial'
  return {
    units,
    machineAssignment: raw.machine_assignment === '1',
    snowUnit: unitLabel('snow', units),
    vapidPublic: raw.vapid_public || '',
    jobEdgeNotify: raw.job_edge_notify === 'notify' ? 'notify' : 'silent',
  }
}

export function shiftOf(value) {
  return value === 'night' ? 'night' : 'morning'
}

function findDay(db, date, shift) {
  return db.prepare('SELECT * FROM days WHERE work_date = ? AND shift = ?').get(date, shiftOf(shift))
}

function putSetting(db, key, value) {
  db.prepare('INSERT INTO settings (`key`, `value`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `value` = ?').run(key, value, value)
}

export function saveSettings(db, patch) {
  const current = db.prepare('SELECT `key`, `value` FROM settings').all()
  const raw = Object.fromEntries(current.map((row) => [row.key, row.value]))
  const units = patch.units === 'metric' || patch.units === 'imperial' ? patch.units : raw.units
  if (patch.units) db.prepare('UPDATE settings SET `value` = ? WHERE `key` = ?').run(units, 'units')
  if (patch.machineAssignment != null) {
    db.prepare('UPDATE settings SET `value` = ? WHERE `key` = ?').run(patch.machineAssignment ? '1' : '0', 'machine_assignment')
  }
  if (patch.jobEdgeNotify === 'notify' || patch.jobEdgeNotify === 'silent') putSetting(db, 'job_edge_notify', patch.jobEdgeNotify)
  return getSettings(db)
}

export function listWorkflows() {
  return workflows
}

export function getPlan(db, date, shift = 'morning') {
  shift = shiftOf(shift)
  const day = findDay(db, date, shift)
  const settings = getSettings(db)
  const previous = db.prepare('SELECT work_date FROM days WHERE shift = ? AND work_date < ? ORDER BY work_date DESC LIMIT 1').get(shift, date)
  return {
    date,
    shift,
    day: day ? publicDay(db, day, settings) : null,
    stops: day ? stopsFor(db, day.id).map((stop) => publicStop(db, stop, settings)) : [],
    moves: day ? publicMoves(db, day, publicStop) : [],
    starts: planStarts(db, day),
    teamCrew: publicTeamCrew(db, day),
    teams: {
      pushing: teamNumbers(db, day?.id, 'pushing'),
      sanding: teamNumbers(db, day?.id, 'sanding'),
      hauling: teamNumbers(db, day?.id, 'hauling'),
    },
    copyDates: {
      pushing: recentSourceDates(db, date, shift, 'pushing'),
      sanding: recentSourceDates(db, date, shift, 'sanding'),
      hauling: recentSourceDates(db, date, shift, 'hauling'),
    },
    workflows,
    settings: publicSettings(settings),
    hasPrevious: Boolean(previous),
    sandSteps: SAND_STEPS_YARDS.map((yards) => ({
      yards,
      label: formatMeasure('sand', yards, settings.units),
    })),
  }
}

function recentSourceDates(db, date, shift, workflow) {
  return db.prepare(`SELECT days.work_date AS work_date
    FROM days
    JOIN stops ON stops.day_id = days.id
    WHERE days.shift = ? AND stops.workflow = ? AND days.work_date < ?
    GROUP BY days.work_date
    ORDER BY days.work_date DESC
    LIMIT 5`).all(shift, workflow, date).map((row) => row.work_date)
}

function publicSettings(settings) {
  return {
    units: settings.units,
    machineAssignment: settings.machineAssignment,
    snowUnit: settings.snowUnit,
    vapidPublic: settings.vapidPublic,
    jobEdgeNotify: settings.jobEdgeNotify,
  }
}

function publicDay(db, day, settings) {
  return {
    id: day.id,
    date: day.work_date,
    weatherNote: day.weather_note || '',
    weatherTemp: day.weather_temp == null ? null : Number(day.weather_temp),
    snow: day.snow_inches == null ? null : formatMeasure('snow', day.snow_inches, settings.units),
    triggerAt: day.trigger_at,
    triggerResult: day.trigger_result,
    stoppedAt: day.stopped_at || '',
    stoppedLabel: labelClock(day.stopped_at),
  }
}

function weatherLabel(day) {
  if (!day) return ''
  const note = day.weather_note || ''
  if (day.weather_temp == null || day.weather_temp === '') return note
  const temp = Number(day.weather_temp)
  if (!Number.isFinite(temp)) return note
  return note ? `${temp}° · ${note}` : `${temp}°`
}

function readWeather(input = {}) {
  const rawTemp = input.temperature ?? input.temp ?? input.weatherTemp
  const note = String(input.note ?? input.conditions ?? input.weatherNote ?? '').trim().slice(0, 280)
  if (rawTemp === undefined || rawTemp === null || rawTemp === '') {
    throw new HttpError(400, 'Enter the temperature.')
  }
  const temperature = Number(rawTemp)
  if (!Number.isFinite(temperature)) throw new HttpError(400, 'Enter the temperature.')
  if (!note) throw new HttpError(400, 'Enter the weather conditions.')
  return { temperature, note }
}

function saveWeather(db, dayId, weather) {
  db.prepare('UPDATE days SET weather_temp = ?, weather_note = ? WHERE id = ?').run(
    weather.temperature, weather.note, dayId,
  )
}

export function stopsFor(db, dayId, workflow) {
  const rows = workflow
    ? db.prepare('SELECT * FROM stops WHERE day_id = ? AND workflow = ? ORDER BY team_no, sort_order, window_start').all(dayId, workflow)
    : db.prepare('SELECT * FROM stops WHERE day_id = ? ORDER BY workflow, team_no, sort_order, window_start').all(dayId)
  return rows
}

function teamOf(value) {
  const number = Number(value || 1)
  if (!Number.isInteger(number) || number < 1 || number > 8) throw new HttpError(400, 'Pick a team.')
  return number
}

function teamNumbers(db, dayId, workflow) {
  if (!dayId) return [1]
  const stored = db.prepare('SELECT team_no FROM plan_teams WHERE day_id = ? AND workflow = ?').all(dayId, workflow).map((row) => row.team_no)
  const used = stopsFor(db, dayId, workflow).map((stop) => stop.team_no || 1)
  return [...new Set([1, ...stored, ...used])].sort((a, b) => a - b)
}

function ensureTeam(db, dayId, workflow, team) {
  db.prepare('INSERT IGNORE INTO plan_teams (day_id, workflow, team_no) VALUES (?, ?, ?)').run(dayId, workflow, team)
}

function stopsOnTeam(db, dayId, workflow, team) {
  return stopsFor(db, dayId, workflow).filter((stop) => (stop.team_no || 1) === team)
}

function teamCrewRows(db, dayId, workflow, team) {
  return db.prepare('SELECT * FROM team_crew WHERE day_id = ? AND workflow = ? AND team_no = ? ORDER BY sort_order').all(dayId, workflow, team)
}

function switchesFor(db, dayId, workflow) {
  return db.prepare('SELECT * FROM crew_switches WHERE day_id = ? AND workflow = ? ORDER BY at_minute').all(dayId, workflow)
}

function assertStartingCrewFree(db, dayId, workflow, team, operatorIds) {
  const rows = db.prepare(`SELECT team_crew.operator_id, team_crew.team_no, operators.label AS operator_label
    FROM team_crew JOIN operators ON operators.id = team_crew.operator_id
    WHERE team_crew.day_id = ? AND team_crew.workflow = ? AND team_crew.team_no <> ?`).all(dayId, workflow, team)
  for (const operatorId of operatorIds) {
    const hit = rows.find((row) => row.operator_id === operatorId)
    if (hit) throw new HttpError(400, `${hit.operator_label} already starts on Team ${hit.team_no}. Switch Job moves them to another team.`)
  }
}

function writeTeamCrew(db, dayId, workflow, team, seats) {
  db.prepare('DELETE FROM team_crew WHERE day_id = ? AND workflow = ? AND team_no = ?').run(dayId, workflow, team)
  seats.forEach((seat, index) => {
    db.prepare('INSERT INTO team_crew (id, day_id, workflow, team_no, operator_id, machine_id, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
      randomUUID(), dayId, workflow, team, seat.operatorId, seat.machineId || null, index + 1,
    )
  })
}

function rememberTeamCrew(db, dayId, workflow) {
  for (const team of teamNumbers(db, dayId, workflow)) {
    if (teamCrewRows(db, dayId, workflow, team).length) continue
    const first = stopsOnTeam(db, dayId, workflow, team)[0]
    if (!first) continue
    const seats = crewFor(db, first.id).map((seat) => ({ operatorId: seat.operator_id, machineId: seat.machine_id }))
    if (seats.length) writeTeamCrew(db, dayId, workflow, team, seats)
  }
}

function workBegun(stop) {
  return Boolean(stop?.started_at)
}

function applyTeamCrew(db, dayId, workflow) {
  const switches = switchesFor(db, dayId, workflow)
  const siteMoves = movesFor(db, dayId, workflow)
  for (const stop of stopsFor(db, dayId, workflow)) {
    if (workBegun(stop)) continue
    const team = stop.team_no || 1
    const previous = crewFor(db, stop.id)
    const members = new Map()
    const baseSeats = previous.filter((seat) => seat.join_at == null)
    if (baseSeats.length) {
      for (const row of baseSeats) {
        members.set(row.operator_id, {
          operatorId: row.operator_id,
          machineId: row.machine_id,
          releaseAt: null,
          joinAt: null,
        })
      }
    } else {
      for (const row of teamCrewRows(db, dayId, workflow, team)) {
        members.set(row.operator_id, {
          operatorId: row.operator_id,
          machineId: row.machine_id,
          releaseAt: null,
          joinAt: null,
        })
      }
    }
    for (const change of switches) {
      const startedBefore = stop.window_start < change.at_minute
      const coversSwitch = startedBefore && change.at_minute <= stop.window_end
      const joinsMidway = startedBefore && change.at_minute < stop.window_end
      if (change.from_team === team && coversSwitch) {
        const member = members.get(change.operator_id)
        if (member && (member.releaseAt == null || change.at_minute < member.releaseAt)) member.releaseAt = change.at_minute
      }
      if (change.from_team === team && !startedBefore) members.delete(change.operator_id)
      if (change.to_team === team && (!startedBefore || joinsMidway)) {
        const joinAt = joinsMidway && change.at_minute > stop.window_start ? change.at_minute : null
        members.set(change.operator_id, {
          operatorId: change.operator_id,
          machineId: change.machine_id,
          releaseAt: null,
          joinAt,
        })
      }
    }
    for (const move of siteMoves) {
      if (move.from_stop_id === stop.id) {
        const member = members.get(move.operator_id)
        if (member && (member.releaseAt == null || move.at_minute < member.releaseAt)) {
          member.releaseAt = move.at_minute
        }
      }
      if (move.to_stop_id === stop.id) {
        const kept = previous.find((seat) => seat.operator_id === move.operator_id)
        members.set(move.operator_id, {
          operatorId: move.operator_id,
          machineId: move.machine_id || kept?.machine_id || null,
          releaseAt: null,
          joinAt: move.at_minute > stop.window_start ? move.at_minute : null,
        })
      }
    }
    writeStopCrew(db, stop.id, [...members.values()])
  }
}

function copyCrewState(db, sourceDayId, destDayId, workflow) {
  for (const change of switchesFor(db, sourceDayId, workflow)) {
    db.prepare(`INSERT INTO crew_switches (id, day_id, workflow, operator_id, from_team, to_team, at_minute, machine_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
      randomUUID(), destDayId, workflow, change.operator_id, change.from_team, change.to_team, change.at_minute, change.machine_id,
    )
  }
  const rows = db.prepare('SELECT * FROM team_crew WHERE day_id = ? AND workflow = ? ORDER BY sort_order').all(sourceDayId, workflow)
  if (rows.length) {
    for (const row of rows) {
      db.prepare('INSERT INTO team_crew (id, day_id, workflow, team_no, operator_id, machine_id, sort_order) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
        randomUUID(), destDayId, workflow, row.team_no, row.operator_id, row.machine_id, row.sort_order,
      )
    }
  } else rememberTeamCrew(db, destDayId, workflow)
  applyTeamCrew(db, destDayId, workflow)
}

function publicTeamCrew(db, day) {
  const crew = { pushing: {}, sanding: {}, hauling: {} }
  if (!day) return crew
  const rows = db.prepare(`SELECT team_crew.*, operators.label AS operator_label
    FROM team_crew JOIN operators ON operators.id = team_crew.operator_id
    WHERE team_crew.day_id = ? ORDER BY team_crew.sort_order`).all(day.id)
  for (const row of rows) {
    if (!crew[row.workflow]) continue
    const key = String(row.team_no)
    crew[row.workflow][key] = crew[row.workflow][key] || []
    crew[row.workflow][key].push({
      operatorId: row.operator_id,
      operatorLabel: row.operator_label,
      machineId: row.machine_id || '',
    })
  }
  return crew
}

function readPlanStart(db, dayId, workflow) {
  const row = db.prepare('SELECT start_minute FROM plan_starts WHERE day_id = ? AND workflow = ?').get(dayId, workflow)
  return row ? row.start_minute : null
}

function writePlanStart(db, dayId, workflow, start) {
  db.prepare(`INSERT INTO plan_starts (day_id, workflow, start_minute) VALUES (?, ?, ?)
    ON DUPLICATE KEY UPDATE start_minute = ?`).run(dayId, workflow, start, start)
}

function ensurePlanStart(db, dayId, workflow) {
  const stored = readPlanStart(db, dayId, workflow)
  if (stored != null) return stored
  const first = stopsFor(db, dayId, workflow)[0]
  if (!first) return null
  writePlanStart(db, dayId, workflow, first.window_start)
  return first.window_start
}

function planStarts(db, day) {
  const starts = { pushing: '', sanding: '', hauling: '' }
  if (!day) return starts
  for (const workflow of Object.keys(starts)) {
    const stored = readPlanStart(db, day.id, workflow)
    const minute = stored != null ? stored : stopsFor(db, day.id, workflow)[0]?.window_start
    starts[workflow] = minute == null ? '' : formatTime(minute)
  }
  return starts
}

const DEFAULT_STEP_MINUTES = 120
const FALLBACK_START_MINUTE = 5 * 60

const DURATION_COLUMN = { pushing: 'push_minutes', sanding: 'sand_minutes', hauling: 'haul_minutes' }

function siteDuration(site) {
  if (!site || site.window_start == null || site.window_end == null || site.window_end <= site.window_start) return null
  return site.window_end - site.window_start
}

function workflowMinutes(site, workflow) {
  const value = Number(site?.[DURATION_COLUMN[workflow]])
  if (!Number.isFinite(value) || value <= 0) return null
  return value
}

function knownDuration(workflow, site, buffers = {}) {
  const minutes = workflowMinutes(site, workflow)
  if (minutes) return minutes
  if (workflow === 'hauling') {
    const total = (Number(buffers.load) || 0) + (Number(buffers.travel) || 0) + (Number(buffers.unload) || 0)
    if (total > 0) return total
  }
  return siteDuration(site) ?? DEFAULT_STEP_MINUTES
}

function handoffMinute(stop) {
  if (stop.release_at != null) return stop.release_at
  return stop.window_end
}

function stepDuration(db, stop) {
  if (stop.base_minutes != null && stop.base_minutes > 0) return stop.base_minutes
  if (stop.return_of) {
    const span = stop.window_end - stop.window_start
    if (span > 0) return span
  }
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(stop.site_id)
  return knownDuration(stop.workflow, site, {
    load: stop.load_minutes,
    travel: stop.travel_minutes,
    unload: stop.unload_minutes,
  })
}

function timeStillLeft(stop) {
  const full = stop.window_end - stop.window_start
  if (stop.release_at != null && stop.window_start < stop.release_at && stop.release_at < stop.window_end) {
    return stop.window_end - stop.release_at
  }
  return full
}

function retimeFrom(db, dayId, workflow, fromSort, cursor, team = 1) {
  for (const stop of stopsOnTeam(db, dayId, workflow, team)) {
    if (stop.sort_order < fromSort) continue
    if (workBegun(stop)) {
      cursor = handoffMinute(stop)
      continue
    }
    const seats = crewFor(db, stop.id)
    const starters = seats.filter((seat) => seat.join_at == null)
    const count = Math.max(1, starters.length || seats.length || 1)
    const duration = scaledWallMinutes(stepDuration(db, stop), count)
    const releaseOffset = stop.release_at == null ? null : stop.release_at - stop.window_start
    const end = cursor + duration
    const release = releaseOffset == null ? null : cursor + releaseOffset
    db.prepare('UPDATE stops SET window_start = ?, window_end = ?, release_at = ?, base_minutes = ? WHERE id = ?')
      .run(cursor, end, release, stepDuration(db, stop), stop.id)
    cursor = release != null ? release : end
  }
}

function retimeWorkflow(db, dayId, workflow) {
  const start = readPlanStart(db, dayId, workflow)
  if (start == null) return
  applyTeamCrew(db, dayId, workflow)
  retimeByCrew(db, dayId, workflow, {
    readPlanStart,
    stopsFor,
    presence,
    stepDuration,
    handoffMinute,
    fallbackStart: FALLBACK_START_MINUTE,
  })
}

function tryBumpStopTo(db, dayId, workflow, stopId, newStart) {
  const stop = mustStop(db, stopId)
  if (stop.started_at || !(stop.window_start > newStart)) return false
  const duration = stop.window_end - stop.window_start
  if (!(duration > 0)) return false
  const releaseOffset = stop.release_at == null ? null : stop.release_at - stop.window_start
  const snap = {
    start: stop.window_start,
    end: stop.window_end,
    release: stop.release_at,
    fixed: stop.fixed_start,
  }
  const newEnd = newStart + duration
  let newRelease = releaseOffset == null ? null : newStart + releaseOffset
  if (newRelease != null && newRelease <= newStart) newRelease = null
  else if (newRelease != null && newRelease > newEnd) newRelease = newEnd
  db.prepare('UPDATE stops SET window_start = ?, window_end = ?, release_at = ?, fixed_start = NULL WHERE id = ?')
    .run(newStart, newEnd, newRelease, stop.id)
  const blocked = operatorConflictsForStop(db, stop.id).length
    || conflictMessage(db, dayId, workflow)
    || machineConflictMessage(db, dayId)
  if (blocked) {
    db.prepare('UPDATE stops SET window_start = ?, window_end = ?, release_at = ?, fixed_start = ? WHERE id = ?')
      .run(snap.start, snap.end, snap.release, snap.fixed, stop.id)
    return false
  }
  return true
}

/** After a stop shortens, pull following stacked sites up only when that creates no conflicts. */
function fillGapsAfterShorten(db, dayId, workflow, shortenedId, previousEnd) {
  const shortened = db.prepare('SELECT * FROM stops WHERE id = ?').get(shortenedId)
  if (!shortened || previousEnd == null) return
  if (!(shortened.window_end < previousEnd)) return
  const followers = stopsFor(db, dayId, workflow).filter((stop) => {
    if (stop.id === shortenedId || stop.started_at) return false
    return stop.window_start >= shortened.window_end && stop.window_start <= previousEnd
  })
  followers.sort((a, b) => a.window_start - b.window_start || a.sort_order - b.sort_order)
  for (const stop of followers) {
    tryBumpStopTo(db, dayId, workflow, stop.id, shortened.window_end)
  }
}

function priorStopHoldingOperator(db, dayId, workflow, operatorId, dest, untilMinute) {
  let best = null
  for (const stop of stopsFor(db, dayId, workflow)) {
    if (stop.id === dest.id) continue
    const span = presence(db, stop, operatorId)
    if (!span) continue
    if (span.end <= untilMinute) continue
    if (stop.sort_order >= dest.sort_order && stop.window_start >= dest.window_start) continue
    if (!best || span.end > presence(db, best, operatorId)?.end) best = stop
  }
  return best
}

function ensureMoveWhenFinished(db, dayId, workflow, fromStop, toStop, operatorId, atMinute) {
  if (!(fromStop.window_start < atMinute && atMinute <= fromStop.window_end)) return false
  const seat = crewFor(db, fromStop.id).find((row) => row.operator_id === operatorId)
  if (!seat) return false
  db.prepare('DELETE FROM crew_moves WHERE day_id = ? AND workflow = ? AND operator_id = ? AND from_stop_id = ?').run(
    dayId, workflow, operatorId, fromStop.id,
  )
  db.prepare(`INSERT INTO crew_moves (id, day_id, workflow, operator_id, from_stop_id, to_stop_id, at_minute, machine_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    randomUUID(), dayId, workflow, operatorId, fromStop.id, toStop.id, atMinute, seat.machine_id,
  )
  return true
}

/**
 * Work-done wall end for a stop. Leave events after the work would finish are ignored so a
 * planned Leave-at cannot keep the calculated end stuck once crew shortens the site.
 */
function naturalEndAfterShorten(db, stop, previousEnd = null) {
  const seats = crewFor(db, stop.id)
  const starters = starterSeats(seats)
  const base = stop.base_minutes != null && stop.base_minutes > 0
    ? stop.base_minutes
    : stepDuration(db, stop)
  const start = stop.window_start
  const events = crewEvents(seats, start)
  // First pass: end with all events (mid-slice completion ignores trailing leaves).
  const withLeaves = wallEndFromEvents(base, start, Math.max(1, starters.length || 1), events)
  // Also drop leaves at/after previousEnd or after the work-done end so pull-up can run.
  const cutoff = previousEnd == null ? withLeaves : Math.min(previousEnd, withLeaves)
  const trimmed = events.filter((event) => !(event.delta < 0 && event.at >= cutoff))
  return wallEndFromEvents(base, start, Math.max(1, starters.length || 1), trimmed)
}

/**
 * When crew changes shorten a stop:
 * 1) Pull Leave-at / planned leave+join up to the new end when they sat at/after the old end (or past the new end).
 * 2) Pull destination start up to that leave when conflict-free for the early arriver.
 * 3) Other destination crew still busy on a prior site get move-when-finished at that prior end.
 * 4) Early Leave-at still before the new end is left alone.
 */
function afterStopShortened(db, dayId, workflow, shortenedId, previousEnd) {
  const shortened = db.prepare('SELECT * FROM stops WHERE id = ?').get(shortenedId)
  if (!shortened || previousEnd == null) return
  const naturalEnd = naturalEndAfterShorten(db, shortened, previousEnd)
  if (!(naturalEnd < previousEnd)) {
    if (shortened.window_end < previousEnd) fillGapsAfterShorten(db, dayId, workflow, shortenedId, previousEnd)
    return
  }
  const newEnd = naturalEnd

  if (shortened.release_at != null && shortened.release_at > newEnd) {
    db.prepare('UPDATE stops SET release_at = ? WHERE id = ?').run(newEnd, shortened.id)
  }

  const destIds = new Set()
  for (const move of movesFor(db, dayId, workflow)) {
    if (move.from_stop_id !== shortenedId) continue
    // Early leave still before the new work-done end stays; leave at/after old end or past new end pulls up.
    const stayEarly = move.at_minute < previousEnd && move.at_minute <= newEnd
    if (!stayEarly || move.at_minute > newEnd) {
      if (move.at_minute !== newEnd) {
        db.prepare('UPDATE crew_moves SET at_minute = ? WHERE id = ?').run(newEnd, move.id)
      }
      if (move.to_stop_id) destIds.add(move.to_stop_id)
    } else if (move.to_stop_id && move.at_minute === newEnd) {
      // Leave lands exactly on the new end (e.g. mid-site move that shortened the stop).
      destIds.add(move.to_stop_id)
    }
  }

  applyTeamCrew(db, dayId, workflow)
  retimeWorkflow(db, dayId, workflow)

  const leaveAt = db.prepare('SELECT window_end FROM stops WHERE id = ?').get(shortenedId)?.window_end ?? newEnd

  for (const destId of destIds) {
    pullDestinationForEarlyArrival(db, dayId, workflow, shortenedId, destId, leaveAt)
  }

  fillGapsAfterShorten(db, dayId, workflow, shortenedId, previousEnd)
}

function pullDestinationForEarlyArrival(db, dayId, workflow, fromStopId, destId, leaveAt) {
  const dest = db.prepare('SELECT * FROM stops WHERE id = ?').get(destId)
  if (!dest || dest.started_at) return
  if (!(dest.window_start > leaveAt)) return

  const snap = {
    start: dest.window_start,
    end: dest.window_end,
    release: dest.release_at,
    fixed: dest.fixed_start,
  }
  const addedMoves = []

  for (const seat of crewFor(db, dest.id)) {
    if (seat.join_at != null) continue
    const inbound = movesFor(db, dayId, workflow).find(
      (move) => move.to_stop_id === destId && move.operator_id === seat.operator_id,
    )
    if (inbound && inbound.from_stop_id === fromStopId) continue

    const busy = operatorBusyUntil(db, dayId, workflow, seat.operator_id, {
      beforeSort: dest.sort_order,
      ignoreStopId: dest.id,
      stopsFor,
      presence,
    })
    if (busy == null || busy <= leaveAt) continue

    const prior = priorStopHoldingOperator(db, dayId, workflow, seat.operator_id, dest, leaveAt)
      || stopsFor(db, dayId, workflow).find((stop) => {
        if (stop.id === dest.id) return false
        const span = presence(db, stop, seat.operator_id)
        return span && span.end === busy
      })
    if (!prior) continue
    const freeAt = handoffMinute(prior)
    if (freeAt <= leaveAt) continue
    if (ensureMoveWhenFinished(db, dayId, workflow, prior, dest, seat.operator_id, freeAt)) {
      addedMoves.push({ operatorId: seat.operator_id, fromStopId: prior.id })
    }
  }

  applyTeamCrew(db, dayId, workflow)
  db.prepare('UPDATE stops SET window_start = ?, fixed_start = ? WHERE id = ?').run(leaveAt, leaveAt, dest.id)
  retimeWorkflow(db, dayId, workflow)

  const blocked = operatorConflictsForStop(db, dest.id).length
    || conflictMessage(db, dayId, workflow)
    || machineConflictMessage(db, dayId)
  if (!blocked) return

  for (const item of addedMoves) {
    db.prepare('DELETE FROM crew_moves WHERE day_id = ? AND workflow = ? AND operator_id = ? AND from_stop_id = ? AND to_stop_id = ?').run(
      dayId, workflow, item.operatorId, item.fromStopId, dest.id,
    )
  }
  db.prepare('UPDATE stops SET window_start = ?, window_end = ?, release_at = ?, fixed_start = ? WHERE id = ?')
    .run(snap.start, snap.end, snap.release, snap.fixed, dest.id)
  applyTeamCrew(db, dayId, workflow)
  retimeWorkflow(db, dayId, workflow)
}

function crewFor(db, stopId) {
  return db.prepare(`SELECT crew.*, operators.label AS operator_label, operators.experience, operators.notify_job_edges,
      machines.code AS machine_code, machines.type AS machine_type
    FROM crew
    JOIN operators ON operators.id = crew.operator_id
    LEFT JOIN machines ON machines.id = crew.machine_id
    WHERE crew.stop_id = ?
    ORDER BY crew.sort_order`).all(stopId)
}

export function publicStop(db, stop, settings = getSettings(db)) {
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(stop.site_id)
  const from = stop.from_site_id ? db.prepare('SELECT * FROM sites WHERE id = ?').get(stop.from_site_id) : null
  const client = clientFor(db, site)
  return {
    id: stop.id,
    workflow: stop.workflow,
    siteId: site.id,
    siteName: site.name,
    address: site.address,
    clientName: client?.name || '',
    billing: client?.billing || '',
    team: stop.team_no || 1,
    windowStart: formatTime(stop.window_start),
    windowEnd: formatTime(stop.window_end),
    windowLabel: `${labelTime(stop.window_start)}–${labelTime(stop.window_end)}`,
    windowStartMinute: stop.window_start,
    windowEndMinute: stop.window_end,
    baseMinutes: stop.base_minutes != null && stop.base_minutes > 0
      ? stop.base_minutes
      : (knownDuration(stop.workflow, site, {
        load: stop.load_minutes,
        travel: stop.travel_minutes,
        unload: stop.unload_minutes,
      }) || Math.max(0, stop.window_end - stop.window_start)),
    releaseAt: formatTime(stop.release_at),
    releaseLabel: stop.release_at == null ? '' : labelTime(stop.release_at),
    status: stop.status,
    holdReason: stop.hold_reason || '',
    releasedStart: formatTime(stop.released_start),
    fromSiteId: from?.id || '',
    fromSiteName: from?.name || '',
    travelMinutes: stop.travel_minutes,
    loadMinutes: stop.load_minutes,
    unloadMinutes: stop.unload_minutes,
    overrunMinutes: stop.overrun_minutes,
    loads: stop.loads,
    driverNote: stop.driver_note || '',
    returnOf: stop.return_of || '',
    isReturn: Boolean(stop.return_of),
    outcome: stop.outcome || '',
    startedAt: stop.started_at || '',
    endedAt: stop.ended_at || '',
    hasReturn: Boolean(db.prepare('SELECT id FROM stops WHERE return_of = ? LIMIT 1').get(stop.id)),
    hazards: site.hazards || '',
    notes: site.notes || '',
    areaLabel: formatMeasure('area', site.area_sqft, settings.units),
    sandLabel: formatMeasure('sand', site.default_sand_yards, settings.units),
    bylawLabel: site.bylaw_earliest == null ? '' : labelTime(site.bylaw_earliest),
    bylawWarning: site.bylaw_earliest != null && stop.window_start < site.bylaw_earliest
      ? `${site.name} cannot start before ${labelTime(site.bylaw_earliest)}.`
      : '',
    tags: tagsFor(site),
    crew: crewFor(db, stop.id).map((seat) => {
      const team = stop.team_no || 1
      const switches = switchesFor(db, stop.day_id, stop.workflow).filter((change) => change.operator_id === seat.operator_id && change.from_team === team)
      const ownedSwitch = switches.find((change) => stop.window_start < change.at_minute && change.at_minute <= stop.window_end)
      const siteMoves = movesFor(db, stop.day_id, stop.workflow).filter((move) => move.operator_id === seat.operator_id)
      const leavingMove = siteMoves.find((move) => move.from_stop_id === stop.id && stop.window_start < move.at_minute && move.at_minute <= stop.window_end)
      const joiningMove = siteMoves.find((move) => move.to_stop_id === stop.id && stop.window_start <= move.at_minute && move.at_minute < stop.window_end)
      const owned = leavingMove || ownedSwitch
      const later = !owned && (
        switches.some((change) => change.at_minute > stop.window_end)
        || siteMoves.some((move) => move.from_stop_id === stop.id && move.at_minute > stop.window_end)
      )
      const leaveAt = leavingMove?.at_minute ?? ownedSwitch?.at_minute ?? seat.release_at
      return {
        id: seat.id,
        operatorId: seat.operator_id,
        operatorLabel: seat.operator_label,
        experience: seat.experience,
        machineId: seat.machine_id || '',
        machineCode: seat.machine_code || '',
        machineType: seat.machine_type || '',
        joinAt: seat.join_at != null ? formatTime(seat.join_at) : (joiningMove ? formatTime(joiningMove.at_minute) : ''),
        joinLabel: seat.join_at != null ? labelTime(seat.join_at) : (joiningMove ? labelTime(joiningMove.at_minute) : ''),
        releaseAt: leaveAt != null ? formatTime(leaveAt) : '',
        releaseLabel: leaveAt != null ? labelTime(leaveAt) : '',
        switchTo: ownedSwitch ? ownedSwitch.to_team : '',
        switchId: ownedSwitch ? ownedSwitch.id : '',
        moveId: leavingMove?.id || joiningMove?.id || '',
        joinMoveId: joiningMove?.id || '',
        leaveMoveId: leavingMove?.id || '',
        moveToStopId: leavingMove?.to_stop_id || '',
        leaving: Boolean(leavingMove || (leaveAt != null && leaveAt < stop.window_end)),
        joining: Boolean(joiningMove || (seat.join_at != null && seat.join_at > stop.window_start)),
        hideSwitch: later,
        closedAt: seat.closed_at || '',
      }
    }),
  }
}

function tagsFor(site) {
  return [
    tag('pushing', site.push_tag),
    tag('sanding', site.sand_tag),
    tag('hauling', site.haul_tag),
  ].filter(Boolean)
}

function tag(service, value) {
  if (!value || value === 'off') return null
  return { service, mode: value }
}

export function pairingWarning(db, operatorIds) {
  if (operatorIds.length < 2) return ''
  const rows = operatorIds.map((id) => db.prepare('SELECT * FROM operators WHERE id = ?').get(id))
  if (rows.some((row) => row?.experience === 'experienced')) return ''
  return 'This site has no experienced lead.'
}

export function choices(db, { date, shift, workflow, windowStart, windowEnd, releaseAt, ignoreStopId }) {
  const start = parseTime(windowStart)
  let end = parseTime(windowEnd)
  // Only missing times are invalid here. Overnight wraps and equal clocks from crew
  // scaling must not block operator picking — createStop retimes from crew anyway.
  if (start == null || end == null) throw new HttpError(400, 'Enter a start and an end.')
  if (end < start) end += 24 * 60
  if (end <= start) end = start + 1
  const release = parseTime(releaseAt)
  const day = findDay(db, date, shift)
  const stops = day ? stopsFor(db, day.id).filter((stop) => stop.id !== ignoreStopId) : []
  const window = { start, end, release }
  const operators = db.prepare('SELECT * FROM operators WHERE active = 1 ORDER BY label').all().map((operator) => ({
    ...operatorChoice(db, operator, workflow, window, stops),
    id: operator.id,
    label: operator.label,
    experience: operator.experience,
    usualMachineId: operator.usual_machine_id || '',
  }))
  const machines = db.prepare('SELECT * FROM machines WHERE active = 1 ORDER BY code').all().map((machine) => ({
    ...machineChoice(machine, workflow, window, stops, db),
    id: machine.id,
    code: machine.code,
    type: machine.type,
    implement: machine.implement || '',
    usualFor: db.prepare('SELECT label FROM operators WHERE usual_machine_id = ? AND active = 1').all(machine.id).map((row) => row.label),
  }))
  operators.sort((a, b) => Number(b.suggested) - Number(a.suggested) || a.label.localeCompare(b.label))
  return { operators, machines, warning: '' }
}

function earliestRelease(db, stop, operatorId) {
  const marks = []
  if (stop.release_at != null) marks.push(stop.release_at)
  if (operatorId) {
    const seat = crewFor(db, stop.id).find((item) => item.operator_id === operatorId)
    if (seat?.release_at != null) marks.push(seat.release_at)
  }
  if (!marks.length) return null
  return Math.min(...marks)
}

function windowHits(db, stop, operatorId, window) {
  const span = presence(db, stop, operatorId)
  if (!span) return false
  const end = window.release != null && window.release < window.end ? window.release : window.end
  return span.start < end && window.start < span.end
}

function operatorChoice(db, operator, workflow, window, stops) {
  const hasSeat = (stop) => crewFor(db, stop.id).some((seat) => seat.operator_id === operator.id)
  const suggested = suggestedOperator(operator, workflow)
  const otherHit = stops.find((stop) => stop.workflow !== workflow && windowHits(db, stop, operator.id, window))
  if (otherHit) return { state: 'taken', where: workflowById(otherHit.workflow).label, onPlan: true, suggested }
  if (workflow === 'sanding') {
    return { state: 'free', where: alsoOn(db, stops.filter((stop) => stop.workflow === 'sanding'), window, hasSeat), suggested, onPlan: false }
  }
  const hit = stops.find((stop) => seatBlocked(stop, window, hasSeat, earliestRelease(db, stop, operator.id)))
  if (!hit) {
    const where = comingFrom(db, stops, window.start, hasSeat, operator.id)
    return { state: where ? 'coming' : 'free', where, suggested }
  }
  return { state: 'taken', where: siteName(db, hit.site_id), suggested }
}

function machineChoice(machine, workflow, window, stops, db) {
  if (machine.type !== MACHINE_TYPE[workflow]) return { state: 'unneeded', where: '', suggested: false }
  const hasSeat = (stop) => crewFor(db, stop.id).some((seat) => seat.machine_id === machine.id)
  if (machine.type === 'sander') return { state: 'free', where: alsoOn(db, stops, window, hasSeat), suggested: false }
  const hit = stops.find((stop) => seatBlocked(stop, window, hasSeat, stop.release_at))
  if (!hit) return { state: comingFrom(db, stops, window.start, hasSeat) ? 'coming' : 'free', where: comingFrom(db, stops, window.start, hasSeat), suggested: false }
  return { state: 'taken', where: siteName(db, hit.site_id), suggested: false }
}

function seatBlocked(stop, window, hasSeat, freeAt) {
  if (!hasSeat(stop) || !rangesOverlap(window, span(stop))) return false
  if (freeAt != null && stop.window_start < window.start && freeAt <= window.start) return false
  if (window.release != null && window.start < stop.window_start && window.release <= stop.window_start) return false
  return true
}

function suggestedOperator(operator, workflow) {
  const usual = operator.usual_machine_id || ''
  if (workflow === 'pushing') return usual.startsWith('ld-')
  if (workflow === 'sanding') return usual.startsWith('st-')
  if (workflow === 'hauling') return usual.startsWith('ht-')
  return false
}

function comingFrom(db, stops, start, hasSeat, operatorId) {
  const prior = stops
    .filter((stop) => hasSeat(stop) && (stop.window_end <= start || (earliestRelease(db, stop, operatorId) != null && earliestRelease(db, stop, operatorId) <= start)))
    .sort((a, b) => b.window_start - a.window_start)[0]
  return prior ? siteName(db, prior.site_id) : ''
}

function alsoOn(db, stops, window, hasSeat) {
  const names = stops
    .filter((stop) => rangesOverlap(window, span(stop)) && hasSeat(stop))
    .map((stop) => siteName(db, stop.site_id))
  return names.join(', ')
}

function span(stop) {
  return { start: stop.window_start, end: stop.window_end }
}

function rangesOverlap(a, b) {
  return a.start < b.end && b.start < a.end
}

function siteName(db, id) {
  return db.prepare('SELECT name FROM sites WHERE id = ?').get(id)?.name || 'that site'
}

export function createStop(db, input) {
  const workflow = workflowById(input.workflow)
  if (!workflow) throw new HttpError(400, 'Unknown workflow.')
  const site = db.prepare('SELECT * FROM sites WHERE id = ? AND active = 1').get(input.siteId)
  if (!site) throw new HttpError(400, 'Pick a site.')
  if (site[TAG[workflow.id]] === 'off') throw new HttpError(400, `${site.name} does not take ${workflow.label.toLowerCase()}.`)
  const submittedStart = parseTime(input.windowStart)
  let travel = null
  let load = null
  let unload = null
  if (workflow.id === 'hauling') {
    travel = Number(input.travelMinutes)
    load = Number(input.loadMinutes)
    unload = Number(input.unloadMinutes)
    if (![travel, load, unload].every((value) => Number.isFinite(value) && value >= 0)) {
      throw new HttpError(400, 'Enter the travel time and the load and unload buffers.')
    }
  }
  const base = knownDuration(workflow.id, site, { load, travel, unload })
  if (base <= 0) throw new HttpError(400, 'The end time has to be after the start.')
  const releaseAt = parseTime(input.releaseAt)
  if (input.releaseAt && releaseAt == null) throw new HttpError(400, 'Enter the leave time as HH:MM.')
  const day = ensureDay(db, input.date, input.shift)
  const team = teamOf(input.team || 1)
  const operatorIds = inheritOperatorIds(db, day.id, workflow.id, input.operatorIds, {
    stopsFor,
    crewFor,
    teamCrewRows,
    team,
  })
  if (!operatorIds.length) throw new HttpError(400, 'Choose operators for this site.')
  const settings = getSettings(db)
  const machines = input.machines || {}
  if (!settings.machineAssignment) {
    for (const id of operatorIds) machines[id] = null
  }
  if (stopsFor(db, day.id, workflow.id).some((stop) => stop.site_id === site.id && workflow.id !== 'hauling')) {
    throw new HttpError(400, `${site.name} is already on this ${workflow.label.toLowerCase()} plan.`)
  }
  const stopId = randomUUID()
  const existingStops = stopsFor(db, day.id, workflow.id)
  const sort = existingStops.reduce((max, stop) => Math.max(max, stop.sort_order), 0) + 1
  const wall = scaledWallMinutes(base, operatorIds.length)
  let start = readPlanStart(db, day.id, workflow.id)
  if (start == null) start = site.window_start != null ? site.window_start : submittedStart
  if (start == null) start = FALLBACK_START_MINUTE
  const resolutions = Array.isArray(input.resolutions) ? input.resolutions : []
  db.exec('BEGIN')
  try {
    ensureTeam(db, day.id, workflow.id, team)
    if (readPlanStart(db, day.id, workflow.id) == null) writePlanStart(db, day.id, workflow.id, start)
    for (const operatorId of operatorIds) {
      const operator = db.prepare('SELECT * FROM operators WHERE id = ? AND active = 1').get(operatorId)
      if (!operator) throw new HttpError(400, 'That operator is not on the crew list.')
      const machineId = machines[operatorId] || null
      if (machineId) assertMachineFits(db, machineId, workflow.id)
    }
    if (!teamCrewRows(db, day.id, workflow.id, team).length) {
      assertStartingCrewFree(db, day.id, workflow.id, team, operatorIds)
      writeTeamCrew(db, day.id, workflow.id, team, operatorIds.map((operatorId) => ({
        operatorId,
        machineId: machines[operatorId] || null,
      })))
    }
    db.prepare(`INSERT INTO stops
      (id, day_id, workflow, site_id, from_site_id, sort_order, team_no, window_start, window_end, release_at, base_minutes, status, travel_minutes, load_minutes, unload_minutes, overrun_minutes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, 0)`).run(
      stopId, day.id, workflow.id, site.id, null, sort, team, start, start + wall, releaseAt, base, travel, load, unload,
    )
    writeStopCrew(db, stopId, operatorIds.map((operatorId) => ({
      operatorId,
      machineId: machines[operatorId] || null,
      joinAt: null,
      releaseAt: null,
    })))
    retimeWorkflow(db, day.id, workflow.id)
    if (resolutions.length) {
      const current = db.prepare('SELECT * FROM stops WHERE id = ?').get(stopId)
      applyOverlapResolutions(db, current, resolutions)
      applyTeamCrew(db, day.id, workflow.id)
      retimeWorkflow(db, day.id, workflow.id)
      applyTeamCrew(db, day.id, workflow.id)
      for (const stop of stopsFor(db, day.id, workflow.id)) syncIncompleteStatus(db, stop.id)
    }
    if (day.trigger_result === 'go') {
      const placed = db.prepare('SELECT window_start FROM stops WHERE id = ?').get(stopId)
      db.prepare(`UPDATE stops SET status = 'go', released_start = ? WHERE id = ?`).run(placed.window_start, stopId)
    }
    const machineMessage = machineConflictMessage(db, day.id)
    if (machineMessage) throw new HttpError(400, machineMessage)
    const conflicts = operatorConflictsForStop(db, stopId)
    if (conflicts.length) {
      throw new HttpError(409, 'Some operators are busy in that window.', { conflicts })
    }
    assertNotOnAnotherPlan(db, day.id, workflow.id, crewFor(db, stopId).map((seat) => seat.operator_id))
    const message = conflictMessage(db, day.id, workflow.id)
    if (message) throw new HttpError(400, message)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  const saved = publicStop(db, db.prepare('SELECT * FROM stops WHERE id = ?').get(stopId))
  return {
    stop: saved,
    warning: pairingWarning(db, saved.crew.map((seat) => seat.operatorId)),
  }
}

export function updateStop(db, id, input) {
  const existing = mustStop(db, id)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(existing.day_id)
  if (workBegun(existing)) throw new HttpError(400, 'Work has already begun on that site.')
  const workflow = workflowById(existing.workflow)
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(existing.site_id)
  let travel = existing.travel_minutes
  let load = existing.load_minutes
  let unload = existing.unload_minutes
  if (workflow.id === 'hauling') {
    travel = Number(input.travelMinutes)
    load = Number(input.loadMinutes)
    unload = Number(input.unloadMinutes)
    if (![travel, load, unload].every((value) => Number.isFinite(value) && value >= 0)) {
      throw new HttpError(400, 'Enter the travel time and the load and unload buffers.')
    }
  }
  const submittedStart = parseTime(input.windowStart)
  const submittedBase = input.baseMinutes == null || input.baseMinutes === '' ? null : Number(input.baseMinutes)
  const seats = crewFor(db, existing.id)
  const starters = starterSeats(seats)
  const start = submittedStart != null ? submittedStart : existing.window_start
  let base = knownDuration(workflow.id, site, { load, travel, unload })
  if (existing.base_minutes != null && existing.base_minutes > 0) base = existing.base_minutes
  if (Number.isFinite(submittedBase) && submittedBase > 0) base = Math.round(submittedBase)
  // Wall end is derived from single-operator base + crew over time. Never rewrite base from an end clock.
  const end = wallEndFromEvents(base, start, Math.max(1, starters.length || 1), crewEvents(seats, start))
  const wall = end - start
  if (wall <= 0 || !(base > 0)) throw new HttpError(400, 'The end time has to be after the start.')
  const releaseAt = input.releaseAt ? parseTime(input.releaseAt) : null
  if (input.releaseAt && releaseAt == null) throw new HttpError(400, 'Enter the leave time as HH:MM.')
  const pinStart = submittedStart != null || submittedBase != null || existing.fixed_start != null
  const fixedStart = pinStart ? start : null
  const resolutions = Array.isArray(input.resolutions) ? input.resolutions : []
  const previousEnd = existing.window_end
  db.exec('BEGIN')
  try {
    db.prepare(`UPDATE stops SET from_site_id = ?, window_start = ?, window_end = ?, release_at = ?, base_minutes = ?, fixed_start = ?, travel_minutes = ?, load_minutes = ?, unload_minutes = ? WHERE id = ?`).run(
      null, start, end, releaseAt, base, fixedStart, travel, load, unload, existing.id,
    )
    const first = stopsFor(db, day.id, existing.workflow)[0]
    if (first?.id === existing.id) writePlanStart(db, day.id, existing.workflow, start)
    ensurePlanStart(db, day.id, existing.workflow)
    const current = db.prepare('SELECT * FROM stops WHERE id = ?').get(existing.id)
    if (resolutions.length) applyOverlapResolutions(db, current, resolutions)
    applyTeamCrew(db, day.id, existing.workflow)
    retimeWorkflow(db, day.id, existing.workflow)
    applyTeamCrew(db, day.id, existing.workflow)
    afterStopShortened(db, day.id, existing.workflow, existing.id, previousEnd)
    for (const stop of stopsFor(db, day.id, existing.workflow)) syncIncompleteStatus(db, stop.id)
    const machineMessage = machineConflictMessage(db, day.id)
    if (machineMessage) throw new HttpError(400, machineMessage)
    const conflicts = operatorConflictsForStop(db, existing.id)
    if (conflicts.length) {
      throw new HttpError(409, 'Some operators are busy in that window.', { conflicts })
    }
    const cross = conflictMessage(db, day.id, existing.workflow)
    if (cross) throw new HttpError(400, cross)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  const saved = publicStop(db, db.prepare('SELECT * FROM stops WHERE id = ?').get(existing.id))
  return {
    stop: saved,
    warning: pairingWarning(db, saved.crew.map((seat) => seat.operatorId)),
  }
}

function assertMachineFits(db, machineId, workflow) {
  const machine = db.prepare('SELECT * FROM machines WHERE id = ? AND active = 1').get(machineId)
  if (!machine) throw new HttpError(400, 'That machine is not in the fleet.')
  if (machine.type !== MACHINE_TYPE[workflow]) throw new HttpError(400, `${machine.code} is not used for this work.`)
}

function ensureDay(db, date, shift = 'morning') {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new HttpError(400, 'Pick a date.')
  shift = shiftOf(shift)
  let day = findDay(db, date, shift)
  if (!day) {
    const id = randomUUID()
    db.prepare('INSERT INTO days (id, work_date, shift) VALUES (?, ?, ?)').run(id, date, shift)
    day = db.prepare('SELECT * FROM days WHERE id = ?').get(id)
  }
  return day
}

function presence(db, stop, operatorId) {
  const seat = crewFor(db, stop.id).find((item) => item.operator_id === operatorId)
  if (!seat) return null
  let start = stop.window_start
  if (seat.join_at != null) start = Math.max(start, seat.join_at)
  for (const change of switchesFor(db, stop.day_id, stop.workflow)) {
    if (change.operator_id !== operatorId || change.to_team !== (stop.team_no || 1)) continue
    if (stop.window_start < change.at_minute && change.at_minute < stop.window_end) start = Math.max(start, change.at_minute)
  }
  for (const move of movesFor(db, stop.day_id, stop.workflow)) {
    if (move.operator_id !== operatorId || move.to_stop_id !== stop.id) continue
    if (stop.window_start < move.at_minute && move.at_minute < stop.window_end) start = Math.max(start, move.at_minute)
  }
  let end = stop.window_end
  if (stop.release_at != null) end = Math.min(end, stop.release_at)
  if (seat.release_at != null) end = Math.min(end, seat.release_at)
  if (start >= end) return null
  return { start, end, machineId: seat.machine_id || '', machineCode: seat.machine_code || '', machineType: seat.machine_type || '' }
}

function timesOverlap(left, right) {
  return left.start < right.end && right.start < left.end
}

function rangesHit(left, right) {
  if (left.marker && right.marker) return left.start === right.start
  if (left.marker) return right.start <= left.start && left.start < right.end
  if (right.marker) return left.start <= right.start && right.start < left.end
  return timesOverlap(left, right)
}

function occupiedRanges(db, dayId, workflow, operatorId) {
  const stops = stopsFor(db, dayId, workflow)
  if (stops.length) {
    const ranges = []
    for (const stop of stops) {
      const span = presence(db, stop, operatorId)
      if (span) ranges.push({ start: span.start, end: span.end })
    }
    return ranges
  }
  const onCrew = db.prepare('SELECT 1 FROM team_crew WHERE day_id = ? AND workflow = ? AND operator_id = ? LIMIT 1').get(dayId, workflow, operatorId)
  if (!onCrew) return []
  const start = readPlanStart(db, dayId, workflow)
  if (start == null) return []
  return [{ start, end: start, marker: true }]
}

function assertNotOnAnotherPlan(db, dayId, workflow, operatorIds) {
  for (const operatorId of operatorIds) {
    const mine = occupiedRanges(db, dayId, workflow, operatorId)
    if (!mine.length) continue
    for (const other of ['pushing', 'sanding', 'hauling']) {
      if (other === workflow) continue
      const theirs = occupiedRanges(db, dayId, other, operatorId)
      if (!mine.some((left) => theirs.some((right) => rangesHit(left, right)))) continue
      const label = db.prepare('SELECT label FROM operators WHERE id = ?').get(operatorId)?.label || 'That operator'
      throw new HttpError(400, `${label} is already on ${workflowById(other).label}.`)
    }
  }
}

export function conflictMessage(db, dayId, editingWorkflow = '') {
  const stops = stopsFor(db, dayId)
  for (let i = 0; i < stops.length; i += 1) {
    for (let j = i + 1; j < stops.length; j += 1) {
      const a = stops[i]
      const b = stops[j]
      if (!rangesOverlap(span(a), span(b))) continue
      const seatsA = crewFor(db, a.id)
      const seatsB = crewFor(db, b.id)
      for (const seat of seatsA) {
        if (!seatsB.some((item) => item.operator_id === seat.operator_id)) continue
        if (a.workflow === 'sanding' && b.workflow === 'sanding') continue
        const left = presence(db, a, seat.operator_id)
        const right = presence(db, b, seat.operator_id)
        if (!left || !right || !timesOverlap(left, right)) continue
        if (a.workflow !== b.workflow) {
          const named = editingWorkflow === a.workflow ? b.workflow : editingWorkflow === b.workflow ? a.workflow : (left.start <= right.start ? a.workflow : b.workflow)
          return `${seat.operator_label} is already on ${workflowById(named).label}.`
        }
        const where = siteName(db, left.start <= right.start ? b.site_id : a.site_id)
        return `${seat.operator_label} is already on ${where} in that window.`
      }
      for (const seat of seatsA) {
        if (!seat.machine_id || seat.machine_type === 'sander') continue
        if (!seatsB.some((item) => item.machine_id === seat.machine_id)) continue
        const left = presence(db, a, seat.operator_id)
        const rightSeat = seatsB.find((item) => item.machine_id === seat.machine_id)
        const right = rightSeat ? presence(db, b, rightSeat.operator_id) : null
        if (!left || !right || left.machineId !== right.machineId || !timesOverlap(left, right)) continue
        const where = siteName(db, left.start <= right.start ? b.site_id : a.site_id)
        return `${seat.machine_code} is already on ${where} in that window.`
      }
    }
  }
  return ''
}

function machineConflictMessage(db, dayId) {
  const stops = stopsFor(db, dayId)
  for (let i = 0; i < stops.length; i += 1) {
    for (let j = i + 1; j < stops.length; j += 1) {
      const a = stops[i]
      const b = stops[j]
      if (!rangesOverlap(span(a), span(b))) continue
      const seatsA = crewFor(db, a.id)
      const seatsB = crewFor(db, b.id)
      for (const seat of seatsA) {
        if (!seat.machine_id || seat.machine_type === 'sander') continue
        if (!seatsB.some((item) => item.machine_id === seat.machine_id)) continue
        const left = presence(db, a, seat.operator_id)
        const rightSeat = seatsB.find((item) => item.machine_id === seat.machine_id)
        const right = rightSeat ? presence(db, b, rightSeat.operator_id) : null
        if (!left || !right || left.machineId !== right.machineId || !timesOverlap(left, right)) continue
        const where = siteName(db, left.start <= right.start ? b.site_id : a.site_id)
        return `${seat.machine_code} is already on ${where} in that window.`
      }
    }
  }
  return ''
}

function freePortionsInWindow(targetPresence, otherPresence) {
  const freeBefore = otherPresence.start > targetPresence.start
    ? Math.min(otherPresence.start, targetPresence.end) - targetPresence.start
    : 0
  const freeAfter = otherPresence.end < targetPresence.end
    ? targetPresence.end - Math.max(otherPresence.end, targetPresence.start)
    : 0
  return {
    freeBeforeMinutes: Math.max(0, freeBefore),
    freeAfterMinutes: Math.max(0, freeAfter),
    leaveForOtherAt: otherPresence.start,
    returnAt: otherPresence.end,
  }
}

export function operatorConflictsForStop(db, stopId) {
  const current = mustStop(db, stopId)
  const conflicts = []
  const seen = new Set()
  for (const other of stopsFor(db, current.day_id)) {
    if (other.id === current.id) continue
    if (current.workflow === 'sanding' && other.workflow === 'sanding') continue
    if (!rangesOverlap(span(current), span(other))) continue
    const seatsCurrent = crewFor(db, current.id)
    const seatsOther = crewFor(db, other.id)
    for (const seat of seatsCurrent) {
      if (!seatsOther.some((item) => item.operator_id === seat.operator_id)) continue
      const left = presence(db, current, seat.operator_id)
      const right = presence(db, other, seat.operator_id)
      if (!left || !right || !timesOverlap(left, right)) continue
      const key = `${seat.operator_id}:${other.id}`
      if (seen.has(key)) continue
      seen.add(key)
      const portions = freePortionsInWindow(left, right)
      const fullyBusy = portions.freeBeforeMinutes <= 0 && portions.freeAfterMinutes <= 0
      const sameWorkflow = other.workflow === current.workflow
      const moveAt = Math.max(left.start, right.start)
      conflicts.push({
        operatorId: seat.operator_id,
        operatorLabel: seat.operator_label,
        currentStopId: current.id,
        currentSiteName: siteName(db, current.site_id),
        currentWindowStart: formatTime(current.window_start),
        currentWindowEnd: formatTime(current.window_end),
        otherStopId: other.id,
        otherSiteName: siteName(db, other.site_id),
        otherWorkflow: other.workflow,
        otherWindowStart: formatTime(other.window_start),
        otherWindowEnd: formatTime(other.window_end),
        moveAt: formatTime(moveAt),
        moveAtOtherEnd: formatTime(right.end),
        leaveForOtherAt: formatTime(portions.leaveForOtherAt),
        returnAt: formatTime(portions.returnAt),
        freeBeforeMinutes: portions.freeBeforeMinutes,
        freeAfterMinutes: portions.freeAfterMinutes,
        fullyBusy,
        canServeBefore: sameWorkflow && !fullyBusy && portions.freeBeforeMinutes > 0,
        canServeAfter: sameWorkflow && !fullyBusy && portions.freeAfterMinutes > 0,
        sameWorkflow,
      })
    }
  }
  return conflicts
}

const EMPTY_SITE_CREW = 'Keep at least one operator on the site. Finish or remove the site instead of leaving it empty.'

function operatorMinutesDelivered(stop, seats) {
  let total = 0
  for (const seat of seats || []) {
    const join = seat.join_at == null ? stop.window_start : seat.join_at
    const leave = seat.release_at == null ? stop.window_end : seat.release_at
    total += Math.max(0, Math.min(leave, stop.window_end) - Math.max(join, stop.window_start))
  }
  return total
}

function syncIncompleteStatus(db, stopId) {
  const stop = mustStop(db, stopId)
  if (workBegun(stop)) return
  if (stop.status === 'hold' || stop.status === 'done') return
  const seats = crewFor(db, stopId)
  const base = stop.base_minutes != null && stop.base_minutes > 0
    ? stop.base_minutes
    : Math.max(0, stop.window_end - stop.window_start)
  const incomplete = base > 0 && operatorMinutesDelivered(stop, seats) + 0.5 < base
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  const ready = day?.trigger_result === 'go' ? 'go' : 'planned'
  if (incomplete && stop.status !== 'incomplete') {
    db.prepare(`UPDATE stops SET status = 'incomplete' WHERE id = ?`).run(stopId)
  } else if (!incomplete && stop.status === 'incomplete') {
    db.prepare(`UPDATE stops SET status = ? WHERE id = ?`).run(ready, stopId)
  }
}

function writeCrewWithoutOperator(db, stopId, operatorId) {
  const seats = crewFor(db, stopId)
  if (!seats.some((seat) => seat.operator_id === operatorId)) {
    throw new HttpError(400, 'That operator is not on this site.')
  }
  const remaining = seats.filter((seat) => seat.operator_id !== operatorId)
  if (!remaining.some((seat) => seat.join_at == null)) {
    throw new HttpError(400, EMPTY_SITE_CREW)
  }
  db.prepare('DELETE FROM crew_moves WHERE operator_id = ? AND (from_stop_id = ? OR to_stop_id = ?)').run(
    operatorId, stopId, stopId,
  )
  writeStopCrew(db, stopId, remaining.map((seat) => ({
    operatorId: seat.operator_id,
    machineId: seat.machine_id,
    joinAt: seat.join_at,
    releaseAt: seat.release_at,
  })))
}

function writeCrewMove(db, fromStop, toStopId, operatorId, machineId, when) {
  db.prepare('DELETE FROM crew_moves WHERE day_id = ? AND workflow = ? AND operator_id = ? AND from_stop_id = ?').run(
    fromStop.day_id, fromStop.workflow, operatorId, fromStop.id,
  )
  db.prepare(`INSERT INTO crew_moves (id, day_id, workflow, operator_id, from_stop_id, to_stop_id, at_minute, machine_id)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
    randomUUID(), fromStop.day_id, fromStop.workflow, operatorId, fromStop.id, toStopId, when, machineId,
  )
}

function applyOverlapResolutions(db, current, resolutions = []) {
  for (const item of resolutions) {
    const operatorId = item.operatorId
    const action = item.action
    if (!operatorId || !action) throw new HttpError(400, 'Choose what to do for each busy operator.')
    if (action === 'remove-current') {
      writeCrewWithoutOperator(db, current.id, operatorId)
      continue
    }
    const otherId = item.otherStopId
    if (!otherId) throw new HttpError(400, 'Pick the other site for that operator.')
    const other = mustStop(db, otherId)
    if (other.day_id !== current.day_id) throw new HttpError(400, 'Pick a site on this plan.')
    if (action === 'remove-other') {
      writeCrewWithoutOperator(db, other.id, operatorId)
      continue
    }
    if (action === 'move' || action === 'move-other-end' || action === 'serve-after') {
      if (other.workflow !== current.workflow) {
        throw new HttpError(400, 'Moves only work between sites on the same plan.')
      }
      if (workBegun(other)) throw new HttpError(400, 'Work has already begun on that site.')
      const seat = crewFor(db, other.id).find((row) => row.operator_id === operatorId)
      if (!seat) throw new HttpError(400, 'That operator is not on the other site.')
      const currentPresence = presence(db, current, operatorId)
      const otherPresence = presence(db, other, operatorId)
      if (currentPresence && otherPresence) {
        const portions = freePortionsInWindow(currentPresence, otherPresence)
        if (portions.freeBeforeMinutes <= 0 && portions.freeAfterMinutes <= 0) {
          throw new HttpError(400, 'No free time in this window to schedule a move.')
        }
        if ((action === 'serve-after' || action === 'move-other-end') && portions.freeAfterMinutes <= 0) {
          throw new HttpError(400, 'No free time after the other site in this window.')
        }
      }
      const when = action === 'move-other-end' || action === 'serve-after'
        ? (parseTime(item.at) ?? otherPresence?.end ?? other.window_end)
        : (parseTime(item.at) ?? current.window_start)
      if (!(other.window_start < when && when <= other.window_end)) {
        throw new HttpError(400, 'Pick a leave time during the other site.')
      }
      writeCrewMove(db, other, current.id, operatorId, seat.machine_id, when)
      continue
    }
    if (action === 'serve-before') {
      if (other.workflow !== current.workflow) {
        throw new HttpError(400, 'Moves only work between sites on the same plan.')
      }
      if (workBegun(other) || workBegun(current)) {
        throw new HttpError(400, 'Work has already begun on that site.')
      }
      const currentSeat = crewFor(db, current.id).find((row) => row.operator_id === operatorId)
      if (!currentSeat) throw new HttpError(400, 'That operator is not on this site.')
      if (!crewFor(db, other.id).some((row) => row.operator_id === operatorId)) {
        throw new HttpError(400, 'That operator is not on the other site.')
      }
      const currentPresence = presence(db, current, operatorId)
      const otherPresence = presence(db, other, operatorId)
      if (currentPresence && otherPresence) {
        const portions = freePortionsInWindow(currentPresence, otherPresence)
        if (portions.freeBeforeMinutes <= 0) {
          throw new HttpError(400, 'No free time before the other site in this window.')
        }
      }
      const leaveAt = parseTime(item.at) ?? otherPresence?.start ?? other.window_start
      if (!(current.window_start < leaveAt && leaveAt <= current.window_end)) {
        throw new HttpError(400, 'Pick a leave time during this site.')
      }
      // Work this site for the free start, then continue the original assignment.
      writeCrewMove(db, current, other.id, operatorId, currentSeat.machine_id, leaveAt)
      continue
    }
    throw new HttpError(400, 'Choose remove or move for each busy operator.')
  }
}

export function moveStop(db, stopId, direction) {
  const stop = mustStop(db, stopId)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  const siblings = stopsOnTeam(db, stop.day_id, stop.workflow, stop.team_no || 1)
  const index = siblings.findIndex((item) => item.id === stopId)
  const next = index + direction
  if (next < 0 || next >= siblings.length) throw new HttpError(400, 'That stop is already at the end of the list.')
  const other = siblings[next]
  if (workBegun(stop) || workBegun(other)) throw new HttpError(400, 'Work has already begun on that site.')
  const snapshot = stopsFor(db, stop.day_id, stop.workflow).map((item) => ({ ...item }))
  const startSnapshot = readPlanStart(db, stop.day_id, stop.workflow)
  db.exec('BEGIN')
  try {
    ensurePlanStart(db, stop.day_id, stop.workflow)
    db.prepare('UPDATE stops SET sort_order = ?, fixed_start = NULL WHERE id = ?').run(other.sort_order, stop.id)
    db.prepare('UPDATE stops SET sort_order = ?, fixed_start = NULL WHERE id = ?').run(stop.sort_order, other.id)
    retimeWorkflow(db, stop.day_id, stop.workflow)
    rememberTeamCrew(db, stop.day_id, stop.workflow)
    applyTeamCrew(db, stop.day_id, stop.workflow)
    const message = conflictMessage(db, stop.day_id, stop.workflow)
    if (message) throw new HttpError(400, message)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    for (const item of snapshot) {
      db.prepare('UPDATE stops SET window_start = ?, window_end = ?, release_at = ?, sort_order = ?, fixed_start = ? WHERE id = ?').run(
        item.window_start, item.window_end, item.release_at, item.sort_order, item.fixed_start ?? null, item.id,
      )
    }
    if (startSnapshot == null) db.prepare('DELETE FROM plan_starts WHERE day_id = ? AND workflow = ?').run(stop.day_id, stop.workflow)
    else writePlanStart(db, stop.day_id, stop.workflow, startSnapshot)
    throw error
  }
  return publicStop(db, mustStop(db, stopId))
}

function swapWindows(db, a, b) {
  db.prepare('UPDATE stops SET window_start = ?, window_end = ?, sort_order = ? WHERE id = ?').run(b.window_start, b.window_end, b.sort_order, a.id)
  db.prepare('UPDATE stops SET window_start = ?, window_end = ?, sort_order = ? WHERE id = ?').run(a.window_start, a.window_end, a.sort_order, b.id)
}

function swapDepartures(db, a, b) {
  const aEnd = b.window_start + (a.load_minutes || 0) + (a.travel_minutes || 0) + (a.unload_minutes || 0) + (a.overrun_minutes || 0)
  const bEnd = a.window_start + (b.load_minutes || 0) + (b.travel_minutes || 0) + (b.unload_minutes || 0) + (b.overrun_minutes || 0)
  db.prepare('UPDATE stops SET window_start = ?, window_end = ?, sort_order = ? WHERE id = ?').run(b.window_start, aEnd, b.sort_order, a.id)
  db.prepare('UPDATE stops SET window_start = ?, window_end = ?, sort_order = ? WHERE id = ?').run(a.window_start, bEnd, a.sort_order, b.id)
}

export function removeStop(db, stopId) {
  const stop = mustStop(db, stopId)
  if (workBegun(stop)) throw new HttpError(400, 'Work has already begun on that site.')
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  ensurePlanStart(db, stop.day_id, stop.workflow)
  db.prepare('DELETE FROM crew_moves WHERE from_stop_id = ? OR to_stop_id = ?').run(stopId, stopId)
  db.prepare('DELETE FROM crew WHERE stop_id = ?').run(stopId)
  db.prepare('DELETE FROM stops WHERE id = ?').run(stopId)
  retimeWorkflow(db, stop.day_id, stop.workflow)
  if (day?.id && !stopsFor(db, day.id, stop.workflow).length) {
    db.prepare('DELETE FROM plan_starts WHERE day_id = ? AND workflow = ?').run(day.id, stop.workflow)
  }
}

export function setPlanStart(db, date, shift, workflowId, value) {
  const workflow = workflowById(workflowId)
  if (!workflow) throw new HttpError(400, 'Unknown workflow.')
  const start = parseTime(value)
  if (start == null) throw new HttpError(400, 'Enter a start time.')
  shift = shiftOf(shift)
  const day = ensureDay(db, date, shift)
  if (stopsFor(db, day.id, workflow.id).some(workBegun)) throw new HttpError(400, 'Work has already begun.')
  db.exec('BEGIN')
  try {
    writePlanStart(db, day.id, workflow.id, start)
    retimeWorkflow(db, day.id, workflow.id)
    applyTeamCrew(db, day.id, workflow.id)
    const crewIds = db.prepare('SELECT DISTINCT operator_id FROM team_crew WHERE day_id = ? AND workflow = ?').all(day.id, workflow.id).map((row) => row.operator_id)
    assertNotOnAnotherPlan(db, day.id, workflow.id, crewIds)
    const message = conflictMessage(db, day.id, workflow.id)
    if (message) throw new HttpError(400, message)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getPlan(db, date, shift)
}

export function clearAllPlans(db) {
  db.exec('BEGIN')
  try {
    for (const table of ['meter_stints', 'tickets', 'messages', 'operator_shifts', 'crew', 'crew_moves', 'crew_switches', 'team_crew', 'stops', 'plan_teams', 'plan_starts', 'days']) {
      db.prepare(`DELETE FROM ${table}`).run()
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return { ok: true }
}

export function clearWorkflow(db, date, shift, workflowId) {
  const workflow = workflowById(workflowId)
  if (!workflow) throw new HttpError(400, 'Unknown workflow.')
  shift = shiftOf(shift)
  const day = findDay(db, date, shift)
  if (!day) return getPlan(db, date, shift)
  if (stopsFor(db, day.id, workflow.id).some(workBegun)) throw new HttpError(400, 'Work has already begun.')
  const stops = stopsFor(db, day.id, workflow.id)
  db.exec('BEGIN')
  try {
    for (const stop of stops) db.prepare('DELETE FROM crew WHERE stop_id = ?').run(stop.id)
    db.prepare('DELETE FROM stops WHERE day_id = ? AND workflow = ?').run(day.id, workflow.id)
    db.prepare('DELETE FROM plan_starts WHERE day_id = ? AND workflow = ?').run(day.id, workflow.id)
    db.prepare('DELETE FROM plan_teams WHERE day_id = ? AND workflow = ?').run(day.id, workflow.id)
    db.prepare('DELETE FROM team_crew WHERE day_id = ? AND workflow = ?').run(day.id, workflow.id)
    db.prepare('DELETE FROM crew_switches WHERE day_id = ? AND workflow = ?').run(day.id, workflow.id)
    db.prepare('DELETE FROM crew_moves WHERE day_id = ? AND workflow = ?').run(day.id, workflow.id)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getPlan(db, date, shift)
}

export function addTeam(db, date, shift, workflowId) {
  const workflow = workflowById(workflowId)
  if (!workflow) throw new HttpError(400, 'Unknown workflow.')
  shift = shiftOf(shift)
  const day = ensureDay(db, date, shift)
  const numbers = teamNumbers(db, day.id, workflow.id)
  const next = Math.max(...numbers) + 1
  if (next > 8) throw new HttpError(400, 'That plan already has eight teams.')
  ensureTeam(db, day.id, workflow.id, next)
  return getPlan(db, date, shift)
}

export function moveToTeam(db, stopId, teamNo) {
  const stop = mustStop(db, stopId)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  if (workBegun(stop)) throw new HttpError(400, 'Work has already begun on that site.')
  const team = teamOf(teamNo)
  if (!teamNumbers(db, stop.day_id, stop.workflow).includes(team)) throw new HttpError(400, 'Pick a team on this plan.')
  if ((stop.team_no || 1) === team) return publicStop(db, stop)
  const snapshot = stopsFor(db, stop.day_id, stop.workflow).map((item) => ({ ...item }))
  const startSnapshot = readPlanStart(db, stop.day_id, stop.workflow)
  db.exec('BEGIN')
  try {
    ensurePlanStart(db, stop.day_id, stop.workflow)
    rememberTeamCrew(db, stop.day_id, stop.workflow)
    const sort = stopsOnTeam(db, stop.day_id, stop.workflow, team).reduce((max, item) => Math.max(max, item.sort_order), 0) + 1
    db.prepare('UPDATE stops SET team_no = ?, sort_order = ? WHERE id = ?').run(team, sort, stop.id)
    const destinationCrew = teamCrewRows(db, stop.day_id, stop.workflow, team)
    if (destinationCrew.length) {
      writeStopCrew(db, stop.id, destinationCrew.map((seat) => ({
        operatorId: seat.operator_id,
        machineId: seat.machine_id,
        joinAt: null,
        releaseAt: null,
      })))
    }
    retimeWorkflow(db, stop.day_id, stop.workflow)
    const message = conflictMessage(db, stop.day_id, stop.workflow)
    if (message) throw new HttpError(400, message)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    for (const item of snapshot) {
      db.prepare('UPDATE stops SET window_start = ?, window_end = ?, release_at = ?, sort_order = ?, team_no = ? WHERE id = ?').run(
        item.window_start, item.window_end, item.release_at, item.sort_order, item.team_no || 1, item.id,
      )
    }
    if (startSnapshot == null) db.prepare('DELETE FROM plan_starts WHERE day_id = ? AND workflow = ?').run(stop.day_id, stop.workflow)
    else writePlanStart(db, stop.day_id, stop.workflow, startSnapshot)
    throw error
  }
  return getPlan(db, day.work_date, day.shift)
}

export async function scheduleSwitch(db, stopId, input) {
  const stop = mustStop(db, stopId)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  if (workBegun(stop)) throw new HttpError(400, 'Work has already begun on that site.')
  const fromTeam = stop.team_no || 1
  const seat = crewFor(db, stop.id).find((item) => item.operator_id === input.operatorId)
  if (!seat) throw new HttpError(400, 'That operator is not on this stop.')
  let notice = ''
  db.exec('BEGIN')
  try {
    if (input.cancel) {
      const existing = db.prepare('SELECT id FROM crew_switches WHERE day_id = ? AND workflow = ? AND operator_id = ? AND from_team = ?').get(
        stop.day_id, stop.workflow, seat.operator_id, fromTeam,
      )
      if (!existing) throw new HttpError(400, 'That switch is not on this site.')
      db.prepare('DELETE FROM crew_switches WHERE id = ?').run(existing.id)
      notice = 'The team switch is canceled.'
    } else {
      const when = parseTime(input.at)
      if (when == null) throw new HttpError(400, 'Enter the switch time.')
      const toTeam = teamOf(input.toTeam)
      if (toTeam === fromTeam) throw new HttpError(400, 'Pick a different team.')
      if (!teamNumbers(db, stop.day_id, stop.workflow).includes(toTeam)) throw new HttpError(400, 'Pick a team on this plan.')
      const fits = stopsOnTeam(db, stop.day_id, stop.workflow, fromTeam).find((item) => item.window_start < when && when <= item.window_end)
      if (!fits) throw new HttpError(400, 'Pick a time during a site, or at its end.')
      if (workBegun(fits)) throw new HttpError(400, 'Work has already begun on that site.')
      db.prepare('DELETE FROM crew_switches WHERE day_id = ? AND workflow = ? AND operator_id = ? AND from_team = ?').run(
        stop.day_id, stop.workflow, seat.operator_id, fromTeam,
      )
      db.prepare(`INSERT INTO crew_switches (id, day_id, workflow, operator_id, from_team, to_team, at_minute, machine_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        randomUUID(), stop.day_id, stop.workflow, seat.operator_id, fromTeam, toTeam, when, seat.machine_id,
      )
      notice = `Switch to team ${toTeam} at ${labelTime(when)}.`
    }
    applyTeamCrew(db, stop.day_id, stop.workflow)
    const message = conflictMessage(db, stop.day_id, stop.workflow)
    if (message) throw new HttpError(400, message)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  if (notice && day.trigger_result === 'go') await notifyOperator(db, day, seat.operator_id, 'switch', notice)
  return getPlan(db, day.work_date, day.shift)
}

export async function scheduleMove(db, stopId, input) {
  const stop = mustStop(db, stopId)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  if (workBegun(stop)) throw new HttpError(400, 'Work has already begun on that site.')
  const seat = crewFor(db, stop.id).find((item) => item.operator_id === input.operatorId)
  if (!seat) throw new HttpError(400, 'That operator is not on this stop.')
  let notice = ''
  const previousEnd = stop.window_end
  const existingMove = db.prepare(
    'SELECT * FROM crew_moves WHERE from_stop_id = ? AND operator_id = ?',
  ).get(stop.id, seat.operator_id)
  db.exec('BEGIN')
  try {
    let canceledToStopId = null
    if (input.cancel) {
      if (!existingMove) throw new HttpError(400, 'That move is not on this site.')
      canceledToStopId = existingMove.to_stop_id
      db.prepare('DELETE FROM crew_moves WHERE id = ?').run(existingMove.id)
      // Join-at-dest-start becomes a starter seat; remove them from dest so cancel is not a conflict.
      if (canceledToStopId) {
        const destSeats = crewFor(db, canceledToStopId)
          .filter((row) => row.operator_id !== seat.operator_id)
          .map((row) => ({
            operatorId: row.operator_id,
            machineId: row.machine_id,
            joinAt: row.join_at,
            releaseAt: row.release_at,
          }))
        writeStopCrew(db, canceledToStopId, destSeats)
      }
      notice = 'The site move is canceled.'
    } else {
      const when = parseMoveTime(input.at)
      const toStop = mustStop(db, input.toStopId)
      if (toStop.day_id !== stop.day_id || toStop.workflow !== stop.workflow) {
        throw new HttpError(400, 'Pick a site on this plan.')
      }
      if (toStop.id === stop.id) throw new HttpError(400, 'Pick a different site.')
      if (workBegun(toStop)) throw new HttpError(400, 'Work has already begun on that site.')
      // Allow retiming an existing leave at the current end even when wall end equals that leave.
      const latest = Math.max(stop.window_end, existingMove?.at_minute ?? stop.window_end)
      if (!(stop.window_start < when && when <= latest)) {
        throw new HttpError(400, 'Pick a time during this site, or at its end.')
      }
      db.prepare('DELETE FROM crew_moves WHERE day_id = ? AND workflow = ? AND operator_id = ? AND from_stop_id = ?').run(
        stop.day_id, stop.workflow, seat.operator_id, stop.id,
      )
      db.prepare(`INSERT INTO crew_moves (id, day_id, workflow, operator_id, from_stop_id, to_stop_id, at_minute, machine_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        randomUUID(), stop.day_id, stop.workflow, seat.operator_id, stop.id, toStop.id, when, seat.machine_id,
      )
      notice = `Move to ${siteName(db, toStop.site_id)} at ${labelTime(when)}.`
    }
    applyTeamCrew(db, stop.day_id, stop.workflow)
    if (!input.cancel) {
      const when = parseMoveTime(input.at)
      recalcStopAfterCrewChange(db, stop.id, when, { stepDuration })
      if (input.toStopId) recalcStopAfterCrewChange(db, input.toStopId, when, { stepDuration })
    }
    retimeWorkflow(db, stop.day_id, stop.workflow)
    if (!input.cancel) afterStopShortened(db, stop.day_id, stop.workflow, stop.id, previousEnd)
    syncIncompleteStatus(db, stop.id)
    if (!input.cancel && input.toStopId) syncIncompleteStatus(db, input.toStopId)
    if (canceledToStopId) syncIncompleteStatus(db, canceledToStopId)
    const message = conflictMessage(db, stop.day_id, stop.workflow)
    if (message) throw new HttpError(400, message)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  if (notice && day.trigger_result === 'go') await notifyOperator(db, day, seat.operator_id, 'switch', notice)
  return getPlan(db, day.work_date, day.shift)
}

export function setTeamCrew(db, date, shift, workflowId, teamNo, input) {
  const workflow = workflowById(workflowId)
  if (!workflow) throw new HttpError(400, 'Unknown workflow.')
  const day = ensureDay(db, date, shift)
  const team = teamOf(teamNo)
  const operatorIds = [...new Set(input.operatorIds || [])]
  const settings = getSettings(db)
  const machines = { ...(input.machines || {}) }
  if (!settings.machineAssignment) {
    for (const operatorId of operatorIds) machines[operatorId] = null
  }
  for (const operatorId of operatorIds) {
    const operator = db.prepare('SELECT id FROM operators WHERE id = ? AND active = 1').get(operatorId)
    if (!operator) throw new HttpError(400, 'That operator is not on the crew list.')
    if (machines[operatorId]) assertMachineFits(db, machines[operatorId], workflow.id)
  }
  db.exec('BEGIN')
  try {
    ensureTeam(db, day.id, workflow.id, team)
    assertStartingCrewFree(db, day.id, workflow.id, team, operatorIds)
    writeTeamCrew(db, day.id, workflow.id, team, operatorIds.map((operatorId) => ({ operatorId, machineId: machines[operatorId] || null })))
    for (const stop of stopsOnTeam(db, day.id, workflow.id, team)) {
      if (workBegun(stop)) continue
      writeStopCrew(db, stop.id, operatorIds.map((operatorId) => ({
        operatorId,
        machineId: machines[operatorId] || null,
        joinAt: null,
        releaseAt: null,
      })))
    }
    applyTeamCrew(db, day.id, workflow.id)
    retimeWorkflow(db, day.id, workflow.id)
    assertNotOnAnotherPlan(db, day.id, workflow.id, operatorIds)
    const message = conflictMessage(db, day.id, workflow.id)
    if (message) throw new HttpError(400, message)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getPlan(db, day.work_date, day.shift)
}

export function copyWorkflowFromDate(db, date, shift, workflowId, fromDate) {
  const workflow = workflowById(workflowId)
  if (!workflow) throw new HttpError(400, 'Unknown workflow.')
  shift = shiftOf(shift)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fromDate || '')) throw new HttpError(400, 'Pick a date.')
  const source = findDay(db, fromDate, shift)
  const sourceStops = source ? stopsFor(db, source.id, workflow.id) : []
  if (!sourceStops.length) throw new HttpError(400, `That date has no ${workflow.label.toLowerCase()} stops.`)
  const day = ensureDay(db, date, shift)
  if (stopsFor(db, day.id, workflow.id).some(workBegun)) throw new HttpError(400, 'Work has already begun.')
  const current = stopsFor(db, day.id, workflow.id)
  db.exec('BEGIN')
  try {
    for (const stop of current) db.prepare('DELETE FROM crew WHERE stop_id = ?').run(stop.id)
    db.prepare('DELETE FROM stops WHERE day_id = ? AND workflow = ?').run(day.id, workflow.id)
    db.prepare('DELETE FROM plan_teams WHERE day_id = ? AND workflow = ?').run(day.id, workflow.id)
    db.prepare('DELETE FROM team_crew WHERE day_id = ? AND workflow = ?').run(day.id, workflow.id)
    db.prepare('DELETE FROM crew_switches WHERE day_id = ? AND workflow = ?').run(day.id, workflow.id)
    db.prepare('DELETE FROM crew_moves WHERE day_id = ? AND workflow = ?').run(day.id, workflow.id)
    const copiedIds = new Map()
    sourceStops.forEach((stop) => {
      const id = randomUUID()
      copiedIds.set(stop.id, id)
      const team = stop.team_no || 1
      ensureTeam(db, day.id, workflow.id, team)
      const base = stop.base_minutes != null ? stop.base_minutes : Math.max(0, stop.window_end - stop.window_start)
      db.prepare(`INSERT INTO stops
        (id, day_id, workflow, site_id, from_site_id, sort_order, team_no, window_start, window_end, release_at, base_minutes, status, travel_minutes, load_minutes, unload_minutes, driver_note, overrun_minutes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, ?, 0)`).run(
        id, day.id, stop.workflow, stop.site_id, stop.from_site_id, stop.sort_order, team, stop.window_start, stop.window_end, stop.release_at, base,
        stop.travel_minutes, stop.load_minutes, stop.unload_minutes, stop.driver_note,
      )
      for (const seat of crewFor(db, stop.id)) {
        db.prepare('INSERT INTO crew (id, stop_id, operator_id, machine_id, sort_order, join_at, release_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
          randomUUID(), id, seat.operator_id, seat.machine_id, seat.sort_order, seat.join_at, seat.release_at,
        )
      }
    })
    for (const move of movesFor(db, source.id, workflow.id)) {
      if (!copiedIds.has(move.from_stop_id) || !copiedIds.has(move.to_stop_id)) continue
      db.prepare(`INSERT INTO crew_moves (id, day_id, workflow, operator_id, from_stop_id, to_stop_id, at_minute, machine_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(
        randomUUID(), day.id, workflow.id, move.operator_id, copiedIds.get(move.from_stop_id), copiedIds.get(move.to_stop_id), move.at_minute, move.machine_id,
      )
    }
    for (const stop of sourceStops) {
      if (stop.return_of && copiedIds.has(stop.return_of)) {
        db.prepare('UPDATE stops SET return_of = ? WHERE id = ?').run(copiedIds.get(stop.return_of), copiedIds.get(stop.id))
      }
    }
    writePlanStart(db, day.id, workflow.id, sourceStops[0].window_start)
    copyCrewState(db, source.id, day.id, workflow.id)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getPlan(db, date, shift)
}

export function setNote(db, stopId, note) {
  mustStop(db, stopId)
  db.prepare('UPDATE stops SET driver_note = ? WHERE id = ?').run(String(note || '').slice(0, 280), stopId)
  return publicStop(db, mustStop(db, stopId))
}

export function runLong(db, stopId, minutes) {
  const extra = Number(minutes)
  if (!Number.isFinite(extra) || extra <= 0) throw new HttpError(400, 'Enter how many minutes it ran long.')
  const stop = mustStop(db, stopId)
  const originalEnd = stop.window_end
  const seats = crewFor(db, stop.id)
  const snapshot = stopsFor(db, stop.day_id).map((item) => ({ ...item }))
  db.exec('BEGIN')
  try {
    db.prepare('UPDATE stops SET window_end = ?, overrun_minutes = overrun_minutes + ? WHERE id = ?').run(originalEnd + extra, extra, stop.id)
    for (const later of stopsFor(db, stop.day_id)) {
      if (later.id === stop.id || later.window_start < originalEnd) continue
      const laterSeats = crewFor(db, later.id)
      const shares = laterSeats.some((seat) => seats.some((own) => own.operator_id === seat.operator_id || (own.machine_id && own.machine_id === seat.machine_id && own.machine_type !== 'sander')))
      if (!shares) continue
      db.prepare('UPDATE stops SET window_start = ?, window_end = ? WHERE id = ?').run(later.window_start + extra, later.window_end + extra, later.id)
    }
    const message = conflictMessage(db, stop.day_id, stop.workflow)
    if (message) throw new HttpError(400, message)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    for (const item of snapshot) {
      db.prepare('UPDATE stops SET window_start = ?, window_end = ?, overrun_minutes = ? WHERE id = ?').run(item.window_start, item.window_end, item.overrun_minutes, item.id)
    }
    throw error
  }
  return stopsFor(db, stop.day_id).map((item) => publicStop(db, item))
}

export async function switchSite(db, { stopId, operatorId, siteId, windowStart, reason }) {
  const stop = mustStop(db, stopId)
  const workflow = workflowById(stop.workflow)
  const site = db.prepare('SELECT * FROM sites WHERE id = ? AND active = 1').get(siteId)
  if (!site) throw new HttpError(400, 'Pick the next site.')
  if (site[TAG[stop.workflow]] === 'off') throw new HttpError(400, `${site.name} does not take ${workflow.label.toLowerCase()}.`)
  const start = parseTime(windowStart)
  if (start == null) throw new HttpError(400, 'Enter the new start time.')
  if (site.bylaw_earliest != null && start < site.bylaw_earliest) {
    throw new HttpError(400, `${site.name} cannot start before ${labelTime(site.bylaw_earliest)}.`)
  }
  const seats = crewFor(db, stop.id)
  const seat = seats.find((item) => item.operator_id === operatorId)
  if (!seat) throw new HttpError(400, 'That operator is not on this stop.')
  const duration = Math.max(30, stop.window_end - stop.window_start)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  db.exec('BEGIN')
  try {
    db.prepare('DELETE FROM crew WHERE id = ?').run(seat.id)
    const remaining = crewFor(db, stop.id)
    if (!remaining.length) {
      db.prepare(`UPDATE stops SET window_end = ?, status = 'done' WHERE id = ?`).run(Math.min(stop.window_end, start), stop.id)
    }
    const newId = randomUUID()
    db.prepare(`INSERT INTO stops
      (id, day_id, workflow, site_id, from_site_id, sort_order, team_no, window_start, window_end, status, overrun_minutes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'go', 0)`).run(
      newId, stop.day_id, stop.workflow, site.id, null,
      99, stop.team_no || 1, start, start + duration,
    )
    db.prepare('INSERT INTO crew (id, stop_id, operator_id, machine_id, sort_order) VALUES (?, ?, ?, ?, 1)').run(
      randomUUID(), newId, operatorId, seat.machine_id,
    )
    const message = conflictMessage(db, stop.day_id, stop.workflow)
    if (message) throw new HttpError(400, message)
    const text = `Go. ${workflow.label} at ${site.name}. Start ${labelTime(start)}. ${reason || 'Plan changed.'}`.replace(/\s+/g, ' ').trim()
    await notifyOperator(db, day, operatorId, 'switch', text)
    db.exec('COMMIT')
    return publicStop(db, mustStop(db, newId))
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

export function copyPrevious(db, date, shift = 'morning') {
  shift = shiftOf(shift)
  const previous = db.prepare('SELECT * FROM days WHERE shift = ? AND work_date < ? ORDER BY work_date DESC LIMIT 1').get(shift, date)
  if (!previous) throw new HttpError(400, 'There is no earlier plan to copy.')
  const existing = findDay(db, date, shift)
  if (existing && stopsFor(db, existing.id).length) throw new HttpError(400, 'This day already has a plan.')
  const day = ensureDay(db, date, shift)
  db.exec('BEGIN')
  try {
    const copiedIds = new Map()
    for (const stop of stopsFor(db, previous.id)) {
      const id = randomUUID()
      copiedIds.set(stop.id, id)
      const team = stop.team_no || 1
      ensureTeam(db, day.id, stop.workflow, team)
      db.prepare(`INSERT INTO stops
        (id, day_id, workflow, site_id, from_site_id, sort_order, team_no, window_start, window_end, release_at, status, travel_minutes, load_minutes, unload_minutes, overrun_minutes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'planned', ?, ?, ?, 0)`).run(
        id, day.id, stop.workflow, stop.site_id, stop.from_site_id, stop.sort_order, team, stop.window_start, stop.window_end, stop.release_at, stop.travel_minutes, stop.load_minutes, stop.unload_minutes,
      )
      for (const seat of crewFor(db, stop.id)) {
        db.prepare('INSERT INTO crew (id, stop_id, operator_id, machine_id, sort_order, release_at) VALUES (?, ?, ?, ?, ?, ?)').run(
          randomUUID(), id, seat.operator_id, seat.machine_id, seat.sort_order, seat.release_at,
        )
      }
    }
    for (const stop of stopsFor(db, previous.id)) {
      if (stop.return_of && copiedIds.has(stop.return_of)) {
        db.prepare('UPDATE stops SET return_of = ? WHERE id = ?').run(copiedIds.get(stop.return_of), copiedIds.get(stop.id))
      }
    }
    for (const workflow of ['pushing', 'sanding', 'hauling']) copyCrewState(db, previous.id, day.id, workflow)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getPlan(db, date, shift)
}

export async function pullTrigger(db, date, snowDisplay, shift = 'morning', decision) {
  const settings = getSettings(db)
  const choice = decision === 'no_go' ? 'no_go' : decision === 'go' ? 'go' : ''
  if (!choice) throw new HttpError(400, 'Choose go or no-go.')
  let inches = null
  if (snowDisplay != null && snowDisplay !== '') {
    inches = fromDisplay('snow', Number(snowDisplay), settings.units)
    if (inches == null || inches < 0) throw new HttpError(400, 'Enter a snow amount, or leave it blank.')
  }
  const day = ensureDay(db, date, shift)
  db.prepare('UPDATE days SET snow_inches = ?, trigger_at = ?, trigger_result = ? WHERE id = ?').run(
    inches, nowIso(), choice, day.id,
  )
  const operators = new Map()
  for (const stop of stopsFor(db, day.id)) {
    for (const seat of crewFor(db, stop.id)) operators.set(seat.operator_id, seat)
  }
  const messages = []
  if (choice === 'no_go') {
    const body = 'No-go. The shift is held.'
    for (const operatorId of operators.keys()) messages.push(...await notifyOperator(db, day, operatorId, 'hold', body))
    return { result: 'no_go', messages: messages.map(publicMessage) }
  }
  const ready = new Map()
  const holds = []
  for (const stop of stopsFor(db, day.id)) {
    const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(stop.site_id)
    const workflow = workflowById(stop.workflow)
    const held = site.bylaw_earliest != null && stop.window_start < site.bylaw_earliest
    const start = held ? site.bylaw_earliest : stop.window_start
    if (held) {
      const reason = `Noise bylaw: not before ${labelTime(site.bylaw_earliest)}. Updated slot ${labelTime(site.bylaw_earliest)}–${labelTime(stop.window_end)}.`
      db.prepare(`UPDATE stops SET status = 'hold', hold_reason = ?, released_start = ? WHERE id = ?`).run(reason, site.bylaw_earliest, stop.id)
      const body = `Hold. ${workflow.label} at ${site.name}. ${reason}`
      for (const seat of crewFor(db, stop.id)) holds.push({ operatorId: seat.operator_id, body })
    } else {
      db.prepare(`UPDATE stops SET status = 'go', hold_reason = '', released_start = ? WHERE id = ?`).run(stop.window_start, stop.id)
    }
    for (const seat of crewFor(db, stop.id)) {
      const current = ready.get(seat.operator_id)
      if (current == null || start < current) ready.set(seat.operator_id, start)
    }
  }
  for (const [operatorId, start] of ready) {
    messages.push(...await notifyOperator(db, day, operatorId, 'go', `It's a go. Get ready. Start ${labelTime(start)}.`))
  }
  for (const hold of holds) messages.push(...await notifyOperator(db, day, hold.operatorId, 'hold', hold.body))
  return { result: 'go', messages: messages.map(publicMessage) }
}

export async function stopDay(db, date, shift = 'morning') {
  shift = shiftOf(shift)
  const day = findDay(db, date, shift)
  if (!day) throw new HttpError(400, 'That day has no plan.')
  if (!day.trigger_result) throw new HttpError(400, 'Pull the trigger before stopping the day.')
  if (!day.stopped_at) {
    db.prepare('UPDATE days SET stopped_at = ? WHERE id = ?').run(nowIso(), day.id)
    const operators = new Set()
    for (const stop of stopsFor(db, day.id)) {
      for (const seat of crewFor(db, stop.id)) operators.add(seat.operator_id)
    }
    for (const operatorId of operators) await notifyOperator(db, day, operatorId, 'stop', 'Stop. The day is stopped.')
  }
  return getPlan(db, date, shift)
}

async function notifyOperator(db, day, operatorId, kind, body) {
  const user = db.prepare('SELECT * FROM users WHERE operator_id = ?').get(operatorId)
  const rows = []
  const payload = { title: 'Kakwa dispatch', body, url: './#/operator' }
  if (kind === 'move') payload.tag = 'kakwa-move'
  for (const channel of ['sms', 'push']) {
    const id = randomUUID()
    const simulated = channel === 'sms' ? 1 : 0
    db.prepare(`INSERT INTO messages
      (id, day_id, user_id, operator_id, channel, kind, body, simulated, delivered, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`).run(id, day?.id || null, user?.id || null, operatorId, channel, kind, body, simulated, nowIso())
    rows.push(db.prepare('SELECT * FROM messages WHERE id = ?').get(id))
  }
  const push = rows.find((row) => row.channel === 'push')
  if (push && await deliverPush(db, user?.id, payload)) {
    db.prepare('UPDATE messages SET delivered = 1 WHERE id = ?').run(push.id)
    push.delivered = 1
  }
  return rows
}

async function deliverPush(db, userId, payload) {
  if (!userId) return false
  const subscriptions = db.prepare('SELECT * FROM push_subscriptions WHERE user_id = ?').all(userId)
  if (!subscriptions.length) return false
  if (process.env.KAKWA_PUSH_SINK === '1') return true
  const rows = db.prepare('SELECT `key`, `value` FROM settings').all()
  const raw = Object.fromEntries(rows.map((row) => [row.key, row.value]))
  if (!raw.vapid_public || !raw.vapid_private) return false
  webpush.setVapidDetails('mailto:dispatch@kakwa.example', raw.vapid_public, raw.vapid_private)
  let delivered = false
  for (const subscription of subscriptions) {
    let keys = {}
    try {
      keys = JSON.parse(subscription.keys_json)
    } catch {
      keys = {}
    }
    try {
      await webpush.sendNotification({ endpoint: subscription.endpoint, keys }, JSON.stringify(payload))
      delivered = true
    } catch (error) {
      if (error.statusCode === 404 || error.statusCode === 410) {
        db.prepare('DELETE FROM push_subscriptions WHERE id = ?').run(subscription.id)
      }
    }
  }
  return delivered
}

function publicMessage(row) {
  return {
    id: row.id,
    channel: row.channel,
    kind: row.kind,
    body: row.body,
    simulated: row.simulated === 1 || row.simulated === true,
    delivered: row.delivered === 1 || row.delivered === true,
    createdAt: row.created_at,
    operatorId: row.operator_id,
  }
}

export function listMessages(db, date, shift = 'morning') {
  const day = findDay(db, date, shift)
  if (!day) return []
  return db.prepare('SELECT * FROM messages WHERE day_id = ? ORDER BY created_at').all(day.id).map(publicMessage)
}

function maybeJobEdge(db, day, operator, kind, body) {
  if (getSettings(db).jobEdgeNotify !== 'notify') return []
  return notifyOperator(db, day, operator.id, kind, body)
}

function moveBody(db, day, operatorId, stop) {
  const rows = operatorStops(db, day.id, operatorId)
  const index = rows.findIndex((item) => item.id === stop.id)
  const next = rows.slice(index + 1).find((item) => !item.ended_at)
  const here = siteName(db, stop.site_id)
  if (!next) return `Job ended at ${here}. That is the list.`
  const arrival = operatorArrival(db, next, operatorId)
  const name = siteName(db, next.site_id)
  const when = labelTime(arrival)
  if (arrival > next.window_start) return `Move to ${name}. Join team ${next.team_no || 1} at ${when}.`
  return `Move to ${name}. Start ${when}.`
}

export async function clock(db, { stopId, operatorId, edge }) {
  const stop = mustStop(db, stopId)
  const seat = crewFor(db, stop.id).find((item) => item.operator_id === operatorId)
  if (!seat) throw new HttpError(403, 'This stop is not on your list.')
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  let ticket = db.prepare('SELECT * FROM tickets WHERE day_id = ? AND site_id = ? AND workflow = ?').get(day.id, stop.site_id, stop.workflow)
  if (!ticket) {
    const id = randomUUID()
    db.prepare(`INSERT INTO tickets (id, day_id, site_id, workflow, stop_id, work_done, loads)
      VALUES (?, ?, ?, ?, ?, ?, 0)`).run(id, day.id, stop.site_id, stop.workflow, stop.id, workflowById(stop.workflow).label)
    ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id)
  }
  const order = ['clock_in', 'clock_out', 'clock_in_2', 'clock_out_2']
  const column = { in: 'clock_in', out: 'clock_out', in2: 'clock_in_2', out2: 'clock_out_2' }[edge]
  if (!column) throw new HttpError(400, 'Unknown clock action.')
  const index = order.indexOf(column)
  if (ticket[column]) return publicTicket(db, ticket)
  if (day.stopped_at && (column === 'clock_in' || column === 'clock_in_2')) throw new HttpError(400, 'The day is stopped.')
  if (index > 0 && !ticket[order[index - 1]]) throw new HttpError(400, 'Clock the earlier time first.')
  const stamp = nowIso()
  db.prepare(`UPDATE tickets SET ${column} = ? WHERE id = ?`).run(stamp, ticket.id)
  if (column === 'clock_out' || column === 'clock_out_2') {
    db.prepare(`UPDATE stops SET status = 'done' WHERE id = ?`).run(stop.id)
    const operator = db.prepare('SELECT * FROM operators WHERE id = ?').get(operatorId)
    await maybeJobEdge(db, day, operator, 'job_end', moveBody(db, day, operatorId, stop))
  }
  return publicTicket(db, db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id))
}

function dayForMeter(db, { stopId, date, shift, operatorId }) {
  if (stopId) {
    const stop = mustStop(db, stopId)
    if (operatorId) seatFor(db, stop.id, operatorId)
    return db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  }
  const day = findDay(db, date, shiftOf(shift))
  if (!day) throw new HttpError(400, 'That day has no plan.')
  return day
}

export async function startMeter(db, { stopId, date, shift, operatorId, machineId, readings, weather, temperature, note, conditions, weatherTemp, weatherNote }) {
  const day = dayForMeter(db, { stopId, date, shift, operatorId })
  if (day.trigger_result !== 'go') throw new HttpError(400, 'The day has not started.')
  if (day.stopped_at) throw new HttpError(400, 'The day is stopped.')
  const machine = db.prepare('SELECT * FROM machines WHERE id = ? AND active = 1').get(machineId)
  if (!machine) throw new HttpError(400, 'Pick a machine.')
  const owned = db.prepare(`SELECT crew.id FROM crew
    JOIN stops ON stops.id = crew.stop_id
    WHERE stops.day_id = ? AND crew.operator_id = ? AND crew.machine_id = ?`).get(day.id, operatorId, machine.id)
  const saved = db.prepare('SELECT * FROM operator_shifts WHERE day_id = ? AND operator_id = ?').get(day.id, operatorId)
  if (!owned && saved?.machine_id && saved.machine_id !== machine.id) {
    throw new HttpError(400, 'Use the machine swap to change machines mid-shift.')
  }
  const open = db.prepare(`SELECT * FROM meter_stints WHERE day_id = ? AND operator_id = ? AND end_reading IS NULL`).get(day.id, operatorId)
  if (open) throw new HttpError(400, 'Finish the open meter reading first.')
  const weatherInput = weather || { temperature, note, conditions, weatherTemp, weatherNote, temp: temperature }
  const parsedWeather = readWeather(weatherInput)
  saveWeather(db, day.id, parsedWeather)
  const tracks = machine.track_hours === 1 || machine.track_km === 1
  const created = []
  if (tracks) {
    for (const meter of ['hours', 'km']) {
      const flag = meter === 'hours' ? machine.track_hours : machine.track_km
      if (flag == null) throw new HttpError(400, `${meter === 'hours' ? 'Hour' : 'Kilometre'} tracking for ${machine.code} is not confirmed.`)
      if (flag !== 1) continue
      const reading = Number(readings?.[meter])
      const last = meter === 'hours' ? machine.last_hours : machine.last_km
      if (!Number.isFinite(reading)) throw new HttpError(400, `Enter the starting ${meter === 'hours' ? 'hour' : 'kilometre'} reading.`)
      if (last != null && reading < last) throw new HttpError(400, `That reading is below the last meter (${last}).`)
      db.prepare(`INSERT INTO meter_stints
        (id, day_id, ticket_id, machine_id, operator_id, meter, start_reading, started_at)
        VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`).run(randomUUID(), day.id, machine.id, operatorId, meter, reading, nowIso())
      created.push(meter)
    }
    if (!created.length) throw new HttpError(400, `${machine.code} has no confirmed meter to record.`)
  }
  saveShift(db, day.id, operatorId, { machineId: machine.id, shiftStarted: true, shiftReady: true })
  for (const seat of db.prepare(`SELECT crew.id, stops.workflow FROM crew
    JOIN stops ON stops.id = crew.stop_id
    WHERE stops.day_id = ? AND crew.operator_id = ? AND (crew.machine_id IS NULL OR crew.machine_id = ?)`).all(day.id, operatorId, machine.id)) {
    if (MACHINE_TYPE[seat.workflow] === machine.type) {
      db.prepare('UPDATE crew SET machine_id = ? WHERE id = ?').run(machine.id, seat.id)
    }
  }
  return operatorPlan(db, operatorId, day.work_date, day.shift)
}

export function endMeter(db, { stopId, date, shift, operatorId, machineId, readings }) {
  const day = dayForMeter(db, { stopId, date, shift, operatorId })
  const machine = db.prepare('SELECT * FROM machines WHERE id = ?').get(machineId)
  if (!machine) throw new HttpError(400, 'Pick a machine.')
  const open = db.prepare(`SELECT * FROM meter_stints WHERE day_id = ? AND machine_id = ? AND operator_id = ? AND end_reading IS NULL`).all(day.id, machineId, operatorId)
  if (!open.length) {
    const any = db.prepare(`SELECT * FROM meter_stints WHERE operator_id = ? AND machine_id = ? AND end_reading IS NULL`).all(operatorId, machineId)
    if (!any.length) throw new HttpError(400, 'There is no open reading on that machine.')
    for (const stint of any) {
      const reading = Number(readings?.[stint.meter])
      if (!Number.isFinite(reading)) throw new HttpError(400, `Enter the ending ${stint.meter === 'hours' ? 'hour' : 'kilometre'} reading.`)
      if (reading < stint.start_reading) throw new HttpError(400, 'That reading is below the starting reading.')
      db.prepare('UPDATE meter_stints SET end_reading = ?, ended_at = ?, day_id = COALESCE(day_id, ?) WHERE id = ?').run(reading, nowIso(), day.id, stint.id)
      db.prepare(`UPDATE machines SET ${stint.meter === 'hours' ? 'last_hours' : 'last_km'} = ? WHERE id = ?`).run(reading, machine.id)
    }
    return operatorPlan(db, operatorId, day.work_date, day.shift)
  }
  for (const stint of open) {
    const reading = Number(readings?.[stint.meter])
    if (!Number.isFinite(reading)) throw new HttpError(400, `Enter the ending ${stint.meter === 'hours' ? 'hour' : 'kilometre'} reading.`)
    if (reading < stint.start_reading) throw new HttpError(400, 'That reading is below the starting reading.')
    db.prepare('UPDATE meter_stints SET end_reading = ?, ended_at = ? WHERE id = ?').run(reading, nowIso(), stint.id)
    db.prepare(`UPDATE machines SET ${stint.meter === 'hours' ? 'last_hours' : 'last_km'} = ? WHERE id = ?`).run(reading, machine.id)
  }
  return operatorPlan(db, operatorId, day.work_date, day.shift)
}

export function breakdown(db, { stopId, operatorId, toMachineId, ending, starting, note, siteComment }) {
  const stop = mustStop(db, stopId)
  const seat = crewFor(db, stop.id).find((item) => item.operator_id === operatorId)
  if (!seat?.machine_id) throw new HttpError(400, 'Get into a machine before swapping.')
  const from = db.prepare('SELECT * FROM machines WHERE id = ?').get(seat.machine_id)
  const to = db.prepare('SELECT * FROM machines WHERE id = ? AND active = 1').get(toMachineId)
  if (!to || to.id === from.id) throw new HttpError(400, 'Pick a different machine.')
  if (to.type !== from.type) throw new HttpError(400, 'Swap to the same kind of machine.')
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  const window = { start: stop.window_start, end: stop.window_end, release: null }
  const others = stopsFor(db, day.id).filter((item) => item.id !== stop.id)
  const blocked = to.type === 'sander' ? null : others.find((item) => seatBlocked(item, window, (candidate) => crewFor(db, candidate.id).some((crewSeat) => crewSeat.machine_id === to.id)))
  if (blocked) throw new HttpError(400, `${to.code} is already on ${siteName(db, blocked.site_id)} in that window.`)
  db.exec('BEGIN')
  try {
    const open = db.prepare(`SELECT * FROM meter_stints WHERE day_id = ? AND machine_id = ? AND operator_id = ? AND end_reading IS NULL`).all(day.id, from.id, operatorId)
    for (const stint of open) {
      const reading = Number(ending?.[stint.meter])
      if (!Number.isFinite(reading)) throw new HttpError(400, `Enter the ending ${stint.meter === 'hours' ? 'hour' : 'kilometre'} reading for ${from.code}.`)
      if (reading < stint.start_reading) throw new HttpError(400, 'That reading is below the starting reading.')
      db.prepare('UPDATE meter_stints SET end_reading = ?, ended_at = ? WHERE id = ?').run(reading, nowIso(), stint.id)
      db.prepare(`UPDATE machines SET ${stint.meter === 'hours' ? 'last_hours' : 'last_km'} = ? WHERE id = ?`).run(reading, from.id)
    }
    db.prepare(`UPDATE crew SET machine_id = ?
      WHERE operator_id = ? AND machine_id = ? AND stop_id IN (
        SELECT id FROM stops WHERE day_id = ?
      )`).run(to.id, operatorId, from.id, day.id)
    saveShift(db, day.id, operatorId, { machineId: to.id, shiftReady: true })
    const written = String(siteComment || '').trim()
    const text = `Machine swap. ${seat.operator_label} moved from ${from.code} to ${to.code}. ${note || ''} ${written}`.replace(/\s+/g, ' ').trim()
    db.prepare('UPDATE stops SET driver_note = ? WHERE id = ?').run(text.slice(0, 280), stop.id)
    for (const meter of ['hours', 'km']) {
      const flag = meter === 'hours' ? to.track_hours : to.track_km
      if (flag !== 1) continue
      const reading = Number(starting?.[meter])
      const last = meter === 'hours' ? to.last_hours : to.last_km
      if (!Number.isFinite(reading)) throw new HttpError(400, `Enter the starting ${meter === 'hours' ? 'hour' : 'kilometre'} reading for ${to.code}.`)
      if (last != null && reading < last) throw new HttpError(400, `That reading is below the last meter (${last}).`)
      db.prepare(`INSERT INTO meter_stints
        (id, day_id, ticket_id, machine_id, operator_id, meter, start_reading, started_at)
        VALUES (?, ?, NULL, ?, ?, ?, ?, ?)`).run(randomUUID(), day.id, to.id, operatorId, meter, reading, nowIso())
    }
    const body = `${text} Simulated notice for the dispatcher. Not sent to a phone.`
    for (const dispatcher of db.prepare(`SELECT * FROM users WHERE role = 'dispatcher' AND active = 1`).all()) {
      db.prepare(`INSERT INTO messages
        (id, day_id, user_id, operator_id, channel, kind, body, simulated, delivered, created_at)
        VALUES (?, ?, ?, ?, 'push', 'switch', ?, 1, 0, ?)`).run(randomUUID(), day.id, dispatcher.id, operatorId, body, nowIso())
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return publicStop(db, mustStop(db, stopId))
}

export function setWeather(db, date, note, shift = 'morning', temperature) {
  const day = ensureDay(db, date, shift)
  if (temperature !== undefined && temperature !== null && temperature !== '') {
    const parsed = readWeather({ temperature, note })
    saveWeather(db, day.id, parsed)
  } else if (note !== undefined) {
    db.prepare('UPDATE days SET weather_note = ? WHERE id = ?').run(String(note || '').slice(0, 280), day.id)
  }
  return getPlan(db, date, shift).day
}

export async function setSand(db, { stopId, operatorId, yards }) {
  const stop = mustStop(db, stopId)
  if (!crewFor(db, stop.id).some((seat) => seat.operator_id === operatorId)) throw new HttpError(403, 'This stop is not on your list.')
  if (!SAND_STEPS_YARDS.includes(Number(yards))) throw new HttpError(400, 'Pick a sand volume from the list.')
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  let ticket = db.prepare('SELECT * FROM tickets WHERE day_id = ? AND site_id = ? AND workflow = ?').get(day.id, stop.site_id, stop.workflow)
  if (!ticket) {
    await clock(db, { stopId, operatorId, edge: 'in' })
    ticket = db.prepare('SELECT * FROM tickets WHERE day_id = ? AND site_id = ? AND workflow = ?').get(day.id, stop.site_id, stop.workflow)
  }
  db.prepare('UPDATE tickets SET sand_yards = ? WHERE id = ?').run(Number(yards), ticket.id)
  return publicTicket(db, db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id))
}

export async function addLoad(db, { stopId, operatorId }) {
  const stop = mustStop(db, stopId)
  if (stop.workflow !== 'hauling') throw new HttpError(400, 'Loads are counted on hauling stops.')
  if (!crewFor(db, stop.id).some((seat) => seat.operator_id === operatorId)) throw new HttpError(403, 'This stop is not on your list.')
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  let ticket = db.prepare('SELECT * FROM tickets WHERE day_id = ? AND site_id = ? AND workflow = ?').get(day.id, stop.site_id, stop.workflow)
  if (!ticket) {
    await clock(db, { stopId, operatorId, edge: 'in' })
    ticket = db.prepare('SELECT * FROM tickets WHERE day_id = ? AND site_id = ? AND workflow = ?').get(day.id, stop.site_id, stop.workflow)
  }
  db.prepare('UPDATE tickets SET loads = loads + 1 WHERE id = ?').run(ticket.id)
  db.prepare('UPDATE stops SET loads = COALESCE(loads, 0) + 1 WHERE id = ?').run(stop.id)
  return publicTicket(db, db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id))
}

export function setPreference(db, operatorId, value) {
  const mode = value === true || value === 1 ? 'notify' : 'silent'
  putSetting(db, 'job_edge_notify', mode)
  return { id: operatorId, jobEdgeNotify: mode }
}

export function listTickets(db, date, shift = 'morning') {
  const day = findDay(db, date, shift)
  if (!day) return []
  return db.prepare('SELECT * FROM tickets WHERE day_id = ? ORDER BY clock_in').all(day.id).map((ticket) => publicTicket(db, ticket))
}

function intervalHours(db, stopId) {
  const rows = db.prepare('SELECT started_at, ended_at FROM site_intervals WHERE stop_id = ?').all(stopId)
  if (!rows.length) return null
  return rows.reduce((total, row) => total + hoursBetween(row.started_at, row.ended_at || nowIso()), 0)
}

export function publicTicket(db, ticket) {
  const settings = getSettings(db)
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(ticket.site_id)
  const client = clientFor(db, site)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(ticket.day_id)
  const crew = db.prepare(`SELECT operators.id AS operator_id, operators.label AS operator_label, machines.code AS machine_code
    FROM crew
    JOIN operators ON operators.id = crew.operator_id
    LEFT JOIN machines ON machines.id = crew.machine_id
    WHERE crew.stop_id = ?
    ORDER BY crew.sort_order`).all(ticket.stop_id)
  const operatorIds = crew.map((seat) => seat.operator_id)
  const ticketStints = db.prepare(`SELECT meter_stints.*, machines.code FROM meter_stints
    JOIN machines ON machines.id = meter_stints.machine_id WHERE ticket_id = ?`).all(ticket.id)
  const dayStints = operatorIds.length
    ? db.prepare(`SELECT meter_stints.*, machines.code FROM meter_stints
      JOIN machines ON machines.id = meter_stints.machine_id
      WHERE meter_stints.day_id = ? AND meter_stints.operator_id IN (${operatorIds.map(() => '?').join(',')})`).all(day.id, ...operatorIds)
    : []
  const stints = [...ticketStints, ...dayStints]
  const seen = new Set()
  const meters = []
  for (const stint of stints) {
    const key = `${stint.id}`
    if (seen.has(key)) continue
    seen.add(key)
    meters.push({
      machine: stint.code,
      meter: stint.meter,
      start: stint.start_reading,
      end: stint.end_reading,
      usage: stint.end_reading == null ? null : Math.round((stint.end_reading - stint.start_reading) * 100) / 100,
    })
  }
  const fromIntervals = ticket.stop_id ? intervalHours(db, ticket.stop_id) : null
  const hours = fromIntervals == null
    ? hoursBetween(ticket.clock_in, ticket.clock_out) + hoursBetween(ticket.clock_in_2, ticket.clock_out_2)
    : Math.round(fromIntervals * 100) / 100
  const flatPush = ticket.workflow === 'pushing' && client?.billing === 'flat'
  return {
    id: ticket.id,
    occurrenceId: `${day.work_date}:${site?.id || ''}:${ticket.workflow}`,
    billableOccurrences: flatPush ? 1 : 0,
    billingNote: flatPush
      ? 'One billable occurrence for this site today, however many loaders worked it.'
      : client?.billing === 'hourly'
        ? 'Hourly client. Hours are the record. This is not a flat-rate occurrence.'
        : 'This visit is recorded. It is not a second flat-rate occurrence.',
    date: day.work_date,
    clientName: client?.name || site?.name || '',
    siteName: site?.name || '',
    workflow: ticket.workflow,
    clockIn: ticket.clock_in,
    clockOut: ticket.clock_out,
    clockIn2: ticket.clock_in_2,
    clockOut2: ticket.clock_out_2,
    clockInLabel: labelClock(ticket.clock_in),
    clockIn2Label: labelClock(ticket.clock_in_2),
    hours,
    operators: crew.map((seat) => seat.operator_label).filter(Boolean),
    machines: crew.map((seat) => seat.machine_code).filter(Boolean),
    sand: ticket.sand_yards == null ? '' : formatMeasure('sand', ticket.sand_yards, settings.units),
    sandYards: ticket.sand_yards,
    loads: ticket.loads || 0,
    weather: weatherLabel(day),
    weatherTemp: day.weather_temp == null ? null : Number(day.weather_temp),
    weatherNote: day.weather_note || '',
    notes: ticket.notes || '',
    workDone: ticket.work_done || '',
    meters,
  }
}

export function dispatcherCsv(db, date, shift = 'morning') {
  const tickets = date ? listTickets(db, date, shift) : allTickets(db)
  const header = ['occurrence_id', 'billable_occurrences', 'client', 'site', 'date', 'workflow', 'clock_in', 'clock_out', 'clock_in_2', 'clock_out_2', 'hours', 'operators', 'machines', 'meter_readings', 'usage', 'sand_volume', 'loads', 'weather', 'notes']
  const rows = tickets.map((ticket) => [
    ticket.occurrenceId,
    ticket.billableOccurrences,
    ticket.clientName,
    ticket.siteName,
    ticket.date,
    ticket.workflow,
    ticket.clockIn || '',
    ticket.clockOut || '',
    ticket.clockIn2 || '',
    ticket.clockOut2 || '',
    ticket.hours,
    ticket.operators.join('; '),
    ticket.machines.join('; '),
    ticket.meters.map((meter) => `${meter.machine} ${meter.meter} ${meter.start} to ${meter.end ?? ''}`).join('; '),
    ticket.meters.map((meter) => `${meter.machine} ${meter.meter} ${meter.usage ?? ''}`).join('; '),
    ticket.sand,
    ticket.loads,
    ticket.weather,
    ticket.notes,
  ])
  return toCsv(header, rows)
}

export function clientCsv(db, clientId) {
  const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId)
  if (!client) throw new HttpError(404, 'That client was not found.')
  const tickets = allTickets(db).filter((ticket) => ticket.clientName === client.name)
  const header = ['site', 'date', 'clock_in', 'clock_out', 'clock_in_2', 'clock_out_2', 'hours', 'sand_volume', 'loads']
  const rows = tickets.map((ticket) => [
    ticket.siteName, ticket.date, ticket.clockIn || '', ticket.clockOut || '', ticket.clockIn2 || '', ticket.clockOut2 || '', ticket.hours, ticket.sand, ticket.loads,
  ])
  return toCsv(header, rows)
}

function allTickets(db) {
  return db.prepare('SELECT * FROM tickets ORDER BY clock_in').all().map((ticket) => publicTicket(db, ticket))
}

function toCsv(header, rows) {
  return [header, ...rows].map((row) => row.map(csvCell).join(',')).join('\n') + '\n'
}

function csvCell(value) {
  const text = value == null ? '' : String(value)
  if (/[",\n]/.test(text)) return `"${text.replaceAll('"', '""')}"`
  return text
}

export function mustStop(db, id) {
  const stop = db.prepare('SELECT * FROM stops WHERE id = ?').get(id)
  if (!stop) throw new HttpError(404, 'That stop is not on the plan.')
  return stop
}

export function operatorPlan(db, operatorId, date, shift = 'morning') {
  shift = shiftOf(shift)
  const plan = getPlan(db, date, shift)
  const day = findDay(db, date, shift)
  const mine = plan.stops.filter((stop) => stop.crew.some((seat) => seat.operatorId === operatorId)).map((stop) => {
    const join = joinedTeam(db, day, stop, operatorId)
    const seat = stop.crew.find((item) => item.operatorId === operatorId)
    const open = day ? openInterval(db, stop.id, operatorId) : null
    const intervals = day
      ? db.prepare('SELECT started_at, ended_at FROM site_intervals WHERE stop_id = ? AND operator_id = ? ORDER BY started_at').all(stop.id, operatorId)
      : []
    const firstStart = open?.started_at || intervals[0]?.started_at || ''
    const lastEnd = open ? '' : (intervals.filter((item) => item.ended_at).at(-1)?.ended_at || '')
    const clockedIn = Boolean(open)
    return {
      ...stop,
      endedAt: '',
      expectedStart: join ? formatTime(join.at_minute) : stop.windowStart,
      joinTeam: join ? join.to_team : '',
      started: intervals.length > 0 || clockedIn,
      clockedIn,
      clockInLabel: labelClock(firstStart),
      startedLabel: labelClock(firstStart),
      endedLabel: labelClock(lastEnd),
      intervals: intervals.map((item) => ({
        startedAt: item.started_at,
        endedAt: item.ended_at || '',
        startedLabel: labelClock(item.started_at),
        endedLabel: labelClock(item.ended_at),
      })),
      crew: stop.crew.map((item) => {
        if (item.operatorId === operatorId) {
          return { ...item, closedAt: clockedIn ? '' : (item.closedAt || lastEnd || '') }
        }
        const peerOpen = openInterval(db, stop.id, item.operatorId)
        return { ...item, closedAt: peerOpen ? '' : (item.closedAt || '') }
      }),
    }
  })
  const origin = shiftOrigin(mine.map((stop) => parseTime(stop.expectedStart) ?? parseTime(stop.windowStart)))
  mine.sort((a, b) => shiftMinute(parseTime(a.expectedStart) ?? parseTime(a.windowStart), origin) - shiftMinute(parseTime(b.expectedStart) ?? parseTime(b.windowStart), origin))
  const operator = db.prepare('SELECT * FROM operators WHERE id = ?').get(operatorId)
  const machineChoices = day && day.trigger_result === 'go' && !day.stopped_at ? openMachines(db, day.id, operatorId, mine) : []
  const shiftStep = describeShift(db, operatorId, day)
  noteFinish(db, day, operatorId, shiftStep)
  const boundaries = day ? operatorBoundaries(db, day, operatorId) : []
  const moveOn = moveTarget(db, day, operatorId, shiftStep)
  const leave = moveOn && boundaries.find((item) => item.stopId === moveOn.stopId && item.kind === 'leave')
  if (leave) {
    moveOn.epoch = leave.epoch
    moveOn.iso = leave.iso
    moveOn.text = leave.text
  }
  return {
    ...plan,
    stops: mine,
    needsMachine: machineChoices.length > 0,
    machineChoices,
    moveOn,
    boundaries,
    overdue: null,
    shiftStep,
    operator: {
      id: operator.id,
      label: operator.label,
      notifyJobEdges: operator.notify_job_edges == null ? null : operator.notify_job_edges === 1,
      phone: operator.phone,
    },
  }
}

function openMachines(db, dayId, operatorId, stops) {
  const types = [...new Set(stops.flatMap((stop) => stop.crew
    .filter((seat) => seat.operatorId === operatorId && !seat.machineId)
    .map(() => MACHINE_TYPE[stop.workflow])
    .filter(Boolean)))]
  if (!types.length) return []
  const taken = new Set(db.prepare(`SELECT crew.machine_id FROM crew
    JOIN stops ON stops.id = crew.stop_id
    WHERE stops.day_id = ? AND crew.machine_id IS NOT NULL AND crew.operator_id <> ?`).all(dayId, operatorId).map((row) => row.machine_id))
  return types.map((type) => ({
    type,
    label: { loader: 'Loader', sander: 'Sander', haul_truck: 'Haul truck' }[type] || 'Machine',
    machines: db.prepare('SELECT id, code FROM machines WHERE active = 1 AND type = ? ORDER BY code').all(type)
      .filter((machine) => !taken.has(machine.id))
      .map((machine) => ({ id: machine.id, code: machine.code })),
  }))
}

export function claimMachine(db, { date, shift, operatorId, machineId }) {
  shift = shiftOf(shift)
  const day = findDay(db, date, shift)
  if (!day?.trigger_result) throw new HttpError(400, 'The day has not started.')
  if (day.stopped_at) throw new HttpError(400, 'The day is stopped.')
  const machine = db.prepare('SELECT * FROM machines WHERE id = ? AND active = 1').get(machineId)
  if (!machine) throw new HttpError(400, 'Pick a machine.')
  const taken = db.prepare(`SELECT operators.label FROM crew
    JOIN stops ON stops.id = crew.stop_id
    JOIN operators ON operators.id = crew.operator_id
    WHERE stops.day_id = ? AND crew.machine_id = ? AND crew.operator_id <> ?`).get(day.id, machine.id, operatorId)
  if (taken) throw new HttpError(400, `${machine.code} is already assigned.`)
  const owned = db.prepare(`SELECT crew.id FROM crew
    JOIN stops ON stops.id = crew.stop_id
    WHERE stops.day_id = ? AND crew.operator_id = ? AND crew.machine_id = ?`).get(day.id, operatorId, machine.id)
  if (owned) {
    saveShift(db, day.id, operatorId, { machineId: machine.id, shiftStarted: true })
    return operatorPlan(db, operatorId, date, shift)
  }
  const seats = db.prepare(`SELECT crew.id, stops.workflow FROM crew
    JOIN stops ON stops.id = crew.stop_id
    WHERE stops.day_id = ? AND crew.operator_id = ? AND crew.machine_id IS NULL`).all(day.id, operatorId)
  const matching = seats.filter((seat) => MACHINE_TYPE[seat.workflow] === machine.type)
  if (!matching.length) throw new HttpError(400, `${machine.code} is not used for this work.`)
  for (const seat of matching) db.prepare('UPDATE crew SET machine_id = ? WHERE id = ?').run(machine.id, seat.id)
  saveShift(db, day.id, operatorId, { machineId: machine.id, shiftStarted: true })
  return operatorPlan(db, operatorId, date, shift)
}

export function startShift(db, { date, shift, operatorId }) {
  shift = shiftOf(shift)
  const day = findDay(db, date, shift)
  if (!day?.trigger_result) throw new HttpError(400, 'The day has not started.')
  if (day.stopped_at) throw new HttpError(400, 'The day is stopped.')
  if (!operatorStops(db, day.id, operatorId).length) throw new HttpError(400, 'Nothing is assigned.')
  saveShift(db, day.id, operatorId, { shiftStarted: true })
  return operatorPlan(db, operatorId, date, shift)
}

function saveShift(db, dayId, operatorId, fields) {
  const current = db.prepare('SELECT * FROM operator_shifts WHERE day_id = ? AND operator_id = ?').get(dayId, operatorId)
  const machineId = fields.machineId === undefined ? current?.machine_id || null : fields.machineId
  const pendingStopId = fields.pendingStopId === undefined ? current?.pending_stop_id || null : fields.pendingStopId
  const pendingOutcome = fields.pendingOutcome === undefined ? current?.pending_outcome || null : fields.pendingOutcome
  const shiftStarted = fields.shiftStarted === undefined ? (current?.shift_started ? 1 : 0) : (fields.shiftStarted ? 1 : 0)
  const shiftReady = fields.shiftReady === undefined ? (current?.shift_ready ? 1 : 0) : (fields.shiftReady ? 1 : 0)
  if (!current) {
    db.prepare(`INSERT INTO operator_shifts (day_id, operator_id, machine_id, pending_stop_id, pending_outcome, shift_started, shift_ready)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(dayId, operatorId, machineId, pendingStopId, pendingOutcome, shiftStarted, shiftReady)
    return
  }
  db.prepare(`UPDATE operator_shifts SET machine_id = ?, pending_stop_id = ?, pending_outcome = ?, shift_started = ?, shift_ready = ? WHERE day_id = ? AND operator_id = ?`).run(
    machineId, pendingStopId, pendingOutcome, shiftStarted, shiftReady, dayId, operatorId,
  )
}

function operatorMachine(db, dayId, operatorId) {
  const saved = db.prepare('SELECT machine_id FROM operator_shifts WHERE day_id = ? AND operator_id = ?').get(dayId, operatorId)
  if (saved?.machine_id) {
    const chosen = db.prepare('SELECT * FROM machines WHERE id = ?').get(saved.machine_id)
    if (chosen) return chosen
  }
  const assigned = db.prepare(`SELECT machines.* FROM crew
    JOIN stops ON stops.id = crew.stop_id
    JOIN machines ON machines.id = crew.machine_id
    WHERE stops.day_id = ? AND crew.operator_id = ?
    LIMIT 1`).get(dayId, operatorId)
  return assigned || null
}

function machineBrief(machine) {
  if (!machine) return null
  return {
    id: machine.id,
    code: machine.code,
    trackHours: machine.track_hours === 1,
    trackKm: machine.track_km === 1,
    lastHours: machine.last_hours,
    lastKm: machine.last_km,
  }
}

function siteBrief(db, stop) {
  return {
    id: stop.id,
    siteName: siteName(db, stop.site_id),
    windowLabel: `${labelTime(stop.window_start)}–${labelTime(stop.window_end)}`,
    isReturn: Boolean(stop.return_of),
    workflow: stop.workflow,
  }
}

function joinedTeam(db, day, stop, operatorId) {
  if (!day) return null
  const start = parseTime(stop.windowStart)
  const end = parseTime(stop.windowEnd)
  if (start == null || end == null) return null
  return switchesFor(db, day.id, stop.workflow).find((change) => change.operator_id === operatorId && change.to_team === (stop.team || 1) && start < change.at_minute && change.at_minute < end) || null
}

function operatorArrival(db, stop, operatorId) {
  const start = stop.window_start
  const join = switchesFor(db, stop.day_id, stop.workflow).find((change) => change.operator_id === operatorId && change.to_team === (stop.team_no || 1) && start < change.at_minute && change.at_minute < stop.window_end)
  return join ? join.at_minute : start
}

function operatorStops(db, dayId, operatorId) {
  const rows = db.prepare(`SELECT DISTINCT stops.* FROM stops
    JOIN crew ON crew.stop_id = stops.id
    WHERE stops.day_id = ? AND crew.operator_id = ?
    ORDER BY stops.window_start, stops.sort_order`).all(dayId, operatorId)
  const origin = shiftOrigin(rows.map((stop) => operatorArrival(db, stop, operatorId)))
  return rows.sort((a, b) => {
    const left = shiftMinute(operatorArrival(db, a, operatorId), origin)
    const right = shiftMinute(operatorArrival(db, b, operatorId), origin)
    return left - right || shiftMinute(a.window_start, origin) - shiftMinute(b.window_start, origin) || a.sort_order - b.sort_order
  })
}

function describeShift(db, operatorId, day) {
  const empty = { step: 'waiting', machine: null, site: null, others: [] }
  if (!day || day.trigger_result !== 'go') return empty
  const rows = operatorStops(db, day.id, operatorId)
  const saved = db.prepare('SELECT * FROM operator_shifts WHERE day_id = ? AND operator_id = ?').get(day.id, operatorId) || {}
  const machine = operatorMachine(db, day.id, operatorId)
  const openMeter = openStint(db, day.id, operatorId)
  const active = rows.find((stop) => openInterval(db, stop.id, operatorId))
  if (!saved.shift_started && rows.length) {
    if (day.stopped_at) return { step: 'stopped', machine: machineBrief(machine), site: null, others: [] }
    const first = rows[0]
    const minute = first ? operatorArrival(db, first, operatorId) : null
    return {
      step: 'go',
      startLabel: minute == null ? '' : labelTime(minute),
      machine: null,
      site: first ? siteBrief(db, first) : null,
      others: rows.slice(1).map((stop) => siteBrief(db, stop)),
    }
  }
  if (!saved.machine_id || !machine || saved.machine_id !== machine.id) {
    if (day.stopped_at && !openMeter) return { step: 'stopped', machine: machineBrief(machine), site: null, others: [] }
    return { step: 'machine', machine: machine ? machineBrief(machine) : null, site: null, others: [] }
  }
  if (!saved.shift_ready) {
    return {
      step: 'open-shift',
      machine: machineBrief(machine),
      site: null,
      others: [],
      weatherTemp: day.weather_temp == null ? null : Number(day.weather_temp),
      weatherNote: day.weather_note || '',
    }
  }
  if (openMeter && day.stopped_at) {
    return endMeterStep(db, active || rows[0] || null, operatorId, openMeter)
  }
  if (day.stopped_at) return { step: 'stopped', machine: machineBrief(machine), site: null, others: [] }
  if (active) {
    return {
      step: 'on-site',
      machine: machineBrief(machine),
      site: siteBrief(db, active),
      others: [],
      finishedBy: partnersAway(db, active.id, operatorId),
    }
  }
  if (!rows.length) return { step: 'done', machine: machineBrief(machine), site: null, others: [] }
  return {
    step: 'active',
    machine: machineBrief(machine),
    site: null,
    others: rows.map((stop) => siteBrief(db, stop)),
  }
}

export function scheduleReturn(db, stopId, { fromOperator = false } = {}) {
  const stop = mustStop(db, stopId)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  const existing = db.prepare('SELECT id FROM stops WHERE return_of = ?').get(stop.id)
  if (existing) {
    if (fromOperator) return getPlan(db, day.work_date, day.shift)
    throw new HttpError(400, 'That return is already on the plan.')
  }
  if (!fromOperator && stop.release_at == null) throw new HttpError(400, 'Set the leave time before putting the site back later.')
  const team = stop.team_no || 1
  const siblings = stopsOnTeam(db, day.id, stop.workflow, team)
  const last = siblings[siblings.length - 1]
  const duration = timeStillLeft(stop)
  if (duration <= 0) throw new HttpError(400, 'There is no time left to put back.')
  const start = handoffMinute(last)
  const id = randomUUID()
  db.exec('BEGIN')
  try {
    ensureTeam(db, day.id, stop.workflow, team)
    db.prepare(`INSERT INTO stops
      (id, day_id, workflow, site_id, from_site_id, sort_order, team_no, window_start, window_end, release_at, status, travel_minutes, load_minutes, unload_minutes, overrun_minutes, return_of)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, 0, ?)`).run(
      id, day.id, stop.workflow, stop.site_id, stop.from_site_id, last.sort_order + 1, team, start, start + duration,
      day.trigger_result === 'go' ? 'go' : 'planned', stop.travel_minutes, stop.load_minutes, stop.unload_minutes, stop.id,
    )
    if (day.trigger_result) {
      for (const seat of crewFor(db, stop.id)) {
        db.prepare('INSERT INTO crew (id, stop_id, operator_id, machine_id, sort_order, release_at) VALUES (?, ?, ?, ?, ?, NULL)').run(
          randomUUID(), id, seat.operator_id, seat.machine_id, seat.sort_order,
        )
      }
    } else {
      retimeWorkflow(db, day.id, stop.workflow)
      applyTeamCrew(db, day.id, stop.workflow)
    }
    const message = conflictMessage(db, day.id, stop.workflow)
    if (message) throw new HttpError(400, message)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getPlan(db, day.work_date, day.shift)
}

function seatFor(db, stopId, operatorId) {
  const seat = crewFor(db, stopId).find((item) => item.operator_id === operatorId)
  if (!seat) throw new HttpError(403, 'This stop is not on your list.')
  return seat
}

function openInterval(db, stopId, operatorId) {
  return db.prepare(`SELECT * FROM site_intervals
    WHERE stop_id = ? AND operator_id = ? AND ended_at IS NULL
    ORDER BY started_at DESC LIMIT 1`).get(stopId, operatorId)
}

function openIntervalForOperator(db, dayId, operatorId) {
  return db.prepare(`SELECT site_intervals.*, stops.site_id, stops.workflow FROM site_intervals
    JOIN stops ON stops.id = site_intervals.stop_id
    WHERE stops.day_id = ? AND site_intervals.operator_id = ? AND site_intervals.ended_at IS NULL
    ORDER BY site_intervals.started_at DESC LIMIT 1`).get(dayId, operatorId)
}

function openStint(db, dayId, operatorId) {
  return db.prepare(`SELECT meter_stints.machine_id, meter_stints.day_id, meter_stints.id
    FROM meter_stints
    WHERE meter_stints.operator_id = ? AND meter_stints.end_reading IS NULL AND meter_stints.day_id = ?
    ORDER BY meter_stints.started_at
    LIMIT 1`).get(operatorId, dayId)
}

function endMeterStep(db, stop, operatorId, stint) {
  const machine = stint?.machine_id ? db.prepare('SELECT * FROM machines WHERE id = ?').get(stint.machine_id) : null
  return {
    step: 'end-meter',
    machine: machineBrief(machine),
    site: stop ? siteBrief(db, stop) : null,
    others: [],
    outcome: '',
    finishedBy: stop ? partnersAway(db, stop.id, operatorId) : [],
  }
}

function partnersAway(db, stopId, operatorId) {
  return crewFor(db, stopId)
    .filter((seat) => seat.operator_id !== operatorId)
    .filter((seat) => !openInterval(db, stopId, seat.operator_id))
    .filter((seat) => {
      const any = db.prepare('SELECT id FROM site_intervals WHERE stop_id = ? AND operator_id = ? LIMIT 1').get(stopId, seat.operator_id)
      return Boolean(any || seat.closed_at)
    })
    .map((seat) => seat.operator_label)
}

function cardFinish(stop) {
  if (!stop) return null
  if (stop.release_at != null) return stop.release_at
  return stop.window_end
}

function moveTarget(db, day, operatorId, step) {
  if (!day || day.stopped_at || day.trigger_result !== 'go') return null
  if (['waiting', 'stopped'].includes(step?.step)) return null
  const rows = operatorStops(db, day.id, operatorId)
  const chosen = step?.site?.id ? rows.find((item) => item.id === step.site.id) : null
  const active = rows.find((item) => openInterval(db, item.id, operatorId))
  const stop = chosen || active || rows[0]
  if (!stop) return null
  const finishAt = cardFinish(stop)
  if (finishAt == null) return null
  return { stopId: stop.id, finishAt, siteName: siteName(db, stop.site_id) }
}

function noteFinish(db, day, operatorId, step) {
  if (!day || !step?.site?.id) return
  if (!['on-site', 'end-meter'].includes(step.step)) return
  const stop = db.prepare('SELECT * FROM stops WHERE id = ?').get(step.site.id)
  const finishAt = cardFinish(stop)
  if (finishAt == null) return
  step.finishAt = finishAt
  step.nowMinute = zonedMinutes()
}

function operatorBoundaries(db, day, operatorId) {
  if (!day || day.stopped_at || day.trigger_result !== 'go') return []
  const rows = operatorStops(db, day.id, operatorId)
  const list = []
  for (let index = 0; index < rows.length; index += 1) {
    const stop = rows[index]
    const name = siteName(db, stop.site_id)
    const next = rows[index + 1]
    const nextName = next ? siteName(db, next.site_id) : ''
    const hasStarted = Boolean(openInterval(db, stop.id, operatorId)
      || db.prepare('SELECT id FROM site_intervals WHERE stop_id = ? AND operator_id = ? LIMIT 1').get(stop.id, operatorId))
    if (!hasStarted && stop.window_start != null) {
      const stamp = edmontonStamp(day.work_date, stop.window_start)
      list.push({
        id: `${stop.id}:start`,
        stopId: stop.id,
        operatorId,
        kind: 'start',
        siteName: name,
        atMinute: stop.window_start,
        epoch: stamp.epoch,
        iso: stamp.iso,
        text: `It is time to move on. ${name} is starting.`,
      })
    }
    const finishAt = cardFinish(stop)
    if (finishAt == null) continue
    const stamp = edmontonStamp(day.work_date, finishAt)
    list.push({
      id: `${stop.id}:leave`,
      stopId: stop.id,
      operatorId,
      kind: 'leave',
      siteName: name,
      atMinute: finishAt,
      epoch: stamp.epoch,
      iso: stamp.iso,
      text: nextName
        ? `It is time to move on. Move to ${nextName}.`
        : `It is time to move on. ${name} should be finished.`,
    })
  }
  return list.sort((a, b) => a.epoch - b.epoch)
}

export async function sweepMoveNotices(db, now = Date.now(), previous = now) {
  const gap = now - previous
  if (!(gap > 0) || gap > 20000) return { sent: 0, skipped: true }
  if (getSettings(db).jobEdgeNotify !== 'notify') return { sent: 0, skipped: false }
  const date = zonedDate(new Date(now))
  const days = db.prepare(`SELECT * FROM days WHERE work_date = ? AND trigger_result = 'go' AND stopped_at IS NULL`).all(date)
  let sent = 0
  for (const day of days) {
    const operators = new Set()
    for (const stop of stopsFor(db, day.id)) {
      for (const seat of crewFor(db, stop.id)) operators.add(seat.operator_id)
    }
    for (const operatorId of operators) {
      for (const boundary of operatorBoundaries(db, day, operatorId)) {
        if (!(boundary.epoch > previous && boundary.epoch <= now)) continue
        const already = db.prepare(`SELECT id FROM messages WHERE day_id = ? AND operator_id = ? AND kind = 'move' AND body = ? LIMIT 1`).get(day.id, operatorId, boundary.text)
        if (already) continue
        const rows = await notifyOperator(db, day, operatorId, 'move', boundary.text)
        sent += rows.length
      }
    }
  }
  return { sent, skipped: false }
}

async function syncTicketClocks(db, stop, operatorId) {
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  let ticket = db.prepare('SELECT * FROM tickets WHERE day_id = ? AND site_id = ? AND workflow = ?').get(day.id, stop.site_id, stop.workflow)
  if (!ticket) {
    const id = randomUUID()
    db.prepare(`INSERT INTO tickets (id, day_id, site_id, workflow, stop_id, work_done, loads)
      VALUES (?, ?, ?, ?, ?, ?, 0)`).run(id, day.id, stop.site_id, stop.workflow, stop.id, workflowById(stop.workflow).label)
    ticket = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id)
  }
  const intervals = db.prepare('SELECT started_at, ended_at FROM site_intervals WHERE stop_id = ? ORDER BY started_at').all(stop.id)
  if (!intervals.length) return ticket
  const first = intervals[0].started_at
  const open = intervals.some((item) => !item.ended_at)
  const lastEnd = intervals.filter((item) => item.ended_at).at(-1)?.ended_at || ''
  if (stop.return_of) {
    if (!ticket.clock_in_2) db.prepare('UPDATE tickets SET clock_in_2 = ? WHERE id = ?').run(first, ticket.id)
    if (!open && lastEnd) db.prepare('UPDATE tickets SET clock_out_2 = ? WHERE id = ?').run(lastEnd, ticket.id)
  } else {
    if (!ticket.clock_in) db.prepare('UPDATE tickets SET clock_in = ? WHERE id = ?').run(first, ticket.id)
    if (!open && lastEnd) db.prepare('UPDATE tickets SET clock_out = ? WHERE id = ?').run(lastEnd, ticket.id)
  }
  return db.prepare('SELECT * FROM tickets WHERE id = ?').get(ticket.id)
}

export async function startVisit(db, { stopId, operatorId, weather, temperature, note, conditions, weatherTemp, weatherNote, comment }) {
  const stop = mustStop(db, stopId)
  const seat = seatFor(db, stop.id, operatorId)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  if (day.trigger_result !== 'go') throw new HttpError(400, 'The day has not started.')
  if (day.stopped_at) throw new HttpError(400, 'The day is stopped.')
  const saved = db.prepare('SELECT * FROM operator_shifts WHERE day_id = ? AND operator_id = ?').get(day.id, operatorId)
  if (!saved?.shift_ready) throw new HttpError(400, 'Open the shift with weather and readings first.')
  const weatherInput = weather || { temperature, note, conditions, weatherTemp, weatherNote, temp: temperature }
  if (weatherInput.temperature != null || weatherInput.temp != null || weatherInput.weatherTemp != null
    || weatherInput.note != null || weatherInput.conditions != null || weatherInput.weatherNote != null) {
    const hasAny = [weatherInput.temperature, weatherInput.temp, weatherInput.weatherTemp, weatherInput.note, weatherInput.conditions, weatherInput.weatherNote]
      .some((value) => value !== undefined && value !== null && value !== '')
    if (hasAny) {
      const parsed = readWeather({
        temperature: weatherInput.temperature ?? weatherInput.temp ?? weatherInput.weatherTemp ?? day.weather_temp,
        note: weatherInput.note ?? weatherInput.conditions ?? weatherInput.weatherNote ?? day.weather_note,
      })
      saveWeather(db, day.id, parsed)
    }
  }
  if (comment !== undefined) {
    const written = String(comment).slice(0, 280)
    const current = stop.driver_note || ''
    const next = current.startsWith('Machine swap') || current.startsWith('Breakdown —')
      ? (written.trim() && !current.includes(written.trim()) ? `${current} ${written.trim()}` : current).slice(0, 280)
      : written
    db.prepare('UPDATE stops SET driver_note = ? WHERE id = ?').run(next, stop.id)
  }
  const already = openInterval(db, stop.id, operatorId)
  if (already) return operatorPlan(db, operatorId, day.work_date, day.shift)
  const other = openIntervalForOperator(db, day.id, operatorId)
  if (other && other.stop_id !== stop.id) {
    db.prepare('UPDATE site_intervals SET ended_at = ? WHERE id = ?').run(nowIso(), other.id)
    const otherSeat = crewFor(db, other.stop_id).find((item) => item.operator_id === operatorId)
    if (otherSeat) db.prepare('UPDATE crew SET closed_at = ? WHERE id = ?').run(nowIso(), otherSeat.id)
    await syncTicketClocks(db, mustStop(db, other.stop_id), operatorId)
  }
  const stamp = nowIso()
  db.prepare(`INSERT INTO site_intervals (id, stop_id, operator_id, started_at, ended_at)
    VALUES (?, ?, ?, ?, NULL)`).run(randomUUID(), stop.id, operatorId, stamp)
  db.prepare('UPDATE crew SET closed_at = NULL WHERE id = ?').run(seat.id)
  if (!stop.started_at) db.prepare('UPDATE stops SET started_at = ? WHERE id = ?').run(stamp, stop.id)
  await syncTicketClocks(db, mustStop(db, stop.id), operatorId)
  const operator = db.prepare('SELECT * FROM operators WHERE id = ?').get(operatorId)
  await maybeJobEdge(db, day, operator, 'job_start', `Started at ${siteName(db, stop.site_id)}.`)
  return operatorPlan(db, operatorId, day.work_date, day.shift)
}

export async function stopVisit(db, { stopId, operatorId, comment }) {
  const stop = mustStop(db, stopId)
  const seat = seatFor(db, stop.id, operatorId)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  if (comment !== undefined) {
    const written = String(comment).slice(0, 280)
    const current = stop.driver_note || ''
    const next = current.startsWith('Machine swap') || current.startsWith('Breakdown —')
      ? (written.trim() && !current.includes(written.trim()) ? `${current} ${written.trim()}` : current).slice(0, 280)
      : written
    db.prepare('UPDATE stops SET driver_note = ? WHERE id = ?').run(next, stop.id)
  }
  const open = openInterval(db, stop.id, operatorId)
  if (!open) return operatorPlan(db, operatorId, day.work_date, day.shift)
  const stamp = nowIso()
  db.prepare('UPDATE site_intervals SET ended_at = ? WHERE id = ?').run(stamp, open.id)
  db.prepare('UPDATE crew SET closed_at = ? WHERE id = ?').run(stamp, seat.id)
  await syncTicketClocks(db, mustStop(db, stop.id), operatorId)
  const operator = db.prepare('SELECT * FROM operators WHERE id = ?').get(operatorId)
  await maybeJobEdge(db, day, operator, 'job_end', moveBody(db, day, operatorId, stop))
  return operatorPlan(db, operatorId, day.work_date, day.shift)
}

export async function finishVisit(db, { stopId, operatorId, comment }) {
  return stopVisit(db, { stopId, operatorId, comment })
}

export async function closeVisit(db, { stopId, date, shift, operatorId, machineId, readings }) {
  const day = stopId
    ? db.prepare('SELECT * FROM days WHERE id = ?').get(mustStop(db, stopId).day_id)
    : findDay(db, date, shiftOf(shift))
  if (!day) throw new HttpError(400, 'That day has no plan.')
  const machine = machineId
    ? db.prepare('SELECT * FROM machines WHERE id = ?').get(machineId)
    : operatorMachine(db, day.id, operatorId)
  if (!machine) throw new HttpError(400, 'Pick a machine.')
  return endMeter(db, {
    stopId, date: day.work_date, shift: day.shift, operatorId, machineId: machine.id, readings,
  })
}

export function catalog(db) {
  const settings = getSettings(db)
  return {
    settings: publicSettings(settings),
    workflows,
    operators: db.prepare('SELECT * FROM operators WHERE active = 1 ORDER BY label').all().map((row) => publicOperator(row)),
    machines: db.prepare('SELECT * FROM machines WHERE active = 1 ORDER BY code').all().map((row) => publicMachine(row, settings)),
    clients: db.prepare('SELECT * FROM clients WHERE active = 1 ORDER BY name').all().map(publicClient),
    sites: db.prepare('SELECT * FROM sites WHERE active = 1 ORDER BY name').all().map((row) => publicSite(db, row, settings)),
    sandSteps: SAND_STEPS_YARDS.map((yards) => ({ yards, label: formatMeasure('sand', yards, settings.units) })),
  }
}

export function publicOperator(row) {
  return {
    id: row.id,
    label: row.label,
    experience: row.experience,
    usualMachineId: row.usual_machine_id || '',
    phone: row.phone || '',
    email: row.email || '',
    notifyJobEdges: row.notify_job_edges == null ? null : row.notify_job_edges === 1,
  }
}

export function publicMachine(row, settings) {
  return {
    id: row.id,
    code: row.code,
    type: row.type,
    implement: row.implement || '',
    trackHours: row.track_hours == null ? null : row.track_hours === 1,
    trackKm: row.track_km == null ? null : row.track_km === 1,
    lastHours: row.last_hours,
    lastKm: row.last_km,
  }
}

export function publicClient(row) {
  return {
    id: row.id,
    name: row.name,
    contactRole: row.contact_role || '',
    phone: row.phone || '',
    email: row.email || '',
    billing: row.billing,
  }
}

function clientFor(db, site) {
  if (!site?.client_id) return null
  return db.prepare('SELECT * FROM clients WHERE id = ?').get(site.client_id) || null
}

export function publicSite(db, row, settings = getSettings(db)) {
  const client = clientFor(db, row)
  return {
    id: row.id,
    clientId: row.client_id || '',
    clientName: client?.name || '',
    name: row.name,
    address: row.address || '',
    phone: row.phone || '',
    pushTag: row.push_tag,
    sandTag: row.sand_tag,
    haulTag: row.haul_tag,
    windowStart: formatTime(row.window_start),
    windowEnd: formatTime(row.window_end),
    pushMinutes: row.push_minutes ?? '',
    sandMinutes: row.sand_minutes ?? '',
    haulMinutes: row.haul_minutes ?? '',
    bylawEarliest: formatTime(row.bylaw_earliest),
    hazards: row.hazards || '',
    area: row.area_sqft == null ? '' : toDisplay('area', row.area_sqft, settings.units),
    areaLabel: formatMeasure('area', row.area_sqft, settings.units),
    notes: row.notes || '',
    defaultSand: row.default_sand_yards == null ? '' : toDisplay('sand', row.default_sand_yards, settings.units),
    defaultSandLabel: formatMeasure('sand', row.default_sand_yards, settings.units),
    tags: tagsFor(row),
  }
}

export function saveOperator(db, input, id) {
  if (!input.label?.trim()) throw new HttpError(400, 'Enter the operator label.')
  if (!['experienced', 'inexperienced'].includes(input.experience)) throw new HttpError(400, 'Pick experienced or inexperienced.')
  if (id) {
    db.prepare(`UPDATE operators SET label = ?, experience = ?, usual_machine_id = ?, phone = ?, email = ? WHERE id = ?`).run(
      input.label.trim(), input.experience, input.usualMachineId || null, input.phone || '', input.email || '', id,
    )
    if (input.email) db.prepare('UPDATE users SET email = ? WHERE operator_id = ?').run(input.email.trim(), id)
    return publicOperator(db.prepare('SELECT * FROM operators WHERE id = ?').get(id))
  }
  const operatorId = randomUUID()
  db.prepare(`INSERT INTO operators (id, label, experience, usual_machine_id, phone, email, notify_job_edges, active)
    VALUES (?, ?, ?, ?, ?, ?, NULL, 1)`).run(operatorId, input.label.trim(), input.experience, input.usualMachineId || null, input.phone || '', input.email || '')
  const password = input.password || `crew-${operatorId.slice(0, 8)}`
  db.prepare('INSERT INTO users (id, email, password_hash, role, operator_id, active) VALUES (?, ?, ?, ?, ?, 1)').run(
    randomUUID(), (input.email || `${operatorId}@kakwa.example`).trim(), hashPassword(password), 'operator', operatorId,
  )
  return { ...publicOperator(db.prepare('SELECT * FROM operators WHERE id = ?').get(operatorId)), initialPassword: password }
}

export function archiveOperator(db, id) {
  db.prepare('UPDATE operators SET active = 0 WHERE id = ?').run(id)
  db.prepare('UPDATE users SET active = 0 WHERE operator_id = ?').run(id)
}

export function saveMachine(db, input, id) {
  if (!input.code?.trim()) throw new HttpError(400, 'Enter the machine id.')
  if (!['loader', 'sander', 'haul_truck'].includes(input.type)) throw new HttpError(400, 'Pick a machine type.')
  const hours = tri(input.trackHours)
  const km = tri(input.trackKm)
  const lastHours = input.lastHours === '' || input.lastHours == null ? null : Number(input.lastHours)
  const lastKm = input.lastKm === '' || input.lastKm == null ? null : Number(input.lastKm)
  if (id) {
    db.prepare(`UPDATE machines SET code = ?, type = ?, implement = ?, track_hours = ?, track_km = ?, last_hours = ?, last_km = ? WHERE id = ?`).run(
      input.code.trim(), input.type, input.implement || '', hours, km, lastHours, lastKm, id,
    )
    return publicMachine(db.prepare('SELECT * FROM machines WHERE id = ?').get(id), getSettings(db))
  }
  const machineId = randomUUID()
  db.prepare(`INSERT INTO machines (id, code, type, implement, track_hours, track_km, last_hours, last_km, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(machineId, input.code.trim(), input.type, input.implement || '', hours, km, lastHours, lastKm)
  return publicMachine(db.prepare('SELECT * FROM machines WHERE id = ?').get(machineId), getSettings(db))
}

function tri(value) {
  if (value === true || value === 1) return 1
  if (value === false || value === 0) return 0
  return null
}

export function archiveMachine(db, id) {
  db.prepare('UPDATE machines SET active = 0 WHERE id = ?').run(id)
}

export function saveClient(db, input, id) {
  if (!input.name?.trim()) throw new HttpError(400, 'Enter the client name.')
  if (!['flat', 'hourly'].includes(input.billing)) throw new HttpError(400, 'Pick flat rate or hourly.')
  if (id) {
    db.prepare('UPDATE clients SET name = ?, contact_role = ?, phone = ?, email = ?, billing = ? WHERE id = ?').run(
      input.name.trim(), input.contactRole || 'Accounts desk', input.phone || '', input.email || '', input.billing, id,
    )
    return publicClient(db.prepare('SELECT * FROM clients WHERE id = ?').get(id))
  }
  const clientId = randomUUID()
  db.prepare('INSERT INTO clients (id, name, contact_role, phone, email, billing, active) VALUES (?, ?, ?, ?, ?, ?, 1)').run(
    clientId, input.name.trim(), input.contactRole || 'Accounts desk', input.phone || '', input.email || '', input.billing,
  )
  return publicClient(db.prepare('SELECT * FROM clients WHERE id = ?').get(clientId))
}

export function archiveClient(db, id) {
  db.prepare('UPDATE clients SET active = 0 WHERE id = ?').run(id)
  db.prepare('UPDATE sites SET active = 0 WHERE client_id = ?').run(id)
}

function durationField(value, current) {
  if (value === undefined) return current ?? null
  if (value === '' || value == null) return null
  const number = Number(value)
  if (!Number.isInteger(number) || number < 1) throw new HttpError(400, 'Enter each duration in minutes.')
  return number
}

function linkedClientId(db, input, id) {
  const requested = String(input.clientId || '').trim()
  if (requested && db.prepare('SELECT id FROM clients WHERE id = ?').get(requested)) return requested
  if (!id) return null
  const existing = db.prepare('SELECT client_id AS id FROM sites WHERE id = ?').get(id)?.id
  if (existing && db.prepare('SELECT id FROM clients WHERE id = ?').get(existing)) return existing
  return null
}

function refreshPlanStopsForSite(db, siteId) {
  const site = db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId)
  if (!site) return
  const stops = db.prepare(`SELECT stops.* FROM stops
    WHERE stops.site_id = ? AND (stops.started_at IS NULL OR stops.started_at = '')`).all(siteId)
  const previousEnds = new Map(stops.map((stop) => [stop.id, stop.window_end]))
  const touched = new Map()
  for (const stop of stops) {
    if (stop.return_of) continue
    const base = knownDuration(stop.workflow, site, {
      load: stop.load_minutes,
      travel: stop.travel_minutes,
      unload: stop.unload_minutes,
    })
    if (!(base > 0)) continue
    db.prepare('UPDATE stops SET base_minutes = ? WHERE id = ?').run(base, stop.id)
    touched.set(`${stop.day_id}:${stop.workflow}`, { dayId: stop.day_id, workflow: stop.workflow })
  }
  for (const item of touched.values()) {
    ensurePlanStart(db, item.dayId, item.workflow)
    retimeWorkflow(db, item.dayId, item.workflow)
    applyTeamCrew(db, item.dayId, item.workflow)
    for (const stop of stopsFor(db, item.dayId, item.workflow)) {
      if (!previousEnds.has(stop.id)) continue
      afterStopShortened(db, item.dayId, item.workflow, stop.id, previousEnds.get(stop.id))
    }
  }
}

export function removeStopOperator(db, stopId, operatorId) {
  const stop = mustStop(db, stopId)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  if (workBegun(stop)) throw new HttpError(400, 'Work has already begun on that site.')
  const seats = crewFor(db, stop.id)
  if (!seats.some((seat) => seat.operator_id === operatorId)) {
    throw new HttpError(400, 'That operator is not on this site.')
  }
  const remaining = seats.filter((seat) => seat.operator_id !== operatorId)
  if (!remaining.some((seat) => seat.join_at == null)) {
    throw new HttpError(400, EMPTY_SITE_CREW)
  }
  db.exec('BEGIN')
  try {
    db.prepare('DELETE FROM crew_moves WHERE operator_id = ? AND (from_stop_id = ? OR to_stop_id = ?)').run(
      operatorId, stop.id, stop.id,
    )
    writeStopCrew(db, stop.id, remaining.map((seat) => ({
      operatorId: seat.operator_id,
      machineId: seat.machine_id,
      joinAt: seat.join_at,
      releaseAt: seat.release_at,
    })))
    ensurePlanStart(db, day.id, stop.workflow)
    applyTeamCrew(db, day.id, stop.workflow)
    retimeWorkflow(db, day.id, stop.workflow)
    syncIncompleteStatus(db, stop.id)
    const message = conflictMessage(db, day.id, stop.workflow)
    if (message) throw new HttpError(400, message)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getPlan(db, day.work_date, day.shift)
}

export function addStopOperator(db, stopId, operatorId, machineId = null, resolutions = []) {
  const stop = mustStop(db, stopId)
  const day = db.prepare('SELECT * FROM days WHERE id = ?').get(stop.day_id)
  if (workBegun(stop)) throw new HttpError(400, 'Work has already begun on that site.')
  if (!operatorId) throw new HttpError(400, 'Choose an operator.')
  const operator = db.prepare('SELECT * FROM operators WHERE id = ? AND active = 1').get(operatorId)
  if (!operator) throw new HttpError(400, 'That operator is not on the crew list.')
  const seats = crewFor(db, stop.id)
  if (seats.some((seat) => seat.operator_id === operatorId)) {
    throw new HttpError(400, 'That operator is already on this site.')
  }
  if (machineId) assertMachineFits(db, machineId, stop.workflow)
  const previousEnd = stop.window_end
  db.exec('BEGIN')
  try {
    writeStopCrew(db, stop.id, [
      ...seats.map((seat) => ({
        operatorId: seat.operator_id,
        machineId: seat.machine_id,
        joinAt: seat.join_at,
        releaseAt: seat.release_at,
      })),
      { operatorId, machineId: machineId || null, joinAt: null, releaseAt: null },
    ])
    if (resolutions.length) {
      const current = db.prepare('SELECT * FROM stops WHERE id = ?').get(stop.id)
      applyOverlapResolutions(db, current, resolutions)
    }
    ensurePlanStart(db, day.id, stop.workflow)
    applyTeamCrew(db, day.id, stop.workflow)
    retimeWorkflow(db, day.id, stop.workflow)
    applyTeamCrew(db, day.id, stop.workflow)
    afterStopShortened(db, day.id, stop.workflow, stop.id, previousEnd)
    for (const row of stopsFor(db, day.id, stop.workflow)) syncIncompleteStatus(db, row.id)
    assertNotOnAnotherPlan(db, day.id, stop.workflow, [operatorId])
    const machineMessage = machineConflictMessage(db, day.id)
    if (machineMessage) throw new HttpError(400, machineMessage)
    const conflicts = operatorConflictsForStop(db, stop.id)
    if (conflicts.length) {
      throw new HttpError(409, 'Some operators are busy in that window.', { conflicts })
    }
    const message = conflictMessage(db, day.id, stop.workflow)
    if (message) throw new HttpError(400, message)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
  return getPlan(db, day.work_date, day.shift)
}

export function saveSite(db, input, id) {
  const settings = getSettings(db)
  if (!input.name?.trim()) throw new HttpError(400, 'Enter the site name.')
  const clientId = linkedClientId(db, input, id)
  for (const key of ['pushTag', 'sandTag', 'haulTag']) {
    if (!['automatic', 'on_call', 'off'].includes(input[key])) throw new HttpError(400, 'Set each service to automatic, on call, or not offered.')
  }
  const area = input.area === '' || input.area == null ? null : fromDisplay('area', Number(input.area), settings.units)
  const sand = input.defaultSand === '' || input.defaultSand == null ? null : fromDisplay('sand', Number(input.defaultSand), settings.units)
  const existing = id ? db.prepare('SELECT * FROM sites WHERE id = ?').get(id) : null
  const windowStart = Object.prototype.hasOwnProperty.call(input, 'windowStart')
    ? parseTime(input.windowStart)
    : (existing?.window_start ?? null)
  const windowEnd = Object.prototype.hasOwnProperty.call(input, 'windowEnd')
    ? parseTime(input.windowEnd)
    : (existing?.window_end ?? null)
  const values = [
    clientId, input.name.trim(), input.address || '', input.phone || '', input.pushTag, input.sandTag, input.haulTag,
    windowStart, windowEnd,
    durationField(input.pushMinutes, existing?.push_minutes),
    durationField(input.sandMinutes, existing?.sand_minutes),
    durationField(input.haulMinutes, existing?.haul_minutes),
    parseTime(input.bylawEarliest),
    input.hazards || '', area, input.notes || '', sand,
  ]
  if (id) {
    db.prepare(`UPDATE sites SET client_id = ?, name = ?, address = ?, phone = ?, push_tag = ?, sand_tag = ?, haul_tag = ?, window_start = ?, window_end = ?, push_minutes = ?, sand_minutes = ?, haul_minutes = ?, bylaw_earliest = ?, hazards = ?, area_sqft = ?, notes = ?, default_sand_yards = ? WHERE id = ?`).run(...values, id)
    refreshPlanStopsForSite(db, id)
    return publicSite(db, db.prepare('SELECT * FROM sites WHERE id = ?').get(id))
  }
  const siteId = randomUUID()
  db.prepare(`INSERT INTO sites
    (id, client_id, name, address, phone, push_tag, sand_tag, haul_tag, window_start, window_end, push_minutes, sand_minutes, haul_minutes, bylaw_earliest, hazards, area_sqft, notes, default_sand_yards, active)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`).run(siteId, ...values)
  return publicSite(db, db.prepare('SELECT * FROM sites WHERE id = ?').get(siteId))
}

export function archiveSite(db, id) {
  db.prepare('UPDATE sites SET active = 0 WHERE id = ?').run(id)
}

export { addDays }
