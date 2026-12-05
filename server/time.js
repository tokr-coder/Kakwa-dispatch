// Alberta keeps daylight time all year. Plan times and the move-on clock are
// UTC-6 in December the same as in July. The offset is fixed so a server
// timezone database cannot move winter back to UTC-7.
const MOUNTAIN_OFFSET_MS = 6 * 60 * 60 * 1000
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

function mountain(date) {
  return new Date(date.getTime() - MOUNTAIN_OFFSET_MS)
}

export function zonedDate(date = new Date()) {
  const wall = mountain(date)
  const month = String(wall.getUTCMonth() + 1).padStart(2, '0')
  const day = String(wall.getUTCDate()).padStart(2, '0')
  return `${wall.getUTCFullYear()}-${month}-${day}`
}

export function addDays(iso, days) {
  const [year, month, day] = iso.split('-').map(Number)
  const next = new Date(Date.UTC(year, month - 1, day + days))
  return next.toISOString().slice(0, 10)
}

export function parseTime(value) {
  if (value == null || value === '') return null
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value).trim())
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  if (hour > 23 || minute > 59) return null
  return hour * 60 + minute
}

const DAY_MINUTES = 1440

function clockMinute(minute) {
  if (minute == null || !Number.isFinite(Number(minute))) return null
  return ((Number(minute) % DAY_MINUTES) + DAY_MINUTES) % DAY_MINUTES
}

// A shift can cross midnight. The long empty stretch is the break, and the
// next time after that stretch is the start. 11:30 PM then comes before 12:30 AM.
export function shiftOrigin(minutes) {
  const clocks = [...new Set(minutes.map(clockMinute).filter((value) => value != null))].sort((a, b) => a - b)
  if (!clocks.length) return 0
  let largest = clocks[0] + DAY_MINUTES - clocks[clocks.length - 1]
  let origin = clocks[0]
  for (let index = 1; index < clocks.length; index += 1) {
    const gap = clocks[index] - clocks[index - 1]
    if (gap > largest) {
      largest = gap
      origin = clocks[index]
    }
  }
  return origin
}

export function shiftMinute(minute, origin) {
  const clock = clockMinute(minute)
  if (clock == null) return Number.POSITIVE_INFINITY
  const start = clockMinute(origin) ?? 0
  return clock < start ? clock + DAY_MINUTES : clock
}

export function formatTime(minutes) {
  if (minutes == null) return ''
  const hour = Math.floor(minutes / 60) % 24
  const minute = ((minutes % 60) + 60) % 60
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

export function labelTime(minutes) {
  if (minutes == null) return ''
  const hour24 = Math.floor(minutes / 60) % 24
  const minute = minutes % 60
  const suffix = hour24 >= 12 ? 'PM' : 'AM'
  const hour = hour24 % 12 || 12
  return `${hour}:${String(minute).padStart(2, '0')} ${suffix}`
}

export function labelClock(iso) {
  if (!iso) return ''
  const wall = mountain(new Date(iso))
  return labelTime(wall.getUTCHours() * 60 + wall.getUTCMinutes())
}

export function labelWhen(iso) {
  if (!iso) return ''
  const wall = mountain(new Date(iso))
  return `${MONTHS[wall.getUTCMonth()]} ${wall.getUTCDate()}, ${labelTime(wall.getUTCHours() * 60 + wall.getUTCMinutes())}`
}

export function zonedMinutes(date = new Date()) {
  const wall = mountain(date)
  return wall.getUTCHours() * 60 + wall.getUTCMinutes()
}

export function nowIso() {
  return new Date().toISOString()
}

// A plan minute is an Edmonton wall time on the work date. Minute 1470 is
// 00:30 the next calendar day, the same instant as minute 30 on that date.
export function edmontonInstant(workDate, minutes) {
  const dayOffset = Math.floor(Number(minutes) / 1440)
  const clock = ((Number(minutes) % 1440) + 1440) % 1440
  const [year, month, day] = String(workDate).split('-').map(Number)
  return new Date(Date.UTC(year, month - 1, day + dayOffset, 0, clock) + MOUNTAIN_OFFSET_MS)
}

export function edmontonStamp(workDate, minutes) {
  const instant = edmontonInstant(workDate, minutes)
  const wall = new Date(instant.getTime() - MOUNTAIN_OFFSET_MS)
  const pad = (value) => String(value).padStart(2, '0')
  const iso = `${wall.getUTCFullYear()}-${pad(wall.getUTCMonth() + 1)}-${pad(wall.getUTCDate())}T${pad(wall.getUTCHours())}:${pad(wall.getUTCMinutes())}:${pad(wall.getUTCSeconds())}-06:00`
  return { epoch: instant.getTime(), iso }
}

export function hoursBetween(startIso, endIso) {
  if (!startIso || !endIso) return 0
  const ms = new Date(endIso).getTime() - new Date(startIso).getTime()
  if (!Number.isFinite(ms) || ms <= 0) return 0
  return Math.round((ms / 36e5) * 100) / 100
}
