/** One-operator site minutes → wall-clock minutes for a crew size. */
export function scaledWallMinutes(baseMinutes, operatorCount) {
  const base = Math.max(0, Number(baseMinutes) || 0)
  const count = Math.max(1, Math.floor(Number(operatorCount) || 1))
  if (base <= 0) return 0
  return Math.max(1, Math.ceil(base / count))
}

/**
 * Recalculate a stop end when crew size changes mid-site.
 * Work is operator-minutes: elapsed wall × countBefore is consumed from base.
 * Remaining stretch uses countAfter only.
 */
export function endAfterCrewChange(baseMinutes, startMinute, changeAt, countBefore, countAfter) {
  const base = Math.max(0, Number(baseMinutes) || 0)
  const start = Number(startMinute)
  const at = Number(changeAt)
  const before = Math.max(1, Math.floor(Number(countBefore) || 1))
  const after = Math.max(0, Math.floor(Number(countAfter) || 0))
  if (!Number.isFinite(start) || !Number.isFinite(at) || at < start) {
    return start + scaledWallMinutes(base, Math.max(1, after || before))
  }
  const elapsed = at - start
  const done = elapsed * before
  const remaining = Math.max(0, base - done)
  if (remaining <= 0) return at
  if (after <= 0) return at
  return at + Math.max(1, Math.ceil(remaining / after))
}

/**
 * Walk join/leave events and return the wall-clock end for a stop.
 * events: [{ at, delta }] with delta +1 join / -1 leave, at absolute minutes.
 * initialCount is the crew size at startMinute.
 */
export function wallEndFromEvents(baseMinutes, startMinute, initialCount, events = []) {
  const base = Math.max(0, Number(baseMinutes) || 0)
  const start = Number(startMinute)
  if (!Number.isFinite(start) || base <= 0) return start
  let t = start
  let count = Math.max(0, Math.floor(Number(initialCount) || 0))
  let remaining = base
  const points = [...events]
    .map((event) => ({ at: Number(event.at), delta: Number(event.delta) || 0 }))
    .filter((event) => Number.isFinite(event.at) && event.at >= start)
    .sort((a, b) => a.at - b.at || a.delta - b.delta)
  for (const event of points) {
    if (event.at === t) {
      count = Math.max(0, count + event.delta)
      continue
    }
    if (count <= 0) {
      t = event.at
      count = Math.max(0, count + event.delta)
      continue
    }
    const slice = event.at - t
    const capacity = slice * count
    // Finish mid-slice when work is done — a later Leave-at must not pin the wall open.
    if (remaining <= capacity) {
      return t + Math.max(1, Math.ceil(remaining / count))
    }
    remaining -= capacity
    t = event.at
    count = Math.max(0, count + event.delta)
  }
  if (remaining <= 0) return t
  if (count <= 0) return t
  return t + Math.max(1, Math.ceil(remaining / count))
}

/** Interval graph coloring for overlap columns. Caps at maxColumns. */
export function assignOverlapColumns(intervals, maxColumns = 5) {
  const cap = Math.max(1, Math.min(8, Math.floor(Number(maxColumns) || 5)))
  const sorted = [...intervals].sort((a, b) => {
    if (a.start !== b.start) return a.start - b.start
    if (a.end !== b.end) return a.end - b.end
    return String(a.id).localeCompare(String(b.id))
  })
  const columnEnds = []
  const byId = {}
  for (const item of sorted) {
    let column = columnEnds.findIndex((end) => end <= item.start)
    if (column === -1) {
      if (columnEnds.length < cap) {
        column = columnEnds.length
        columnEnds.push(item.start)
      } else {
        column = 0
        for (let index = 1; index < columnEnds.length; index += 1) {
          if (columnEnds[index] < columnEnds[column]) column = index
        }
      }
    }
    byId[item.id] = column
    columnEnds[column] = Math.max(columnEnds[column] || item.start, item.end)
  }
  return {
    byId,
    columnCount: Math.max(1, columnEnds.length),
  }
}

/** Hour marks for a fixed spine covering [rangeStart, rangeEnd]. */
export function hourSpine(rangeStart, rangeEnd) {
  if (!Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd < rangeStart) {
    return { rangeStart: 0, rangeEnd: 60, marks: [0] }
  }
  const first = Math.floor(rangeStart / 60) * 60
  const last = Math.ceil(rangeEnd / 60) * 60
  const marks = []
  for (let minute = first; minute <= last; minute += 60) marks.push(minute)
  if (!marks.length) marks.push(first)
  return { rangeStart: first, rangeEnd: Math.max(last, first + 60), marks }
}

export function destinationOrder(fromStop, stops) {
  const fromStart = Number(fromStop.windowStart ?? fromStop.window_start)
  const fromEnd = Number(fromStop.windowEnd ?? fromStop.window_end)
  const others = stops.filter((stop) => stop.id !== fromStop.id)
  const concurrent = []
  const next = []
  const earlier = []
  for (const stop of others) {
    const start = Number(stop.windowStart ?? stop.window_start)
    const end = Number(stop.windowEnd ?? stop.window_end)
    if (start < fromEnd && fromStart < end) concurrent.push(stop)
    else if (start >= fromEnd) next.push(stop)
    else earlier.push(stop)
  }
  concurrent.sort((a, b) => (a.windowStart ?? a.window_start) - (b.windowStart ?? b.window_start))
  next.sort((a, b) => (a.windowStart ?? a.window_start) - (b.windowStart ?? b.window_start))
  earlier.sort((a, b) => (a.windowStart ?? a.window_start) - (b.windowStart ?? b.window_start))
  return [...concurrent, ...next, ...earlier]
}
