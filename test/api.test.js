import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { startServer } from '../server/app.js'
import { openDatabase } from '../server/db.js'
import { sweepMoveNotices } from '../server/plan.js'
import { chooseMoveNotice } from '../shared/move-notice.js'
import { addDays, edmontonInstant, edmontonStamp, labelClock, shiftMinute, shiftOrigin, zonedDate, zonedMinutes } from '../server/time.js'

const db = openDatabase()
const server = startServer(db, 0)
await new Promise((resolve, reject) => {
  server.once('listening', resolve)
  server.once('error', reject)
})
const base = `http://127.0.0.1:${server.address().port}`
const today = zonedDate()

after(() => new Promise((resolve) => {
  server.close(() => {
    db.close()
    resolve()
  })
}))

function client() {
  let cookie = ''
  return async function api(path, { method = 'GET', body } = {}) {
    const response = await fetch(base + path, {
      method,
      headers: {
        'content-type': 'application/json',
        'x-kakwa': '1',
        ...(cookie ? { cookie } : {}),
      },
      body: body == null ? undefined : JSON.stringify(body),
    })
    const next = response.headers.getSetCookie?.() || []
    for (const item of next) {
      const pair = item.split(';')[0]
      if (pair.startsWith('kakwa_session=')) cookie = pair
    }
    const type = response.headers.get('content-type') || ''
    const payload = type.includes('json') ? await response.json() : await response.text()
    return { status: response.status, payload }
  }
}

async function openOperatorShift(api, { date, machineId, hours, km, temperature = -8, note = 'Clear and cold' }) {
  await api('/api/operator/shift', { method: 'POST', body: { date } })
  const claimed = await api('/api/operator/machine', { method: 'POST', body: { date, machineId } })
  assert.equal(claimed.status, 200, claimed.payload.error)
  const readings = {}
  if (hours != null) readings.hours = hours
  if (km != null) readings.km = km
  const opened = await api('/api/meters/start', { method: 'POST', body: {
    date, machineId, readings, temperature, note,
  } })
  assert.equal(opened.status, 200, opened.payload.error)
  return opened
}

test('dispatcher and backup can sign in; an operator cannot change setup', async () => {
  const dispatcher = client()
  const login = await dispatcher('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  assert.equal(login.payload.user.role, 'dispatcher')
  const backup = client()
  const second = await backup('/api/auth/login', { method: 'POST', body: { email: 'backup@kakwa.example', password: 'spruce-backup-day' } })
  assert.equal(second.payload.user.role, 'dispatcher')
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
  const denied = await operator('/api/settings', { method: 'PATCH', body: { units: 'metric' } })
  assert.equal(denied.status, 403)
})

test('a bylaw warning stays on the stop, and the next site keeps the team crew', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 2)
  const armed = await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })
  assert.equal(armed.status, 200, armed.payload.error)
  const early = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-riverstone', windowStart: '05:00', windowEnd: '07:00', operatorIds: ['op-1'],
  } })
  assert.equal(early.status, 200, early.payload.error)
  assert.match(early.payload.stop.bylawWarning, /6:30 AM/)
  const removed = await api('/api/stops/' + early.payload.stop.id, { method: 'DELETE' })
  assert.equal(removed.status, 200, removed.payload.error)
  const first = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-northgate', windowStart: '05:00', windowEnd: '07:00', releaseAt: '06:30', operatorIds: ['op-1'],
  } })
  assert.equal(first.status, 200, first.payload.error)
  assert.equal(first.payload.stop.windowStart, '05:00')
  assert.equal(first.payload.stop.windowEnd, '07:00')
  assert.equal(first.payload.stop.releaseAt, '06:30')
  assert.equal(first.payload.stop.crew[0].machineCode, '')
  const handoff = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-pinnacle', windowStart: '06:30', windowEnd: '08:30', operatorIds: ['op-1'],
  } })
  assert.equal(handoff.status, 200, handoff.payload.error)
  assert.equal(handoff.payload.stop.windowStart, '06:30')
  assert.equal(handoff.payload.stop.windowEnd, '09:00')
  const overlap = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'sanding', siteId: 'site-riverstone', windowStart: '05:15', windowEnd: '06:00', operatorIds: ['op-1'],
  } })
  assert.equal(overlap.status, 409)
  assert.match(overlap.payload.error, /busy in that window/)
  assert.equal(overlap.payload.conflicts?.[0]?.operatorId, 'op-1')
  const pair = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-horizon', windowStart: '09:00', windowEnd: '11:00', operatorIds: ['op-3', 'op-5'],
  } })
  assert.equal(pair.status, 200, pair.payload.error)
  assert.deepEqual(pair.payload.stop.crew.map((seat) => seat.operatorId).sort(), ['op-3', 'op-5'])
  assert.equal(pair.payload.stop.baseMinutes, 120)
  assert.equal(pair.payload.stop.windowStart, '05:00')
  assert.equal(pair.payload.stop.windowEnd, '06:00')
  await api('/api/settings', { method: 'PATCH', body: { machineAssignment: true } })
  const loaders = await api('/api/stops', { method: 'POST', body: {
    date: addDays(today, 3), workflow: 'pushing', siteId: 'site-cedar', windowStart: '08:00', windowEnd: '10:00',
    operatorIds: ['op-1', 'op-2'], machines: { 'op-1': 'ld-12', 'op-2': 'ld-07' },
  } })
  assert.equal(loaders.status, 200, loaders.payload.error)
  assert.equal(loaders.payload.stop.windowStart, '08:00')
  assert.equal(loaders.payload.stop.windowEnd, '09:00')
  const double = await api('/api/stops', { method: 'POST', body: {
    date: addDays(today, 3), workflow: 'pushing', siteId: 'site-horizon', windowStart: '09:00', windowEnd: '11:00',
    operatorIds: ['op-3'], machines: { 'op-3': 'ld-12' },
  } })
  assert.equal(double.status, 200, double.payload.error)
  assert.equal(double.payload.stop.windowStart, '09:00')
  await api('/api/settings', { method: 'PATCH', body: { machineAssignment: false } })
})

test('a sander can cover two sites in the same window', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 4)
  await api('/api/settings', { method: 'PATCH', body: { machineAssignment: true } })
  const first = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'sanding', siteId: 'site-northgate', windowStart: '05:15', windowEnd: '06:00',
    operatorIds: ['op-4'], machines: { 'op-4': 'st-3' },
  } })
  const second = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'sanding', siteId: 'site-pinnacle', windowStart: '05:15', windowEnd: '06:00',
    operatorIds: ['op-4'], machines: { 'op-4': 'st-3' },
  } })
  assert.equal(first.status, 200, first.payload.error)
  assert.equal(second.status, 200, second.payload.error)
  await api('/api/settings', { method: 'PATCH', body: { machineAssignment: false } })
})

test('reorder leaves the bylaw warning on the card, and the trigger logs undelivered messages', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = today
  const copied = await api('/api/plan/copy', { method: 'POST', body: { date } })
  assert.equal(copied.status, 200, copied.payload.error)
  const river = copied.payload.stops.find((stop) => stop.siteName === 'Riverstone Apartments' && stop.workflow === 'pushing')
  const moved = await api(`/api/stops/${river.id}/move`, { method: 'POST', body: { direction: -1 } })
  assert.equal(moved.status, 200, moved.payload.error)
  assert.match(moved.payload.bylawWarning, /6:30 AM/)
  const above = copied.payload.stops.find((stop) => stop.siteId === 'site-northgate' && stop.workflow === 'pushing')
  const movedBack = await api(`/api/stops/${above.id}/move`, { method: 'POST', body: { direction: -1 } })
  assert.equal(movedBack.status, 200, movedBack.payload.error)
  const low = await api('/api/trigger', { method: 'POST', body: { date, decision: 'no_go', snow: 0.5 } })
  assert.equal(low.payload.result, 'no_go')
  assert.ok(low.payload.messages.every((message) => message.delivered === false))
  assert.ok(low.payload.messages.filter((message) => message.channel === 'sms').every((message) => message.simulated === true))
  assert.ok(low.payload.messages.filter((message) => message.channel === 'push').every((message) => message.simulated === false))
  assert.ok(low.payload.messages.every((message) => !/threshold/i.test(message.body)))
  const recorded = await api('/api/plan?date=' + date)
  assert.equal(recorded.payload.day.triggerResult, 'no_go')
  assert.equal(recorded.payload.day.snow, '0.5 in')
  assert.equal(recorded.payload.settings.snowThreshold, undefined)
  const missing = await api('/api/trigger', { method: 'POST', body: { date, snow: 0.5 } })
  assert.equal(missing.status, 400)
  const go = await api('/api/trigger', { method: 'POST', body: { date, decision: 'go', snow: 0.5 } })
  assert.equal(go.payload.result, 'go')
  assert.ok(go.payload.messages.some((message) => message.body.startsWith("It's a go. Get ready. Start") && message.channel === 'sms'))
  const backup = client()
  await backup('/api/auth/login', { method: 'POST', body: { email: 'backup@kakwa.example', password: 'spruce-backup-day' } })
  const again = await backup('/api/trigger', { method: 'POST', body: { date, decision: 'go', snow: 0.5 } })
  assert.equal(again.status, 200)
})

test('meters, tickets, and exports keep one occurrence and hide internal fields from the client sheet', async () => {
  const dispatcher = client()
  await dispatcher('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 6)
  await dispatcher('/api/settings', { method: 'PATCH', body: { machineAssignment: true } })
  const created = await dispatcher('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-northgate', windowStart: '05:00', windowEnd: '07:00',
    operatorIds: ['op-1', 'op-2'], machines: { 'op-1': 'ld-12', 'op-2': 'ld-07' },
  } })
  const stopId = created.payload.stop.id
  const go = await dispatcher('/api/trigger', { method: 'POST', body: { date, decision: 'go', snow: 2 } })
  assert.equal(go.status, 200, go.payload.error)
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
  await operator('/api/operator/shift', { method: 'POST', body: { date } })
  await operator('/api/operator/machine', { method: 'POST', body: { date, machineId: 'ld-12' } })
  const low = await operator('/api/meters/start', { method: 'POST', body: {
    date, machineId: 'ld-12', readings: { hours: 1000 }, temperature: -5, note: 'Snow',
  } })
  assert.equal(low.status, 400)
  assert.match(low.payload.error, /last meter/)
  const started = await operator('/api/meters/start', { method: 'POST', body: {
    date, machineId: 'ld-12', readings: { hours: 1204.6 }, temperature: -5, note: 'Snow',
  } })
  assert.equal(started.status, 200, started.payload.error)
  const earlyEnd = await operator('/api/meters/end', { method: 'POST', body: { date, machineId: 'ld-12', readings: { hours: 1200 } } })
  assert.equal(earlyEnd.status, 400)
  const ended = await operator('/api/meters/end', { method: 'POST', body: { date, machineId: 'ld-12', readings: { hours: 1210.1 } } })
  assert.equal(ended.status, 200)
  const quiet = await operator('/api/messages?date=' + date)
  assert.equal(quiet.payload.messages.filter((message) => message.kind === 'job_start').length, 0)
  await operator('/api/preference', { method: 'POST', body: { notifyJobEdges: true } })
  const reopen = await operator('/api/meters/start', { method: 'POST', body: {
    date, machineId: 'ld-12', readings: { hours: 1210.1 }, temperature: -5, note: 'Snow',
  } })
  assert.equal(reopen.status, 200, reopen.payload.error)
  const clocked = await operator('/api/operator/start', { method: 'POST', body: { stopId, temperature: -5, note: 'Snow' } })
  assert.equal(clocked.status, 200, clocked.payload.error)
  const stopped = await operator('/api/operator/stop', { method: 'POST', body: { stopId } })
  assert.equal(stopped.status, 200, stopped.payload.error)
  const noisy = await operator('/api/messages?date=' + date)
  const edge = noisy.payload.messages.find((message) => message.kind === 'job_end' && message.channel === 'push')
  assert.ok(edge)
  assert.match(edge.body, /That is the list/)
  assert.equal(edge.delivered, false)
  assert.equal(edge.simulated, false)
  const edgeText = noisy.payload.messages.find((message) => message.kind === 'job_end' && message.channel === 'sms')
  assert.equal(edgeText.simulated, true)
  assert.equal(edgeText.delivered, false)
  const sheet = await dispatcher('/api/export/dispatcher?date=' + date)
  const lines = sheet.payload.trim().split('\n')
  assert.equal(lines.length, 2)
  assert.match(lines[0], /billable_occurrences/)
  assert.match(lines[1], /Operator 1; Operator 2/)
  assert.match(lines[1], /,1,/)
  const clientSheet = await dispatcher('/api/clients/client-northgate/export')
  assert.doesNotMatch(clientSheet.payload, /Operator|LD-12|meter/)
  await dispatcher('/api/settings', { method: 'PATCH', body: { machineAssignment: false } })
  await operator('/api/preference', { method: 'POST', body: { notifyJobEdges: null } })
})

test('recovery shows a code and does not claim the email was sent', async () => {
  const api = client()
  const requested = await api('/api/auth/recovery/request', { method: 'POST', body: { email: 'operator2@kakwa.example' } })
  assert.equal(requested.payload.delivered, false)
  assert.match(requested.payload.notice, /not sent/)
  const signed = await api('/api/auth/recovery/verify', { method: 'POST', body: { email: 'operator2@kakwa.example', code: requested.payload.code } })
  assert.equal(signed.payload.user.operatorLabel, 'Operator 2')
})

test('haul meter toggles stay unconfirmed until someone sets them', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const truck = catalog.payload.machines.find((machine) => machine.id === 'ht-2')
  assert.equal(truck.trackHours, null)
  assert.equal(truck.trackKm, null)
  const saved = await api('/api/machines/ht-5', { method: 'PATCH', body: {
    code: 'HT-5', type: 'haul_truck', implement: 'Haul truck', trackHours: false, trackKm: true, lastKm: 1000,
  } })
  assert.equal(saved.payload.trackHours, false)
  assert.equal(saved.payload.trackKm, true)
})

test('copy and clear stay on one plan, and a duration change retimes the following steps', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const site = catalog.payload.sites.find((item) => item.id === 'site-northgate')
  const pinnacle = catalog.payload.sites.find((item) => item.id === 'site-pinnacle')
  await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...site, pushMinutes: 120 } })
  await api('/api/sites/site-pinnacle', { method: 'PATCH', body: { ...pinnacle, pushMinutes: 120 } })
  const source = addDays(today, 8)
  const dest = addDays(today, 9)
  const empty = addDays(today, 10)
  try {
    const first = await api('/api/stops', { method: 'POST', body: {
      date: source, workflow: 'pushing', siteId: 'site-northgate', windowStart: '05:00', windowEnd: '07:00', operatorIds: ['op-2'],
    } })
    assert.equal(first.status, 200, first.payload.error)
    const second = await api('/api/stops', { method: 'POST', body: {
      date: source, workflow: 'pushing', siteId: 'site-pinnacle', windowStart: '07:00', windowEnd: '09:30', operatorIds: ['op-2'],
    } })
    assert.equal(second.status, 200, second.payload.error)
    assert.equal(second.payload.stop.windowStart, '07:00')
    const sand = await api('/api/stops', { method: 'POST', body: {
      date: source, workflow: 'sanding', siteId: 'site-cedar', windowStart: '08:00', windowEnd: '10:00', operatorIds: ['op-4'],
    } })
    assert.equal(sand.status, 200, sand.payload.error)
    const kept = await api('/api/stops', { method: 'POST', body: {
      date: dest, workflow: 'sanding', siteId: 'site-horizon', windowStart: '09:00', windowEnd: '11:00', operatorIds: ['op-4'],
    } })
    assert.equal(kept.status, 200, kept.payload.error)
    const replaced = await api('/api/stops', { method: 'POST', body: {
      date: dest, workflow: 'pushing', siteId: 'site-riverstone', windowStart: '06:30', windowEnd: '08:30', operatorIds: ['op-2'],
    } })
    assert.equal(replaced.status, 200, replaced.payload.error)
    const missing = await api('/api/plan/copy-from', { method: 'POST', body: { date: dest, workflow: 'pushing', fromDate: empty } })
    assert.equal(missing.status, 400)
    assert.match(missing.payload.error, /no pushing stops/)
    const still = await api('/api/plan?date=' + dest)
    assert.equal(still.payload.stops.filter((stop) => stop.workflow === 'pushing').length, 1)
    const copied = await api('/api/plan/copy-from', { method: 'POST', body: { date: dest, workflow: 'pushing', fromDate: source } })
    assert.equal(copied.status, 200, copied.payload.error)
    assert.deepEqual(copied.payload.stops.filter((stop) => stop.workflow === 'pushing').map((stop) => stop.siteId), ['site-northgate', 'site-pinnacle'])
    assert.deepEqual(copied.payload.stops.filter((stop) => stop.workflow === 'sanding').map((stop) => stop.siteId), ['site-horizon'])
    const sourcePlan = await api('/api/plan?date=' + source)
    assert.equal(sourcePlan.payload.stops.filter((stop) => stop.workflow === 'sanding').length, 1)
    const cleared = await api('/api/plan/clear', { method: 'POST', body: { date: dest, workflow: 'pushing' } })
    assert.equal(cleared.status, 200, cleared.payload.error)
    assert.equal(cleared.payload.stops.filter((stop) => stop.workflow === 'pushing').length, 0)
    assert.equal(cleared.payload.stops.filter((stop) => stop.workflow === 'sanding').length, 1)
    const shorten = await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...site, pushMinutes: 60 } })
    assert.equal(shorten.status, 200, shorten.payload.error)
    const moved = await api('/api/stops/' + first.payload.stop.id, { method: 'PATCH', body: { operatorIds: ['op-2'] } })
    assert.equal(moved.status, 200, moved.payload.error)
    const retimed = await api('/api/plan?date=' + source)
    const chain = retimed.payload.stops.filter((stop) => stop.workflow === 'pushing')
    assert.equal(chain[0].windowEnd, '06:00')
    assert.equal(chain[1].windowStart, '06:00')
    await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...site, pushMinutes: 120 } })
    const restored = await api('/api/stops/' + first.payload.stop.id, { method: 'PATCH', body: { operatorIds: ['op-2'] } })
    assert.equal(restored.status, 200, restored.payload.error)
    const back = await api('/api/plan?date=' + source)
    assert.equal(back.payload.stops.filter((stop) => stop.workflow === 'pushing')[1].windowStart, '07:00')
    assert.equal(back.payload.stops.filter((stop) => stop.workflow === 'sanding').length, 1)
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...site, pushMinutes: 120 } })
    await api('/api/sites/site-pinnacle', { method: 'PATCH', body: pinnacle })
  }
})

test('a new site starts after the previous one, and an unknown duration is two hours', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const created = await api('/api/sites', { method: 'POST', body: {
    name: 'Bare Lot', address: '1 Bare St', phone: '',
    windowStart: '', windowEnd: '', bylawEarliest: '',
    area: '', defaultSand: '', hazards: '', notes: '',
    pushTag: 'automatic', sandTag: 'off', haulTag: 'off',
  } })
  assert.equal(created.status, 200, created.payload.error)
  const date = addDays(today, 11)
  const armed = await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })
  assert.equal(armed.status, 200, armed.payload.error)
  const first = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: created.payload.id, operatorIds: ['op-2'],
  } })
  assert.equal(first.status, 200, first.payload.error)
  assert.equal(first.payload.stop.windowStart, '05:00')
  assert.equal(first.payload.stop.windowEnd, '07:00')
  const second = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-pinnacle', operatorIds: ['op-2'],
  } })
  assert.equal(second.status, 200, second.payload.error)
  assert.equal(second.payload.stop.windowStart, '07:00')
  assert.equal(second.payload.stop.windowEnd, '09:30')
  const concurrent = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-3'],
  } })
  assert.equal(concurrent.status, 200, concurrent.payload.error)
  assert.equal(concurrent.payload.stop.windowStart, '05:00')
  const shifted = await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '06:00' } })
  assert.equal(shifted.status, 200, shifted.payload.error)
  const chain = shifted.payload.stops.filter((stop) => stop.workflow === 'pushing' && stop.crew.some((seat) => seat.operatorId === 'op-2'))
  assert.equal(chain[0].windowStart, '06:00')
  assert.equal(chain[0].windowEnd, '08:00')
  assert.equal(chain[1].windowStart, '08:00')
  assert.equal(chain[1].windowEnd, '10:30')
})

test('a site and a plan stop save with no client', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const created = await api('/api/sites', { method: 'POST', body: {
    name: 'No Client Lot', address: '9 None St', phone: '780-555-0199',
    windowStart: '05:00', windowEnd: '07:00', bylawEarliest: '',
    area: '', defaultSand: '', hazards: '', notes: '',
    pushTag: 'automatic', sandTag: 'off', haulTag: 'off',
  } })
  assert.equal(created.status, 200, created.payload.error)
  assert.equal(created.payload.clientId, '')
  const missing = await api('/api/sites/' + created.payload.id, { method: 'PATCH', body: {
    ...created.payload, clientId: 'missing-client', name: 'No Client Lot',
  } })
  assert.equal(missing.status, 200, missing.payload.error)
  assert.equal(missing.payload.clientId, '')
  const date = addDays(today, 12)
  const added = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: created.payload.id, operatorIds: ['op-2'],
  } })
  assert.equal(added.status, 200, added.payload.error)
  const plan = await api('/api/plan?date=' + date)
  assert.equal(plan.status, 200, plan.payload.error)
  assert.equal(plan.payload.stops[0].siteName, 'No Client Lot')
  const saved = await api('/api/stops/' + added.payload.stop.id, { method: 'PATCH', body: { operatorIds: ['op-2'] } })
  assert.equal(saved.status, 200, saved.payload.error)
  assert.equal(saved.payload.stop.clientName, '')
})

test('copy offers only the last five dates that have stops for that plan', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const pushingDates = [20, 21, 22, 23, 24, 25].map((offset) => addDays(today, offset))
  for (const date of pushingDates) {
    const added = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-2'],
    } })
    assert.equal(added.status, 200, added.payload.error)
  }
  const sandOnly = addDays(today, 26)
  const sand = await api('/api/stops', { method: 'POST', body: {
    date: sandOnly, workflow: 'sanding', siteId: 'site-cedar', operatorIds: ['op-4'],
  } })
  assert.equal(sand.status, 200, sand.payload.error)
  const night = await api('/api/stops', { method: 'POST', body: {
    date: addDays(today, 25), shift: 'night', workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-3'],
  } })
  assert.equal(night.status, 200, night.payload.error)
  const none = await api('/api/plan?date=2020-01-01')
  assert.deepEqual(none.payload.copyDates, { pushing: [], sanding: [], hauling: [] })
  const dest = addDays(today, 30)
  const kept = await api('/api/stops', { method: 'POST', body: {
    date: dest, workflow: 'sanding', siteId: 'site-horizon', operatorIds: ['op-4'],
  } })
  assert.equal(kept.status, 200, kept.payload.error)
  const plan = await api('/api/plan?date=' + dest)
  assert.deepEqual(plan.payload.copyDates.pushing, [...pushingDates].reverse().slice(0, 5))
  assert.equal(plan.payload.copyDates.pushing.includes(sandOnly), false)
  assert.equal(plan.payload.copyDates.pushing.includes(pushingDates[0]), false)
  assert.equal(plan.payload.copyDates.sanding[0], sandOnly)
  assert.equal(plan.payload.copyDates.hauling.includes(sandOnly), false)
  const copied = await api('/api/plan/copy-from', { method: 'POST', body: {
    date: dest, workflow: 'pushing', fromDate: pushingDates[5],
  } })
  assert.equal(copied.status, 200, copied.payload.error)
  assert.deepEqual(copied.payload.stops.filter((stop) => stop.workflow === 'pushing').map((stop) => stop.siteId), ['site-northgate'])
  assert.deepEqual(copied.payload.stops.filter((stop) => stop.workflow === 'sanding').map((stop) => stop.siteId), ['site-horizon'])
})

test('a haul is the site the snow leaves, with no dump site', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 31)
  const added = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'hauling', siteId: 'site-northgate',
    travelMinutes: 25, loadMinutes: 20, unloadMinutes: 20, operatorIds: ['op-2'],
  } })
  assert.equal(added.status, 200, added.payload.error)
  assert.equal(added.payload.stop.siteId, 'site-northgate')
  assert.equal(added.payload.stop.fromSiteId, '')
  assert.equal(added.payload.stop.windowStart, '05:00')
  assert.equal(added.payload.stop.windowEnd, '07:00')
  assert.equal(added.payload.stop.travelMinutes, 25)
  const saved = await api('/api/stops/' + added.payload.stop.id, { method: 'PATCH', body: {
    travelMinutes: 30, loadMinutes: 20, unloadMinutes: 20, operatorIds: ['op-2'],
  } })
  assert.equal(saved.status, 200, saved.payload.error)
  assert.equal(saved.payload.stop.fromSiteId, '')
  assert.equal(saved.payload.stop.windowEnd, '07:00')
  const open = await api('/api/sites', { method: 'POST', body: {
    name: 'Open Yard', address: '2 Open St', pushTag: 'off', sandTag: 'off', haulTag: 'automatic',
    windowStart: '', windowEnd: '', pushMinutes: '', sandMinutes: '', haulMinutes: '',
  } })
  const timed = await api('/api/stops', { method: 'POST', body: {
    date: addDays(today, 33), workflow: 'hauling', siteId: open.payload.id,
    travelMinutes: 25, loadMinutes: 20, unloadMinutes: 20, operatorIds: ['op-6'],
  } })
  assert.equal(timed.status, 200, timed.payload.error)
  assert.equal(timed.payload.stop.windowEnd, '06:05')
})

test('teams run at the same time, and a switch frees an operator early', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const horizon = catalog.payload.sites.find((site) => site.id === 'site-horizon')
  try {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120, sandMinutes: 25 } })
    await api('/api/sites/site-horizon', { method: 'PATCH', body: { ...horizon, pushMinutes: 60 } })
    const date = addDays(today, 32)
    const first = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', releaseAt: '06:30', operatorIds: ['op-1'],
    } })
    assert.equal(first.status, 200, first.payload.error)
    assert.equal(first.payload.stop.windowStart, '05:00')
    assert.equal(first.payload.stop.windowEnd, '07:00')
    const followed = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-pinnacle', operatorIds: ['op-1'],
    } })
    assert.equal(followed.status, 200, followed.payload.error)
    assert.equal(followed.payload.stop.windowStart, '06:30')
    assert.equal(followed.payload.stop.windowEnd, '09:00')
    assert.deepEqual(followed.payload.stop.crew.map((seat) => seat.operatorId), ['op-1'])
    const added = await api('/api/plan/team', { method: 'POST', body: { date, workflow: 'pushing' } })
    assert.equal(added.status, 200, added.payload.error)
    assert.deepEqual(added.payload.teams.pushing, [1, 2])
    const side = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-horizon', team: 2, operatorIds: ['op-3'],
    } })
    assert.equal(side.status, 200, side.payload.error)
    assert.equal(side.payload.stop.team, 2)
    assert.equal(side.payload.stop.windowStart, '05:00')
    assert.equal(side.payload.stop.windowEnd, '06:00')
    const switched = await api('/api/stops/' + first.payload.stop.id + '/release', { method: 'POST', body: {
      operatorId: 'op-1', at: '06:00', toTeam: 2,
    } })
    assert.equal(switched.status, 200, switched.payload.error)
    const seat = switched.payload.stops.find((stop) => stop.id === first.payload.stop.id).crew[0]
    assert.equal(seat.releaseAt, '06:00')
    const handed = switched.payload.stops.find((stop) => stop.siteId === 'site-pinnacle')
    assert.equal(handed.crew.some((item) => item.operatorId === 'op-1'), false)
    const home = switched.payload.stops.find((stop) => stop.siteId === 'site-horizon')
    assert.equal(home.crew.some((item) => item.operatorId === 'op-1'), false)
    const freed = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-cedar', team: 2,
    } })
    assert.equal(freed.status, 200, freed.payload.error)
    assert.equal(freed.payload.stop.windowStart, '06:00')
    assert.deepEqual(freed.payload.stop.crew.map((item) => item.operatorId).sort(), ['op-1', 'op-3'])
    const sand = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'sanding', siteId: 'site-northgate', operatorIds: ['op-4'],
    } })
    assert.equal(sand.status, 200, sand.payload.error)
    assert.equal(sand.payload.stop.windowEnd, '05:25')
    const moved = await api('/api/stops/' + freed.payload.stop.id + '/team', { method: 'POST', body: { team: 1 } })
    assert.equal(moved.status, 200, moved.payload.error)
    const chain = moved.payload.stops.filter((stop) => stop.workflow === 'pushing' && stop.team === 1).map((stop) => stop.siteId)
    assert.deepEqual(chain, ['site-northgate', 'site-pinnacle', 'site-cedar'])
    const cedar = moved.payload.stops.find((stop) => stop.siteId === 'site-cedar')
    assert.equal(cedar.crew.some((item) => item.operatorId === 'op-1'), false)
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-horizon', { method: 'PATCH', body: horizon })
  }
})

test('starting crew blocks only another team’s starters, and a switch does not lock that choice', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 35)
  const first = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1'],
  } })
  assert.equal(first.status, 200, first.payload.error)
  const added = await api('/api/plan/team', { method: 'POST', body: { date, workflow: 'pushing' } })
  assert.equal(added.status, 200, added.payload.error)
  const side = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-horizon', team: 2, operatorIds: ['op-2'],
  } })
  assert.equal(side.status, 200, side.payload.error)
  const blocked = await api('/api/plan/crew', { method: 'POST', body: {
    date, workflow: 'pushing', team: 2, operatorIds: ['op-1'],
  } })
  assert.equal(blocked.status, 400)
  assert.match(blocked.payload.error, /already starts on Team 1/)
  assert.match(blocked.payload.error, /Switch Job/)
  const switched = await api('/api/stops/' + first.payload.stop.id + '/release', { method: 'POST', body: {
    operatorId: 'op-1', at: '06:00', toTeam: 2,
  } })
  assert.equal(switched.status, 200, switched.payload.error)
  const retarget = await api('/api/plan/crew', { method: 'POST', body: {
    date, workflow: 'pushing', team: 2, operatorIds: ['op-4'],
  } })
  assert.equal(retarget.status, 200, retarget.payload.error)
  assert.deepEqual(retarget.payload.teamCrew.pushing['2'].map((seat) => seat.operatorId), ['op-4'])
  const still = await api('/api/plan/crew', { method: 'POST', body: {
    date, workflow: 'pushing', team: 2, operatorIds: ['op-1'],
  } })
  assert.equal(still.status, 400)
  assert.match(still.payload.error, /already starts on Team 1/)
  const changed = await api('/api/plan/crew', { method: 'POST', body: {
    date, workflow: 'pushing', team: 1, operatorIds: ['op-3'],
  } })
  assert.equal(changed.status, 200, changed.payload.error)
  assert.deepEqual(changed.payload.teamCrew.pushing['1'].map((seat) => seat.operatorId), ['op-3'])
  const moved = await api('/api/plan/crew', { method: 'POST', body: {
    date, workflow: 'pushing', team: 2, operatorIds: ['op-1'],
  } })
  assert.equal(moved.status, 200, moved.payload.error)
  assert.deepEqual(moved.payload.teamCrew.pushing['2'].map((seat) => seat.operatorId), ['op-1'])
})

test('a dispatcher can stop a triggered day, and the operator clocks in on a claimed machine', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 36)
  const first = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1'],
  } })
  assert.equal(first.status, 200, first.payload.error)
  const second = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-pinnacle',
  } })
  assert.equal(second.status, 200, second.payload.error)
  const early = await api('/api/plan/stop', { method: 'POST', body: { date } })
  assert.equal(early.status, 400)
  assert.match(early.payload.error, /Pull the trigger/)
  const go = await api('/api/trigger', { method: 'POST', body: { date, decision: 'go', snow: 3 } })
  assert.equal(go.payload.result, 'go')
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
  const before = await operator('/api/operator?date=' + date)
  const waiting = before.payload.stops.find((stop) => stop.siteId === 'site-northgate')
  assert.equal(waiting.started, false)
  assert.equal(waiting.clockInLabel, '')
  const catalog = await api('/api/catalog')
  const hours = catalog.payload.machines.find((machine) => machine.id === 'ld-19').lastHours
  const opened = await openOperatorShift(operator, { date, machineId: 'ld-19', hours })
  assert.equal(opened.payload.stops[0].crew.find((seat) => seat.operatorId === 'op-1').machineId, 'ld-19')
  const clocked = await operator('/api/operator/start', { method: 'POST', body: {
    stopId: first.payload.stop.id, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(clocked.status, 200, clocked.payload.error)
  const after = await operator('/api/operator?date=' + date)
  const started = after.payload.stops.find((stop) => stop.siteId === 'site-northgate')
  assert.equal(started.started, true)
  assert.equal(started.clockedIn, true)
  assert.match(started.clockInLabel, /\d/)
  const denied = await operator('/api/plan/stop', { method: 'POST', body: { date } })
  assert.equal(denied.status, 403)
  const stopped = await api('/api/plan/stop', { method: 'POST', body: { date } })
  assert.equal(stopped.status, 200, stopped.payload.error)
  assert.ok(stopped.payload.day.stoppedAt)
  const late = await operator('/api/operator/start', { method: 'POST', body: { stopId: second.payload.stop.id } })
  assert.equal(late.status, 400)
  assert.match(late.payload.error, /The day is stopped/)
})

test('pulling the trigger starts only the shift that was chosen', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 37)
  const morning = await api('/api/stops', { method: 'POST', body: {
    date, shift: 'morning', workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1'],
  } })
  assert.equal(morning.status, 200, morning.payload.error)
  const night = await api('/api/stops', { method: 'POST', body: {
    date, shift: 'night', workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-2'],
  } })
  assert.equal(night.status, 200, night.payload.error)
  const go = await api('/api/trigger', { method: 'POST', body: { date, shift: 'morning', decision: 'go' } })
  assert.equal(go.payload.result, 'go')
  const day = await api('/api/plan?date=' + date + '&shift=morning')
  const other = await api('/api/plan?date=' + date + '&shift=night')
  assert.equal(day.payload.day.triggerResult, 'go')
  assert.equal(day.payload.day.snow, null)
  assert.equal(other.payload.day?.triggerResult || '', '')
  assert.equal(other.payload.stops.length, 1)
})

test('a leave time puts the same site back later as a return', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 38)
  const first = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1'], releaseAt: '06:00',
  } })
  assert.equal(first.status, 200, first.payload.error)
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
  const denied = await operator('/api/stops/' + first.payload.stop.id + '/return', { method: 'POST', body: {} })
  assert.equal(denied.status, 403)
  const back = await api('/api/stops/' + first.payload.stop.id + '/return', { method: 'POST', body: {} })
  assert.equal(back.status, 200, back.payload.error)
  const stops = back.payload.stops.filter((stop) => stop.workflow === 'pushing')
  const again = stops.find((stop) => stop.isReturn)
  assert.equal(again.siteId, 'site-northgate')
  assert.equal(again.returnOf, first.payload.stop.id)
  assert.equal(again.windowStart, '06:00')
  assert.equal(again.windowEnd, '07:00')
  assert.notEqual(again.id, first.payload.stop.id)
  const repeat = await api('/api/stops/' + first.payload.stop.id + '/return', { method: 'POST', body: {} })
  assert.equal(repeat.status, 400)
  assert.match(repeat.payload.error, /already on the plan/)
})

test('the operator opens the shift then freely starts and stops any site', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 39)
  const first = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1'],
  } })
  assert.equal(first.status, 200, first.payload.error)
  const second = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-pinnacle',
  } })
  assert.equal(second.status, 200, second.payload.error)
  const go = await api('/api/trigger', { method: 'POST', body: { date, decision: 'go', snow: 3 } })
  assert.equal(go.payload.result, 'go')
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
  const begin = await operator('/api/operator?date=' + date)
  assert.equal(begin.payload.shiftStep.step, 'go')
  assert.match(begin.payload.shiftStep.startLabel, /AM|PM/)
  const startedShift = await operator('/api/operator/shift', { method: 'POST', body: { date } })
  assert.equal(startedShift.payload.shiftStep.step, 'machine')
  const claimed = await operator('/api/operator/machine', { method: 'POST', body: { date, machineId: 'ld-19' } })
  assert.equal(claimed.payload.shiftStep.step, 'open-shift')
  const reading = await operator('/api/meters/start', { method: 'POST', body: {
    date, machineId: 'ld-19', readings: { hours: 1102.4 }, temperature: -10, note: 'Blowing snow',
  } })
  assert.equal(reading.status, 200, reading.payload.error)
  assert.equal(reading.payload.shiftStep.step, 'active')
  assert.equal(reading.payload.day.weatherTemp, -10)
  assert.equal(reading.payload.day.weatherNote, 'Blowing snow')
  const started = await operator('/api/operator/start', { method: 'POST', body: {
    stopId: first.payload.stop.id, temperature: -9, note: 'Blowing snow',
  } })
  assert.equal(started.status, 200, started.payload.error)
  assert.equal(started.payload.shiftStep.step, 'on-site')
  assert.equal(started.payload.shiftStep.site.id, first.payload.stop.id)
  assert.equal(started.payload.day.weatherTemp, -9)
  const stopped = await operator('/api/operator/stop', { method: 'POST', body: { stopId: first.payload.stop.id } })
  assert.equal(stopped.status, 200, stopped.payload.error)
  assert.equal(stopped.payload.shiftStep.step, 'active')
  const finished = stopped.payload.stops.find((stop) => stop.id === first.payload.stop.id)
  assert.equal(finished.clockedIn, false)
  assert.match(finished.startedLabel, /AM|PM/)
  assert.match(finished.endedLabel, /AM|PM/)
  const next = await operator('/api/operator/start', { method: 'POST', body: {
    stopId: second.payload.stop.id, temperature: -9, note: 'Blowing snow',
  } })
  assert.equal(next.status, 200, next.payload.error)
  assert.equal(next.payload.shiftStep.site.siteName.includes('Pinnacle'), true)
  const back = await api(`/api/stops/${first.payload.stop.id}/return`, { method: 'POST', body: {} })
  assert.equal(back.status, 400)
})

test('a switch can move to another team or be canceled', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 40)
  const catalog = await api('/api/catalog')
  const site = (id) => catalog.payload.sites.find((item) => item.id === id)
  const north = site('site-northgate')
  const pinnacle = site('site-pinnacle')
  const horizon = site('site-horizon')
  const cedar = site('site-cedar')
  await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 60 } })
  await api('/api/sites/site-pinnacle', { method: 'PATCH', body: { ...pinnacle, pushMinutes: 120 } })
  await api('/api/sites/site-horizon', { method: 'PATCH', body: { ...horizon, pushMinutes: 180 } })
  await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, pushMinutes: 180 } })
  const first = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1'] } })
  const second = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-pinnacle' } })
  await api('/api/plan/team', { method: 'POST', body: { date, workflow: 'pushing' } })
  await api('/api/plan/team', { method: 'POST', body: { date, workflow: 'pushing' } })
  const other = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-2'], team: 2 } })
  const third = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-cedar', operatorIds: ['op-3'], team: 3 } })
  const switched = await api(`/api/stops/${first.payload.stop.id}/release`, { method: 'POST', body: { operatorId: 'op-1', at: '07:00', toTeam: 2 } })
  assert.equal(switched.status, 200, switched.payload.error)
  const early = switched.payload.stops.find((stop) => stop.id === first.payload.stop.id)
  const current = switched.payload.stops.find((stop) => stop.id === second.payload.stop.id)
  const joined = switched.payload.stops.find((stop) => stop.id === other.payload.stop.id)
  assert.equal(early.crew[0].hideSwitch, true)
  assert.equal(early.crew[0].releaseAt, '')
  assert.equal(current.crew.some((seat) => seat.operatorId === 'op-1' && seat.releaseAt === '07:00' && seat.switchTo === 2), true)
  assert.equal(joined.crew.some((seat) => seat.operatorId === 'op-1'), true)
  const changed = await api(`/api/stops/${second.payload.stop.id}/release`, { method: 'POST', body: { operatorId: 'op-1', at: '06:00', toTeam: 3 } })
  assert.equal(changed.status, 200, changed.payload.error)
  const source = changed.payload.stops.find((stop) => stop.id === first.payload.stop.id)
  const left = changed.payload.stops.find((stop) => stop.id === second.payload.stop.id)
  const destination = changed.payload.stops.find((stop) => stop.id === third.payload.stop.id)
  const former = changed.payload.stops.find((stop) => stop.id === other.payload.stop.id)
  assert.equal(source.crew[0].releaseAt, '06:00')
  assert.equal(source.crew[0].switchTo, 3)
  assert.equal(left.crew.some((seat) => seat.operatorId === 'op-1'), false)
  assert.equal(destination.crew.some((seat) => seat.operatorId === 'op-1'), true)
  assert.equal(former.crew.some((seat) => seat.operatorId === 'op-1'), false)
  const canceled = await api(`/api/stops/${first.payload.stop.id}/release`, { method: 'POST', body: { operatorId: 'op-1', cancel: true } })
  assert.equal(canceled.status, 200, canceled.payload.error)
  assert.equal(canceled.payload.stops.find((stop) => stop.id === first.payload.stop.id).crew[0].releaseAt, '')
  assert.equal(canceled.payload.stops.find((stop) => stop.id === second.payload.stop.id).crew.some((seat) => seat.operatorId === 'op-1'), true)
  assert.equal(canceled.payload.stops.find((stop) => stop.id === third.payload.stop.id).crew.some((seat) => seat.operatorId === 'op-1'), false)
  await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
  await api('/api/sites/site-pinnacle', { method: 'PATCH', body: pinnacle })
  await api('/api/sites/site-horizon', { method: 'PATCH', body: horizon })
  await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
})

test('a site locks only after work has begun', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 41)
  const first = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1'] } })
  const second = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-pinnacle' } })
  const third = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-horizon' } })
  const fourth = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-cedar' } })
  const released = await api('/api/trigger', { method: 'POST', body: { date, decision: 'go' } })
  assert.equal(released.status, 200, released.payload.error)
  const afterGo = await api('/api/plan?date=' + date)
  const waiting = afterGo.payload.stops.find((stop) => stop.id === fourth.payload.stop.id)
  assert.equal(waiting.status, 'go')
  assert.equal(waiting.startedAt, '')
  const edited = await api(`/api/stops/${fourth.payload.stop.id}`, { method: 'PATCH', body: { releaseAt: '12:00' } })
  assert.equal(edited.status, 200, edited.payload.error)
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
  const catalog = await api('/api/catalog')
  const hours = catalog.payload.machines.find((machine) => machine.id === 'ld-19').lastHours
  await openOperatorShift(operator, { date, machineId: 'ld-19', hours })
  const started = await operator('/api/operator/start', { method: 'POST', body: {
    stopId: first.payload.stop.id, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(started.status, 200, started.payload.error)
  await operator('/api/operator/stop', { method: 'POST', body: { stopId: first.payload.stop.id } })
  const next = await operator('/api/operator/start', { method: 'POST', body: {
    stopId: second.payload.stop.id, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(next.status, 200, next.payload.error)
  const locked = await api(`/api/stops/${second.payload.stop.id}`, { method: 'PATCH', body: { note: 'too late' } })
  assert.equal(locked.status, 400)
  assert.match(locked.payload.error, /begun/)
  const removed = await api(`/api/stops/${first.payload.stop.id}`, { method: 'DELETE' })
  assert.equal(removed.status, 400)
  const blocked = await api(`/api/stops/${third.payload.stop.id}/move`, { method: 'POST', body: { direction: -1 } })
  assert.equal(blocked.status, 400)
  const moved = await api(`/api/stops/${fourth.payload.stop.id}/move`, { method: 'POST', body: { direction: -1 } })
  assert.equal(moved.status, 200, moved.payload.error)
  const placed = await api('/api/plan?date=' + date)
  const still = placed.payload.stops.find((stop) => stop.id === third.payload.stop.id)
  const open = await api(`/api/stops/${third.payload.stop.id}`, { method: 'PATCH', body: { releaseAt: still.windowEnd } })
  assert.equal(open.status, 200, open.payload.error)
  assert.equal(open.payload.stop.releaseAt, still.windowEnd)
  const dropped = await api(`/api/stops/${fourth.payload.stop.id}`, { method: 'DELETE' })
  assert.equal(dropped.status, 200, dropped.payload.error)
  const plan = await api('/api/plan?date=' + date)
  assert.equal(plan.payload.stops.some((stop) => stop.id === fourth.payload.stop.id), false)
  const kept = plan.payload.stops.find((stop) => stop.id === third.payload.stop.id)
  assert.equal(kept.releaseAt, kept.windowEnd)
  assert.equal(plan.payload.stops.find((stop) => stop.id === second.payload.stop.id).startedAt !== '', true)
})

test('choosing crew refuses an operator already on another plan at the same time', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 44)
  for (const workflow of ['pushing', 'sanding', 'hauling']) {
    const started = await api('/api/plan/start', { method: 'POST', body: { date, workflow, start: '05:00' } })
    assert.equal(started.status, 200, started.payload.error)
  }
  const pushing = await api('/api/plan/crew', { method: 'POST', body: { date, workflow: 'pushing', team: 1, operatorIds: ['op-1'] } })
  assert.equal(pushing.status, 200, pushing.payload.error)
  const sanding = await api('/api/plan/crew', { method: 'POST', body: { date, workflow: 'sanding', team: 1, operatorIds: ['op-1'] } })
  assert.equal(sanding.status, 400)
  assert.match(sanding.payload.error, /Operator 1 is already on Pushing/)
  const hauling = await api('/api/plan/crew', { method: 'POST', body: { date, workflow: 'hauling', team: 1, operatorIds: ['op-1'] } })
  assert.equal(hauling.status, 400)
  assert.match(hauling.payload.error, /already on Pushing/)
  const later = await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'sanding', start: '12:00' } })
  assert.equal(later.status, 200, later.payload.error)
  const after = await api('/api/plan/crew', { method: 'POST', body: { date, workflow: 'sanding', team: 1, operatorIds: ['op-1'] } })
  assert.equal(after.status, 200, after.payload.error)
  const back = await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'sanding', start: '05:00' } })
  assert.equal(back.status, 400)
  assert.match(back.payload.error, /already on Pushing/)

  const dated = addDays(today, 45)
  const push = await api('/api/stops', { method: 'POST', body: { date: dated, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-2'] } })
  assert.equal(push.status, 200, push.payload.error)
  const blocked = await api('/api/stops', { method: 'POST', body: {
    date: dated, workflow: 'hauling', siteId: 'site-northgate', operatorIds: ['op-2'], travelMinutes: 20, loadMinutes: 20, unloadMinutes: 20,
  } })
  assert.equal(blocked.status, 409)
  assert.match(blocked.payload.error, /busy in that window/)
  assert.equal(blocked.payload.conflicts?.[0]?.operatorId, 'op-2')
  const choices = await api(`/api/choices?date=${dated}&workflow=sanding&start=05:00&end=07:00`)
  const person = choices.payload.operators.find((item) => item.id === 'op-2')
  assert.equal(person.state, 'taken')
  assert.equal(person.onPlan, true)
  assert.equal(person.where, 'Pushing')
  const night = await api('/api/stops', { method: 'POST', body: { date: dated, shift: 'night', workflow: 'sanding', siteId: 'site-cedar', operatorIds: ['op-2'] } })
  assert.equal(night.status, 200, night.payload.error)
})

test('adding a site with a busy operator offers conflict resolutions', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 73)
  assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
  assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'sanding', start: '05:00' } })).status, 200)
  const push = await api('/api/stops', {
    method: 'POST',
    body: { date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-3', 'op-4'] },
  })
  assert.equal(push.status, 200, push.payload.error)
  const blocked = await api('/api/stops', {
    method: 'POST',
    body: { date, workflow: 'sanding', siteId: 'site-northgate', operatorIds: ['op-4', 'op-2'] },
  })
  assert.equal(blocked.status, 409, blocked.payload.error)
  assert.ok(Array.isArray(blocked.payload.conflicts))
  const hit = blocked.payload.conflicts.find((row) => row.operatorId === 'op-4')
  assert.ok(hit)
  assert.equal(hit.otherStopId, push.payload.stop.id)
  assert.equal(hit.sameWorkflow, false)
  const added = await api('/api/stops', {
    method: 'POST',
    body: {
      date, workflow: 'sanding', siteId: 'site-northgate', operatorIds: ['op-4', 'op-2'],
      resolutions: [{
        operatorId: 'op-4',
        otherStopId: push.payload.stop.id,
        action: 'remove-other',
      }],
    },
  })
  assert.equal(added.status, 200, added.payload.error)
  const plan = await api(`/api/plan?date=${date}`)
  const horizon = plan.payload.stops.find((stop) => stop.id === push.payload.stop.id)
  const north = plan.payload.stops.find((stop) => stop.id === added.payload.stop.id)
  assert.ok(!horizon.crew.some((seat) => seat.operatorId === 'op-4'))
  assert.ok(horizon.crew.some((seat) => seat.operatorId === 'op-3'))
  assert.ok(north.crew.some((seat) => seat.operatorId === 'op-4'))
  assert.ok(north.crew.some((seat) => seat.operatorId === 'op-2'))
})

test('choices keeps operator picking usable across overnight and equal windows', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 71)
  const missing = await api(`/api/choices?date=${date}&workflow=pushing&start=&end=`)
  assert.equal(missing.status, 400)
  assert.match(missing.payload.error, /Enter a start and an end/)
  const overnight = await api(`/api/choices?date=${date}&workflow=pushing&start=23:30&end=00:30`)
  assert.equal(overnight.status, 200, overnight.payload.error)
  assert.ok(overnight.payload.operators.length)
  const equal = await api(`/api/choices?date=${date}&workflow=pushing&start=05:00&end=05:00`)
  assert.equal(equal.status, 200, equal.payload.error)
  assert.ok(equal.payload.operators.length)
})

test('toggling down to a free concurrent operator still loads choices', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 72)
  assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
  const first = await api('/api/stops', {
    method: 'POST',
    body: { date, workflow: 'pushing', siteId: 'site-northgate', windowStart: '05:00', windowEnd: '07:00', operatorIds: ['op-1', 'op-2'] },
  })
  assert.equal(first.status, 200, first.payload.error)
  // Same window the client sends after deselecting the previous crew and keeping a free third.
  const free = await api(`/api/choices?date=${date}&workflow=pushing&start=05:00&end=07:00`)
  assert.equal(free.status, 200, free.payload.error)
  const op3 = free.payload.operators.find((item) => item.id === 'op-3')
  assert.equal(op3.state, 'free')
  const chained = await api(`/api/choices?date=${date}&workflow=pushing&start=07:00&end=08:00`)
  assert.equal(chained.status, 200, chained.payload.error)
  const coming = chained.payload.operators.find((item) => item.id === 'op-1')
  assert.ok(coming.state === 'free' || coming.state === 'coming')
})

test('a go is one get-ready message, and a bylaw hold names the site', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const shared = addDays(today, 46)
  await api('/api/stops', { method: 'POST', body: { date: shared, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-2'] } })
  await api('/api/stops', { method: 'POST', body: { date: shared, workflow: 'pushing', siteId: 'site-pinnacle' } })
  const together = await api('/api/trigger', { method: 'POST', body: { date: shared, decision: 'go' } })
  assert.equal(together.status, 200, together.payload.error)
  const ready = together.payload.messages.filter((message) => message.channel === 'sms' && message.kind === 'go')
  assert.equal(ready.length, 2)
  assert.ok(ready.every((message) => message.body === "It's a go. Get ready. Start 5:00 AM."))
  assert.ok(ready.every((message) => !/Northgate|Pinnacle/.test(message.body)))
  const held = addDays(today, 47)
  await api('/api/plan/start', { method: 'POST', body: { date: held, workflow: 'pushing', start: '05:00' } })
  await api('/api/stops', { method: 'POST', body: { date: held, workflow: 'pushing', siteId: 'site-riverstone', operatorIds: ['op-3'] } })
  const early = await api('/api/trigger', { method: 'POST', body: { date: held, decision: 'go' } })
  assert.equal(early.status, 200, early.payload.error)
  const goNote = early.payload.messages.filter((message) => message.channel === 'sms' && message.kind === 'go')
  const holdNote = early.payload.messages.filter((message) => message.channel === 'sms' && message.kind === 'hold')
  assert.equal(goNote.length, 1)
  assert.equal(goNote[0].body, "It's a go. Get ready. Start 6:30 AM.")
  assert.equal(holdNote.length, 1)
  assert.match(holdNote[0].body, /Riverstone Apartments/)
  assert.match(holdNote[0].body, /Noise bylaw/)
})

test('a site comment is kept when the operator stops or reports a breakdown', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const done = addDays(today, 48)
  const finished = await api('/api/stops', { method: 'POST', body: {
    date: done, workflow: 'hauling', siteId: 'site-horizon', operatorIds: ['op-7'],
    travelMinutes: 20, loadMinutes: 15, unloadMinutes: 20,
  } })
  assert.equal(finished.status, 200, finished.payload.error)
  const go = await api('/api/trigger', { method: 'POST', body: { date: done, decision: 'go' } })
  assert.equal(go.status, 200, go.payload.error)
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator7@kakwa.example', password: 'operator-7-day' } })
  await openOperatorShift(operator, { date: done, machineId: 'ht-2' })
  const started = await operator('/api/operator/start', { method: 'POST', body: {
    stopId: finished.payload.stop.id, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(started.status, 200, started.payload.error)
  const complete = await operator('/api/operator/stop', { method: 'POST', body: {
    stopId: finished.payload.stop.id, comment: 'Gate was iced',
  } })
  assert.equal(complete.status, 200, complete.payload.error)
  const saved = await api('/api/plan?date=' + done)
  const noted = saved.payload.stops.find((stop) => stop.id === finished.payload.stop.id)
  assert.equal(noted.driverNote, 'Gate was iced')

  const held = addDays(today, 49)
  const partialStop = await api('/api/stops', { method: 'POST', body: {
    date: held, workflow: 'hauling', siteId: 'site-pinnacle', operatorIds: ['op-6'],
    travelMinutes: 20, loadMinutes: 15, unloadMinutes: 20,
  } })
  assert.equal(partialStop.status, 200, partialStop.payload.error)
  await api('/api/trigger', { method: 'POST', body: { date: held, decision: 'go' } })
  const other = client()
  await other('/api/auth/login', { method: 'POST', body: { email: 'operator6@kakwa.example', password: 'operator-6-day' } })
  await openOperatorShift(other, { date: held, machineId: 'ht-2' })
  await other('/api/operator/start', { method: 'POST', body: {
    stopId: partialStop.payload.stop.id, temperature: -8, note: 'Clear and cold',
  } })
  const partial = await other('/api/operator/stop', { method: 'POST', body: {
    stopId: partialStop.payload.stop.id, comment: '',
  } })
  assert.equal(partial.status, 200, partial.payload.error)
  const afterPartial = await api('/api/plan?date=' + held)
  const open = afterPartial.payload.stops.find((stop) => stop.id === partialStop.payload.stop.id)
  assert.equal(open.driverNote, '')
  assert.equal(open.startedAt !== '', true)

  const broken = addDays(today, 50)
  const swapStop = await api('/api/stops', { method: 'POST', body: {
    date: broken, workflow: 'hauling', siteId: 'site-lakeland', operatorIds: ['op-7'],
    travelMinutes: 20, loadMinutes: 15, unloadMinutes: 20,
  } })
  assert.equal(swapStop.status, 200, swapStop.payload.error)
  await api('/api/trigger', { method: 'POST', body: { date: broken, decision: 'go' } })
  await openOperatorShift(operator, { date: broken, machineId: 'ht-2' })
  await operator('/api/operator/start', { method: 'POST', body: {
    stopId: swapStop.payload.stop.id, temperature: -8, note: 'Clear and cold',
  } })
  const swap = await operator('/api/breakdown', { method: 'POST', body: {
    stopId: swapStop.payload.stop.id, toMachineId: 'ht-5', note: 'Swap machine', siteComment: 'Hydraulic leak',
    starting: { km: 1001 },
  } })
  assert.equal(swap.status, 200, swap.payload.error)
  assert.match(swap.payload.driverNote, /Hydraulic leak/)
  assert.match(swap.payload.driverNote, /HT-2/)
})

test('a finished swap stays on the current site with the new machine', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator3@kakwa.example', password: 'operator-3-day' } })
  const alone = addDays(today, 51)
  const only = await api('/api/stops', { method: 'POST', body: {
    date: alone, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-3'],
  } })
  assert.equal(only.status, 200, only.payload.error)
  assert.equal((await api('/api/trigger', { method: 'POST', body: { date: alone, decision: 'go' } })).status, 200)
  const catalog = await api('/api/catalog')
  const hoursOf = (id) => catalog.payload.machines.find((machine) => machine.id === id).lastHours
  await openOperatorShift(operator, { date: alone, machineId: 'ld-19', hours: hoursOf('ld-19') })
  assert.equal((await operator('/api/operator/start', { method: 'POST', body: {
    stopId: only.payload.stop.id, temperature: -8, note: 'Clear and cold',
  } })).status, 200)
  const swapped = await operator('/api/breakdown', { method: 'POST', body: {
    stopId: only.payload.stop.id, toMachineId: 'ld-12', ending: { hours: hoursOf('ld-19') + 1 }, starting: { hours: hoursOf('ld-12') },
  } })
  assert.equal(swapped.status, 200, swapped.payload.error)
  const stayed = await operator('/api/operator?date=' + alone)
  assert.equal(stayed.payload.shiftStep.step, 'on-site')
  assert.equal(stayed.payload.shiftStep.machine.id, 'ld-12')
  assert.equal(stayed.payload.shiftStep.site.id, only.payload.stop.id)
  const repeat = await operator('/api/meters/start', { method: 'POST', body: {
    date: alone, machineId: 'ld-12', readings: { hours: hoursOf('ld-12') + 5 }, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(repeat.status, 400)
  assert.match(repeat.payload.error, /open meter/)

  const later = addDays(today, 52)
  const first = await api('/api/stops', { method: 'POST', body: {
    date: later, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-3'],
  } })
  const second = await api('/api/stops', { method: 'POST', body: {
    date: later, workflow: 'pushing', siteId: 'site-pinnacle',
  } })
  assert.equal(first.status, 200, first.payload.error)
  assert.equal(second.status, 200, second.payload.error)
  assert.equal((await api('/api/trigger', { method: 'POST', body: { date: later, decision: 'go' } })).status, 200)
  const fresh = await api('/api/catalog')
  const laterHours = (id) => fresh.payload.machines.find((machine) => machine.id === id).lastHours
  await openOperatorShift(operator, { date: later, machineId: 'ld-19', hours: laterHours('ld-19') })
  assert.equal((await operator('/api/operator/start', { method: 'POST', body: {
    stopId: first.payload.stop.id, temperature: -8, note: 'Clear and cold',
  } })).status, 200)
  assert.equal((await operator('/api/operator/stop', { method: 'POST', body: {
    stopId: first.payload.stop.id,
  } })).status, 200)
  assert.equal((await operator('/api/operator/start', { method: 'POST', body: {
    stopId: second.payload.stop.id, temperature: -8, note: 'Clear and cold',
  } })).status, 200)
  const moved = await operator('/api/breakdown', { method: 'POST', body: {
    stopId: second.payload.stop.id,
    toMachineId: 'ld-12',
    ending: { hours: laterHours('ld-19') + 1 },
    starting: { hours: laterHours('ld-12') },
  } })
  assert.equal(moved.status, 200, moved.payload.error)
  const onSite = await operator('/api/operator?date=' + later)
  assert.equal(onSite.payload.shiftStep.step, 'on-site')
  assert.equal(onSite.payload.shiftStep.machine.code, 'LD-12')
  assert.equal(onSite.payload.shiftStep.site.siteName.includes('Pinnacle'), true)
  const plan = await api('/api/plan?date=' + later)
  const doneSeat = plan.payload.stops.find((stop) => stop.id === first.payload.stop.id).crew[0]
  const liveSeat = plan.payload.stops.find((stop) => stop.id === second.payload.stop.id).crew.find((seat) => seat.operatorId === 'op-3')
  assert.equal(doneSeat.machineId, 'ld-12')
  assert.equal(liveSeat.machineId, 'ld-12')
})

test('an operator timeline follows the switch time, not the other team’s start', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const site = (id) => catalog.payload.sites.find((item) => item.id === id)
  const horizon = site('site-horizon')
  const north = site('site-northgate')
  const pinnacle = site('site-pinnacle')
  const river = site('site-riverstone')
  const date = addDays(today, 53)
  try {
    await api('/api/sites/site-horizon', { method: 'PATCH', body: { ...horizon, pushMinutes: 260 } })
    await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })
    await api('/api/sites/site-pinnacle', { method: 'PATCH', body: { ...pinnacle, pushMinutes: 150 } })
    await api('/api/sites/site-riverstone', { method: 'PATCH', body: { ...river, pushMinutes: 120 } })
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '15:00' } })).status, 200)
    assert.equal((await api('/api/plan/team', { method: 'POST', body: { date, workflow: 'pushing' } })).status, 200)
    assert.equal((await api('/api/plan/crew', { method: 'POST', body: { date, workflow: 'pushing', team: 1, operatorIds: ['op-1'] } })).status, 200)
    assert.equal((await api('/api/plan/crew', { method: 'POST', body: { date, workflow: 'pushing', team: 2, operatorIds: ['op-4'] } })).status, 200)
    const filler = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-horizon', team: 1 } })
    const northgate = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-northgate', team: 1 } })
    const first = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-pinnacle', team: 2 } })
    const second = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-riverstone', team: 2 } })
    assert.equal(filler.status, 200, filler.payload.error)
    assert.equal(northgate.status, 200, northgate.payload.error)
    assert.equal(first.status, 200, first.payload.error)
    assert.equal(second.status, 200, second.payload.error)
    const switched = await api(`/api/stops/${second.payload.stop.id}/release`, { method: 'POST', body: { operatorId: 'op-4', at: '19:30', toTeam: 1 } })
    assert.equal(switched.status, 200, switched.payload.error)
    const operator = client()
    await operator('/api/auth/login', { method: 'POST', body: { email: 'operator4@kakwa.example', password: 'operator-4-day' } })
    const view = await operator('/api/operator?date=' + date)
    assert.equal(view.status, 200, view.payload.error)
    const stops = view.payload.stops
    assert.deepEqual(stops.map((stop) => stop.siteName), ['Pinnacle Industrial', 'Riverstone Apartments', 'Northgate Plaza'])
    assert.equal(stops[0].windowLabel, '3:00 PM–5:30 PM')
    assert.equal(stops[1].windowLabel, '5:30 PM–7:30 PM')
    assert.equal(stops[2].windowStart, '19:20')
    assert.equal(stops[2].expectedStart, '19:30')
    assert.equal(stops[2].joinTeam, 1)
    assert.equal(stops[0].joinTeam, '')
    assert.equal(stops[1].joinTeam, '')
  } finally {
    await api('/api/sites/site-horizon', { method: 'PATCH', body: horizon })
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-pinnacle', { method: 'PATCH', body: pinnacle })
    await api('/api/sites/site-riverstone', { method: 'PATCH', body: river })
  }
})

test('clear all plans keeps the catalog and accounts', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const morning = addDays(today, 42)
  const night = addDays(today, 43)
  await api('/api/stops', { method: 'POST', body: { date: morning, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1'] } })
  await api('/api/trigger', { method: 'POST', body: { date: morning, decision: 'go' } })
  await api('/api/stops', { method: 'POST', body: { date: night, shift: 'night', workflow: 'pushing', siteId: 'site-pinnacle', operatorIds: ['op-2'] } })
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
  const refused = await operator('/api/plan/clear-all', { method: 'POST', body: {} })
  assert.equal(refused.status, 403)
  const cleared = await api('/api/plan/clear-all', { method: 'POST', body: {} })
  assert.equal(cleared.status, 200, cleared.payload.error)
  const day = await api('/api/plan?date=' + morning)
  const late = await api('/api/plan?date=' + night + '&shift=night')
  assert.equal(day.payload.stops.length, 0)
  assert.equal(day.payload.day, null)
  assert.equal(late.payload.stops.length, 0)
  const catalog = await api('/api/catalog')
  assert.equal(catalog.payload.sites.some((site) => site.id === 'site-northgate'), true)
  assert.equal(catalog.payload.operators.some((person) => person.id === 'op-1'), true)
  assert.equal(catalog.payload.machines.some((machine) => machine.id === 'ld-19'), true)
  const home = await api('/api/me')
  assert.equal(home.payload.user.role, 'dispatcher')
})

test('notify tells an operator to move, and the go call stays separate', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 54)
  const first = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-5'] } })
  assert.equal(first.status, 200, first.payload.error)
  const second = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-pinnacle' } })
  assert.equal(second.status, 200, second.payload.error)
  const go = await api('/api/trigger', { method: 'POST', body: { date, decision: 'go' } })
  assert.equal(go.status, 200, go.payload.error)
  const ready = go.payload.messages.filter((message) => message.kind === 'go')
  assert.ok(ready.length >= 2)
  assert.ok(ready.every((message) => message.body.startsWith("It's a go. Get ready. Start")))
  assert.ok(ready.every((message) => !message.body.includes('Move to')))
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator5@kakwa.example', password: 'operator-5-day' } })
  try {
    const started = await operator('/api/clock', { method: 'POST', body: { stopId: first.payload.stop.id, edge: 'in' } })
    assert.equal(started.status, 200, started.payload.error)
    const quiet = await operator('/api/messages?date=' + date)
    assert.equal(quiet.payload.messages.filter((message) => message.kind === 'job_end').length, 0)
    await operator('/api/preference', { method: 'POST', body: { notifyJobEdges: true } })
    const ended = await operator('/api/clock', { method: 'POST', body: { stopId: first.payload.stop.id, edge: 'out' } })
    assert.equal(ended.status, 200, ended.payload.error)
    const noisy = await operator('/api/messages?date=' + date)
    const move = noisy.payload.messages.find((message) => message.kind === 'job_end' && message.channel === 'push')
    assert.match(move.body, /Move to Pinnacle Industrial/)
    assert.equal(move.delivered, false)
    assert.equal(move.simulated, false)
    const text = noisy.payload.messages.find((message) => message.kind === 'job_end' && message.channel === 'sms')
    assert.equal(text.body, move.body)
    assert.equal(text.simulated, true)
    assert.equal(text.delivered, false)
  } finally {
    await operator('/api/preference', { method: 'POST', body: { notifyJobEdges: null } })
  }
})

test('a push is delivered only when the phone subscribed', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const missed = addDays(today, 55)
  const open = await api('/api/stops', { method: 'POST', body: { date: missed, workflow: 'sanding', siteId: 'site-cedar', operatorIds: ['op-6'] } })
  assert.equal(open.status, 200, open.payload.error)
  const held = await api('/api/trigger', { method: 'POST', body: { date: missed, decision: 'go' } })
  assert.equal(held.status, 200, held.payload.error)
  const unread = held.payload.messages.filter((message) => message.channel === 'push')
  assert.ok(unread.length > 0)
  assert.ok(unread.every((message) => message.delivered === false && message.simulated === false))
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator6@kakwa.example', password: 'operator-6-day' } })
  const endpoint = 'https://example.com/kakwa-push-test'
  const subscribed = await operator('/api/push/subscribe', { method: 'POST', body: { endpoint, keys: { p256dh: 'test-key', auth: 'test-auth' } } })
  assert.equal(subscribed.status, 200, subscribed.payload.error)
  assert.equal(subscribed.payload.delivered, false)
  const date = addDays(today, 56)
  const stop = await api('/api/stops', { method: 'POST', body: { date, workflow: 'sanding', siteId: 'site-cedar', operatorIds: ['op-6'] } })
  assert.equal(stop.status, 200, stop.payload.error)
  process.env.KAKWA_PUSH_SINK = '1'
  try {
    const go = await api('/api/trigger', { method: 'POST', body: { date, decision: 'go' } })
    assert.equal(go.status, 200, go.payload.error)
    const push = go.payload.messages.find((message) => message.channel === 'push' && message.kind === 'go' && message.operatorId === 'op-6')
    const sms = go.payload.messages.find((message) => message.channel === 'sms' && message.kind === 'go' && message.operatorId === 'op-6')
    assert.equal(push.delivered, true)
    assert.equal(push.simulated, false)
    assert.equal(sms.delivered, false)
    assert.equal(sms.simulated, true)
    assert.equal(push.body, sms.body)
  } finally {
    delete process.env.KAKWA_PUSH_SINK
    db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint)
  }
})

test('a team switch is pushed even when move notices are silent', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const site = (id) => catalog.payload.sites.find((item) => item.id === id)
  const horizon = site('site-horizon')
  const north = site('site-northgate')
  const pinnacle = site('site-pinnacle')
  const river = site('site-riverstone')
  const date = addDays(today, 57)
  try {
    await api('/api/sites/site-horizon', { method: 'PATCH', body: { ...horizon, pushMinutes: 260 } })
    await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })
    await api('/api/sites/site-pinnacle', { method: 'PATCH', body: { ...pinnacle, pushMinutes: 150 } })
    await api('/api/sites/site-riverstone', { method: 'PATCH', body: { ...river, pushMinutes: 120 } })
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '15:00' } })).status, 200)
    assert.equal((await api('/api/plan/team', { method: 'POST', body: { date, workflow: 'pushing' } })).status, 200)
    assert.equal((await api('/api/plan/crew', { method: 'POST', body: { date, workflow: 'pushing', team: 1, operatorIds: ['op-1'] } })).status, 200)
    assert.equal((await api('/api/plan/crew', { method: 'POST', body: { date, workflow: 'pushing', team: 2, operatorIds: ['op-7'] } })).status, 200)
    assert.equal((await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-horizon', team: 1 } })).status, 200)
    assert.equal((await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-northgate', team: 1 } })).status, 200)
    assert.equal((await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-pinnacle', team: 2 } })).status, 200)
    const second = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-riverstone', team: 2 } })
    assert.equal(second.status, 200, second.payload.error)
    const go = await api('/api/trigger', { method: 'POST', body: { date, decision: 'go' } })
    assert.equal(go.status, 200, go.payload.error)
    const switched = await api(`/api/stops/${second.payload.stop.id}/release`, { method: 'POST', body: { operatorId: 'op-7', at: '19:30', toTeam: 1 } })
    assert.equal(switched.status, 200, switched.payload.error)
    const log = await api('/api/messages?date=' + date)
    const note = log.payload.messages.find((message) => message.kind === 'switch' && message.channel === 'push' && message.operatorId === 'op-7')
    assert.equal(note.body, 'Switch to team 1 at 7:30 PM.')
    assert.equal(note.delivered, false)
    assert.equal(note.simulated, false)
    const text = log.payload.messages.find((message) => message.kind === 'switch' && message.channel === 'sms' && message.operatorId === 'op-7')
    assert.equal(text.body, note.body)
    assert.equal(text.simulated, true)
    assert.equal(text.delivered, false)
    const setting = await api('/api/catalog')
    assert.equal(setting.payload.settings.jobEdgeNotify, 'silent')
  } finally {
    await api('/api/sites/site-horizon', { method: 'PATCH', body: horizon })
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-pinnacle', { method: 'PATCH', body: pinnacle })
    await api('/api/sites/site-riverstone', { method: 'PATCH', body: river })
  }
})

test('each operator starts the shift, and a plan change keeps the machine they already chose', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 58)
  const added = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-2'],
  } })
  assert.equal(added.status, 200, added.payload.error)
  const later = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-pinnacle', operatorIds: ['op-1', 'op-2'],
  } })
  assert.equal(later.status, 200, later.payload.error)
  assert.equal((await api('/api/trigger', { method: 'POST', body: { date, decision: 'go' } })).status, 200)
  const first = client()
  const second = client()
  await first('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
  await second('/api/auth/login', { method: 'POST', body: { email: 'operator2@kakwa.example', password: 'operator-2-day' } })
  const waiting = await second('/api/operator?date=' + date)
  assert.equal(waiting.payload.shiftStep.step, 'go')
  assert.equal((await first('/api/operator/shift', { method: 'POST', body: { date } })).status, 200)
  const claimed = await first('/api/operator/machine', { method: 'POST', body: { date, machineId: 'ld-19' } })
  assert.equal(claimed.payload.shiftStep.step, 'open-shift')
  assert.equal(claimed.payload.stops.length, 2)
  const still = await second('/api/operator?date=' + date)
  assert.equal(still.payload.shiftStep.step, 'go')
  const refreshed = await first('/api/operator?date=' + date)
  assert.equal(refreshed.payload.shiftStep.step, 'open-shift')
  const crew = await api('/api/plan/crew', { method: 'POST', body: { date, workflow: 'pushing', team: 1, operatorIds: ['op-1', 'op-2'] } })
  assert.equal(crew.status, 200, crew.payload.error)
  const after = await first('/api/operator?date=' + date)
  assert.equal(after.payload.shiftStep.step, 'open-shift')
  assert.notEqual(after.payload.shiftStep.step, 'machine')
})

test('a custom single-op duration keeps its base when another operator is added, and a return keeps only the time left', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 59)
  const added = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-3'], releaseAt: '06:00',
  } })
  assert.equal(added.status, 200, added.payload.error)
  const timed = await api('/api/stops/' + added.payload.stop.id, { method: 'PATCH', body: { baseMinutes: 90, releaseAt: '06:00' } })
  assert.equal(timed.status, 200, timed.payload.error)
  assert.equal(timed.payload.stop.windowEnd, '06:30')
  assert.equal(timed.payload.stop.baseMinutes, 90)
  const crew = await api('/api/plan/crew', { method: 'POST', body: { date, workflow: 'pushing', team: 1, operatorIds: ['op-3', 'op-4'] } })
  assert.equal(crew.status, 200, crew.payload.error)
  const kept = crew.payload.stops.find((stop) => stop.id === added.payload.stop.id)
  assert.equal(kept.crew.length, 2)
  assert.equal(kept.baseMinutes, 90)
  assert.equal(kept.windowEnd, '05:45')
  // Leave must be inside the crew-scaled wall (05:45), not the old single-op end.
  const released = await api('/api/stops/' + added.payload.stop.id, { method: 'PATCH', body: { baseMinutes: 90, releaseAt: '05:30' } })
  assert.equal(released.status, 200, released.payload.error)
  assert.equal(released.payload.stop.baseMinutes, 90)
  assert.equal(released.payload.stop.releaseAt, '05:30')
  const back = await api('/api/stops/' + added.payload.stop.id + '/return', { method: 'POST', body: {} })
  assert.equal(back.status, 200, back.payload.error)
  const again = back.payload.stops.find((stop) => stop.isReturn)
  assert.ok(again.windowStart)
  assert.ok(again.windowEnd)
})

test('turning notifications off removes the phone subscription', async () => {
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator5@kakwa.example', password: 'operator-5-day' } })
  const endpoint = 'https://example.com/kakwa-push-off'
  const subscribed = await operator('/api/push/subscribe', { method: 'POST', body: { endpoint, keys: { p256dh: 'test-key', auth: 'test-auth' } } })
  assert.equal(subscribed.status, 200, subscribed.payload.error)
  const off = await operator('/api/push/subscribe', { method: 'POST', body: { off: true } })
  assert.equal(off.status, 200, off.payload.error)
  assert.equal(off.payload.on, false)
  const again = await operator('/api/push/subscribe', { method: 'POST', body: { endpoint, keys: { p256dh: 'test-key', auth: 'test-auth' } } })
  assert.equal(again.payload.saved, true)
})

test('one operator stopping a shared site leaves the other there to keep working', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 60)
  const firstStop = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-2'],
  } })
  assert.equal(firstStop.status, 200, firstStop.payload.error)
  const secondStop = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-pinnacle', operatorIds: ['op-1', 'op-2'],
  } })
  assert.equal(secondStop.status, 200, secondStop.payload.error)
  const go = await api('/api/trigger', { method: 'POST', body: { date, decision: 'go', snow: 2 } })
  assert.equal(go.payload.result, 'go')
  const first = client()
  const second = client()
  await first('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
  await second('/api/auth/login', { method: 'POST', body: { email: 'operator2@kakwa.example', password: 'operator-2-day' } })
  const catalog = await api('/api/catalog')
  const hoursOf = (id) => catalog.payload.machines.find((machine) => machine.id === id).lastHours
  const firstStart = hoursOf('ld-19')
  const secondStart = hoursOf('ld-12')
  await openOperatorShift(first, { date, machineId: 'ld-19', hours: firstStart })
  await openOperatorShift(second, { date, machineId: 'ld-12', hours: secondStart })
  const northgate = firstStop.payload.stop.id
  const pinnacle = secondStop.payload.stop.id
  const started = await first('/api/operator/start', { method: 'POST', body: {
    stopId: northgate, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(started.status, 200, started.payload.error)
  await second('/api/operator/start', { method: 'POST', body: {
    stopId: northgate, temperature: -8, note: 'Clear and cold',
  } })
  const closed = await first('/api/operator/stop', { method: 'POST', body: { stopId: northgate } })
  assert.equal(closed.status, 200, closed.payload.error)
  assert.equal(closed.payload.shiftStep.step, 'active')
  const held = await second('/api/operator?date=' + date)
  assert.equal(held.payload.shiftStep.step, 'on-site')
  assert.equal(held.payload.shiftStep.site.id, northgate)
  assert.equal(held.payload.shiftStep.finishedBy.includes('Operator 1'), true)
  const stillHere = held.payload.stops.find((stop) => stop.id === northgate)
  assert.equal(stillHere.clockedIn, true)
  assert.equal(stillHere.crew.find((seat) => seat.operatorId === 'op-1').closedAt.length > 0, true)
  assert.equal(stillHere.crew.find((seat) => seat.operatorId === 'op-2').closedAt, '')
  const firstMeter = db.prepare(`SELECT end_reading FROM meter_stints WHERE operator_id = 'op-1' AND machine_id = 'ld-19' AND end_reading IS NULL LIMIT 1`).get()
  const secondMeter = db.prepare(`SELECT end_reading FROM meter_stints WHERE operator_id = 'op-2' AND machine_id = 'ld-12' AND end_reading IS NULL LIMIT 1`).get()
  assert.equal(firstMeter.end_reading, null)
  assert.equal(secondMeter.end_reading, null)
  const board = await api('/api/plan?date=' + date)
  const shared = board.payload.stops.find((stop) => stop.id === northgate)
  assert.equal(shared.endedAt || '', '')
  const moved = await first('/api/operator/start', { method: 'POST', body: {
    stopId: pinnacle, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(moved.status, 200, moved.payload.error)
  assert.equal(moved.payload.shiftStep.site.id, pinnacle)
  const still = await second('/api/operator?date=' + date)
  assert.equal(still.payload.shiftStep.step, 'on-site')
  assert.equal(still.payload.shiftStep.site.id, northgate)
  const follow = await second('/api/operator/stop', { method: 'POST', body: { stopId: northgate } })
  assert.equal(follow.status, 200, follow.payload.error)
  assert.equal(follow.payload.shiftStep.step, 'active')
  const own = await second('/api/operator/start', { method: 'POST', body: {
    stopId: pinnacle, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(own.status, 200, own.payload.error)
  assert.equal(own.payload.shiftStep.site.siteName.includes('Pinnacle'), true)
})

test('a shared site keeps its own Start Stop intervals per operator', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 61)
  const catalog = await api('/api/catalog')
  const hoursOf = (id) => catalog.payload.machines.find((machine) => machine.id === id).lastHours
  const firstStart = hoursOf('ld-19')
  const secondStart = hoursOf('ld-07')
  const firstStop = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-1', 'op-2'],
  } })
  assert.equal(firstStop.status, 200, firstStop.payload.error)
  const secondStop = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-cedar', operatorIds: ['op-1', 'op-2'],
  } })
  assert.equal(secondStop.status, 200, secondStop.payload.error)
  const go = await api('/api/trigger', { method: 'POST', body: { date, decision: 'go', snow: 2 } })
  assert.equal(go.payload.result, 'go')
  const first = client()
  const second = client()
  await first('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
  await second('/api/auth/login', { method: 'POST', body: { email: 'operator2@kakwa.example', password: 'operator-2-day' } })
  await openOperatorShift(first, { date, machineId: 'ld-19', hours: firstStart })
  await openOperatorShift(second, { date, machineId: 'ld-07', hours: secondStart })
  const horizon = firstStop.payload.stop.id
  const cedar = secondStop.payload.stop.id
  assert.equal((await first('/api/operator/start', { method: 'POST', body: {
    stopId: horizon, temperature: -8, note: 'Clear and cold',
  } })).status, 200)
  await second('/api/operator/start', { method: 'POST', body: {
    stopId: horizon, temperature: -8, note: 'Clear and cold',
  } })
  const closed = await first('/api/operator/stop', { method: 'POST', body: { stopId: horizon } })
  assert.equal(closed.status, 200, closed.payload.error)
  const held = await second('/api/operator?date=' + date)
  assert.equal(held.payload.shiftStep.step, 'on-site')
  assert.equal(held.payload.shiftStep.site.id, horizon)
  assert.equal(held.payload.shiftStep.finishedBy.includes('Operator 1'), true)
  const shown = held.payload.stops.find((stop) => stop.id === horizon)
  assert.equal(shown.clockedIn, true)
  const blocked = await second('/api/meters/start', { method: 'POST', body: {
    date, machineId: 'ld-07', readings: { hours: secondStart }, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(blocked.status, 400)
  assert.match(blocked.payload.error, /open meter/i)
  const follow = await second('/api/operator/stop', { method: 'POST', body: { stopId: horizon } })
  assert.equal(follow.status, 200, follow.payload.error)
  assert.equal(follow.payload.shiftStep.step, 'active')
  const started = await second('/api/operator/start', { method: 'POST', body: {
    stopId: cedar, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(started.status, 200, started.payload.error)
  assert.equal(started.payload.shiftStep.site.siteName.includes('Cedar'), true)
})

test('a site past its planned finish tells the operator to move on', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = today
  const added = await api('/api/stops', { method: 'POST', body: {
    date, shift: 'night', workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-6'],
  } })
  assert.equal(added.status, 200, added.payload.error)
  const minute = zonedMinutes()
  const end = minute === 0 ? 0 : minute
  const start = end > 0 ? end - 1 : 0
  db.prepare('UPDATE stops SET window_start = ?, window_end = ? WHERE id = ?').run(start, end, added.payload.stop.id)
  const go = await api('/api/trigger', { method: 'POST', body: { date, shift: 'night', decision: 'go', snow: 1 } })
  assert.equal(go.payload.result, 'go')
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator6@kakwa.example', password: 'operator-6-day' } })
  const catalog = await api('/api/catalog')
  const hours = catalog.payload.machines.find((machine) => machine.id === 'ld-07').lastHours
  assert.equal((await operator('/api/operator/shift', { method: 'POST', body: { date, shift: 'night' } })).status, 200)
  assert.equal((await operator('/api/operator/machine', { method: 'POST', body: { date, shift: 'night', machineId: 'ld-07' } })).status, 200)
  const opened = await operator('/api/meters/start', { method: 'POST', body: {
    date, shift: 'night', machineId: 'ld-07', readings: { hours }, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(opened.status, 200, opened.payload.error)
  const started = await operator('/api/operator/start', { method: 'POST', body: {
    stopId: added.payload.stop.id, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(started.status, 200, started.payload.error)
  const due = await operator('/api/operator?date=' + date + '&shift=night')
  assert.equal(due.payload.shiftStep.step, 'on-site')
  const leave = due.payload.boundaries.find((item) => item.kind === 'leave')
  assert.match(leave.text, /It is time to move on\. Horizon School should be finished\./)
  assert.equal(due.payload.overdue, null)
  const logged = await api('/api/messages?date=' + date + '&shift=night')
  const notices = logged.payload.messages.filter((message) => (message.kind === 'overdue' || message.kind === 'move') && message.operatorId === 'op-6')
  assert.equal(notices.length, 0)
  const again = await operator('/api/operator?date=' + date + '&shift=night')
  assert.equal(again.payload.boundaries.find((item) => item.kind === 'leave').text, leave.text)
})

test('winter clocks stay on UTC-6, including December', () => {
  const winterAfternoon = new Date('2026-01-15T21:00:00Z')
  assert.equal(zonedMinutes(winterAfternoon), 15 * 60)
  assert.equal(zonedDate(winterAfternoon), '2026-01-15')
  const december = new Date('2026-12-05T21:00:00Z')
  assert.equal(zonedMinutes(december), 15 * 60)
  assert.equal(zonedDate(december), '2026-12-05')
  assert.equal(labelClock('2026-12-05T21:00:00.000Z'), '3:00 PM')
  assert.equal(zonedDate(new Date('2026-12-05T04:30:00Z')), '2026-12-04')
  assert.equal(zonedMinutes(new Date('2026-12-05T04:30:00Z')), 22 * 60 + 30)
  const leave = edmontonInstant('2026-12-05', 12 * 60 + 48)
  assert.equal(leave.toISOString(), '2026-12-05T18:48:00.000Z')
  const stamp = edmontonStamp('2026-12-05', 12 * 60 + 48)
  assert.equal(stamp.iso, '2026-12-05T12:48:00-06:00')
  assert.equal(stamp.epoch, leave.getTime())
  assert.equal(edmontonInstant('2026-12-05', 1470).toISOString(), edmontonInstant('2026-12-06', 30).toISOString())
})

test('starting a shared site leaves the other operator on Start Shift', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 62)
  const added = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-1', 'op-2'],
  } })
  assert.equal(added.status, 200, added.payload.error)
  assert.equal((await api('/api/trigger', { method: 'POST', body: { date, decision: 'go' } })).status, 200)
  const first = client()
  const second = client()
  await first('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
  await second('/api/auth/login', { method: 'POST', body: { email: 'operator2@kakwa.example', password: 'operator-2-day' } })
  const catalog = await api('/api/catalog')
  const hours = catalog.payload.machines.find((machine) => machine.id === 'ld-19').lastHours
  await openOperatorShift(second, { date, machineId: 'ld-19', hours })
  const started = await second('/api/operator/start', { method: 'POST', body: {
    stopId: added.payload.stop.id, temperature: -8, note: 'Clear and cold',
  } })
  assert.equal(started.status, 200, started.payload.error)
  assert.equal(started.payload.shiftStep.step, 'on-site')
  const waiting = await first('/api/operator?date=' + date)
  assert.equal(waiting.payload.shiftStep.step, 'go')
  const joined = await first('/api/operator/shift', { method: 'POST', body: { date } })
  assert.equal(joined.status, 200, joined.payload.error)
  assert.equal(joined.payload.shiftStep.step, 'machine')
  const claimed = await first('/api/operator/machine', { method: 'POST', body: { date, machineId: 'ld-12' } })
  assert.equal(claimed.status, 200, claimed.payload.error)
  assert.equal(claimed.payload.shiftStep.step, 'open-shift')
})

test('both operators still on the site are told to move on at UTC-6', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = today
  const added = await api('/api/stops', { method: 'POST', body: {
    date, shift: 'night', workflow: 'sanding', siteId: 'site-pinnacle', operatorIds: ['op-3', 'op-4'],
  } })
  assert.equal(added.status, 200, added.payload.error)
  const minute = zonedMinutes()
  db.prepare('UPDATE stops SET window_start = ?, window_end = ? WHERE id = ?').run(minute > 2 ? minute - 2 : 0, minute, added.payload.stop.id)
  const go = await api('/api/trigger', { method: 'POST', body: { date, shift: 'night', decision: 'go' } })
  assert.equal(go.status, 200, go.payload.error)
  const first = client()
  const second = client()
  await first('/api/auth/login', { method: 'POST', body: { email: 'operator3@kakwa.example', password: 'operator-3-day' } })
  await second('/api/auth/login', { method: 'POST', body: { email: 'operator4@kakwa.example', password: 'operator-4-day' } })
  const catalog = await api('/api/catalog')
  for (const [operator, machineId] of [[first, 'st-6'], [second, 'st-3']]) {
    const hours = catalog.payload.machines.find((machine) => machine.id === machineId).lastKm
    const shift = await operator('/api/operator/shift', { method: 'POST', body: { date, shift: 'night' } })
    assert.equal(shift.status, 200, shift.payload.error)
    const claimed = await operator('/api/operator/machine', { method: 'POST', body: { date, shift: 'night', machineId } })
    assert.equal(claimed.status, 200, claimed.payload.error)
    const opened = await operator('/api/meters/start', { method: 'POST', body: {
      date, shift: 'night', machineId, readings: { km: hours }, temperature: -8, note: 'Clear and cold',
    } })
    assert.equal(opened.status, 200, opened.payload.error)
    const started = await operator('/api/operator/start', { method: 'POST', body: {
      stopId: added.payload.stop.id, temperature: -8, note: 'Clear and cold',
    } })
    assert.equal(started.status, 200, started.payload.error)
  }
  const one = await first('/api/operator?date=' + date + '&shift=night')
  const two = await second('/api/operator?date=' + date + '&shift=night')
  const leave = one.payload.boundaries.find((item) => item.kind === 'leave')
  assert.match(leave.text, /It is time to move on\. Pinnacle/)
  assert.equal(two.payload.boundaries.find((item) => item.kind === 'leave').text, leave.text)
  assert.equal(one.payload.overdue, null)
  assert.equal(one.payload.shiftStep.finishAt, minute)
})

test('a go near the end tells signed-in operators to move on before they start the shift', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = today
  const added = await api('/api/stops', { method: 'POST', body: {
    date, shift: 'night', workflow: 'hauling', siteId: 'site-northgate', operatorIds: ['op-5', 'op-7'],
    travelMinutes: 10, loadMinutes: 10, unloadMinutes: 10,
  } })
  assert.equal(added.status, 200, added.payload.error)
  const end = zonedMinutes()
  const start = (end + 1440 - 60) % 1440
  db.prepare('UPDATE stops SET window_start = ?, window_end = ? WHERE id = ?').run(start, end, added.payload.stop.id)
  const go = await api('/api/trigger', { method: 'POST', body: { date, shift: 'night', decision: 'go' } })
  assert.equal(go.status, 200, go.payload.error)
  const first = client()
  const second = client()
  await first('/api/auth/login', { method: 'POST', body: { email: 'operator5@kakwa.example', password: 'operator-5-day' } })
  await second('/api/auth/login', { method: 'POST', body: { email: 'operator7@kakwa.example', password: 'operator-7-day' } })
  const one = await first('/api/operator?date=' + date + '&shift=night')
  const two = await second('/api/operator?date=' + date + '&shift=night')
  assert.equal(one.payload.shiftStep.step, 'go', one.payload.shiftStep.step)
  assert.equal(two.payload.shiftStep.step, 'go')
  assert.equal(one.payload.moveOn.finishAt, end)
  assert.equal(two.payload.moveOn.finishAt, end)
  const leave = one.payload.boundaries.find((item) => item.kind === 'leave')
  assert.match(leave.text, /It is time to move on\. Northgate/)
  assert.equal(leave.iso.endsWith('-06:00'), true)
  assert.equal(two.payload.boundaries.find((item) => item.kind === 'leave').text, leave.text)
  assert.equal(one.payload.overdue, null)
})

test('an operator plan keeps evening sites ahead of times after midnight', async () => {
  const origin = shiftOrigin([30, 90, 23 * 60 + 30])
  assert.equal(origin, 23 * 60 + 30)
  assert.deepEqual([23 * 60 + 30, 30, 90].map((minute) => shiftMinute(minute, origin)), [23 * 60 + 30, 1470, 1530])
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const site = (id) => catalog.payload.sites.find((item) => item.id === id)
  const horizon = site('site-horizon')
  const cedar = site('site-cedar')
  const lakeland = site('site-lakeland')
  const date = addDays(today, 64)
  try {
    assert.equal((await api('/api/sites/site-horizon', { method: 'PATCH', body: { ...horizon, pushMinutes: 60 } })).status, 200)
    assert.equal((await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, pushMinutes: 60 } })).status, 200)
    assert.equal((await api('/api/sites/site-lakeland', { method: 'PATCH', body: { ...lakeland, pushMinutes: 60 } })).status, 200)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '23:30' } })).status, 200)
    const first = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-1'] } })
    const second = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-cedar' } })
    const third = await api('/api/stops', { method: 'POST', body: { date, workflow: 'pushing', siteId: 'site-lakeland' } })
    assert.equal(first.status, 200, first.payload.error)
    assert.equal(second.status, 200, second.payload.error)
    assert.equal(third.status, 200, third.payload.error)
    const operator = client()
    await operator('/api/auth/login', { method: 'POST', body: { email: 'operator1@kakwa.example', password: 'operator-1-day' } })
    const chained = await operator('/api/operator?date=' + date)
    assert.deepEqual(chained.payload.stops.map((stop) => stop.siteName), ['Horizon School', 'Cedar Court Clinic, Clinic Group', 'Lakeland Warehouse'])
    assert.deepEqual(chained.payload.stops.map((stop) => stop.windowStart), ['23:30', '00:30', '01:30'])
    db.prepare('UPDATE stops SET window_start = ?, window_end = ? WHERE id = ?').run(30, 90, second.payload.stop.id)
    db.prepare('UPDATE stops SET window_start = ?, window_end = ? WHERE id = ?').run(90, 150, third.payload.stop.id)
    const wrapped = await operator('/api/operator?date=' + date)
    assert.deepEqual(wrapped.payload.stops.map((stop) => stop.windowStart), ['23:30', '00:30', '01:30'])
    assert.deepEqual(wrapped.payload.stops.map((stop) => stop.siteName), ['Horizon School', 'Cedar Court Clinic, Clinic Group', 'Lakeland Warehouse'])
    const go = await api('/api/trigger', { method: 'POST', body: { date, decision: 'go' } })
    assert.equal(go.status, 200, go.payload.error)
    const started = await operator('/api/operator?date=' + date)
    assert.equal(started.payload.shiftStep.site.siteName, 'Horizon School')
    assert.deepEqual(started.payload.stops.map((stop) => stop.siteName), ['Horizon School', 'Cedar Court Clinic, Clinic Group', 'Lakeland Warehouse'])
  } finally {
    await api('/api/sites/site-horizon', { method: 'PATCH', body: horizon })
    await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
    await api('/api/sites/site-lakeland', { method: 'PATCH', body: lakeland })
  }
})

test('a move notice is pushed only inside the sweep window, and a wake does not backfill', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 65)
  const added = await api('/api/stops', { method: 'POST', body: {
    date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-1'],
  } })
  assert.equal(added.status, 200, added.payload.error)
  db.prepare('UPDATE stops SET window_start = ?, window_end = ? WHERE id = ?').run(8 * 60, 12 * 60 + 48, added.payload.stop.id)
  const go = await api('/api/trigger', { method: 'POST', body: { date, decision: 'go' } })
  assert.equal(go.status, 200, go.payload.error)
  const epoch = edmontonInstant(date, 12 * 60 + 48).getTime()
  const setNotify = (mode) => {
    db.prepare('INSERT INTO settings (`key`, `value`) VALUES (\'job_edge_notify\', ?) ON DUPLICATE KEY UPDATE `value` = ?').run(mode, mode)
  }
  try {
    setNotify('silent')
    const quiet = await sweepMoveNotices(db, epoch + 500, epoch - 1000)
    assert.equal(quiet.sent, 0)
    assert.equal(quiet.skipped, false)
    const gone = await api('/api/messages?date=' + date)
    assert.equal(gone.payload.messages.filter((message) => message.kind === 'move').length, 0)
    assert.ok(gone.payload.messages.some((message) => message.kind === 'go'))
    setNotify('notify')
    const slept = await sweepMoveNotices(db, epoch + 500, epoch - 120000)
    assert.equal(slept.skipped, true)
    assert.equal(slept.sent, 0)
    const still = await api('/api/messages?date=' + date)
    assert.equal(still.payload.messages.filter((message) => message.kind === 'move').length, 0)
    const sent = await sweepMoveNotices(db, epoch + 500, epoch - 1000)
    assert.equal(sent.skipped, false)
    assert.equal(sent.sent, 2)
    const logged = await api('/api/messages?date=' + date)
    const push = logged.payload.messages.find((message) => message.kind === 'move' && message.channel === 'push' && message.operatorId === 'op-1')
    const sms = logged.payload.messages.find((message) => message.kind === 'move' && message.channel === 'sms' && message.operatorId === 'op-1')
    assert.match(push.body, /Horizon School should be finished/)
    assert.equal(push.delivered, false)
    assert.equal(push.simulated, false)
    assert.equal(sms.simulated, true)
    assert.equal(sms.delivered, false)
    const again = await sweepMoveNotices(db, epoch + 500, epoch - 1000)
    assert.equal(again.sent, 0)
    const once = await api('/api/messages?date=' + date)
    assert.equal(once.payload.messages.filter((message) => message.kind === 'move').length, 2)
  } finally {
    setNotify('silent')
  }
})

test('the open operator view shows one fresh move notice and skips a stale burst', () => {
  const boundary = (epoch, id, kind = 'leave') => ({ id, epoch, kind, text: id, operatorId: 'op-1' })
  const now = 1_000_000
  const waiting = chooseMoveNotice({
    boundaries: [boundary(now + 5000, 'a')], now, watchedId: null, hiddenAt: 0, visible: true, dismissed: [],
  })
  assert.equal(waiting.reason, 'waiting')
  assert.equal(waiting.fire, null)
  assert.equal(waiting.watch, 'a')
  const due = chooseMoveNotice({
    boundaries: [boundary(now - 1000, 'a')], now, watchedId: 'a', hiddenAt: 0, visible: true, dismissed: [],
  })
  assert.equal(due.reason, 'on time')
  assert.equal(due.fire.id, 'a')
  const late = chooseMoveNotice({
    boundaries: [boundary(now - 3 * 60 * 1000, 'a')], now, watchedId: 'a', hiddenAt: 0, visible: true, dismissed: [],
  })
  assert.equal(late.reason, 'on time')
  assert.equal(late.fire.id, 'a')
  const stale = chooseMoveNotice({
    boundaries: [boundary(now - 60000, 'a')], now, watchedId: null, hiddenAt: 0, visible: true, dismissed: [],
  })
  assert.equal(stale.reason, 'stale')
  assert.equal(stale.fire, null)
  const refocus = chooseMoveNotice({
    boundaries: [boundary(now - 30000, 'a')], now, watchedId: 'a', hiddenAt: now - 40000, visible: true, dismissed: [],
  })
  assert.equal(refocus.reason, 'refocus')
  assert.equal(refocus.fire.id, 'a')
  const batch = chooseMoveNotice({
    boundaries: [boundary(now - 50000, 'a'), boundary(now - 20000, 'b')],
    now, watchedId: 'a', hiddenAt: now - 70000, visible: true, dismissed: [],
  })
  assert.equal(batch.reason, 'expired batch')
  assert.equal(batch.fire, null)
  const hidden = chooseMoveNotice({
    boundaries: [boundary(now - 1000, 'a')], now, watchedId: 'a', hiddenAt: 0, visible: false, dismissed: [],
  })
  assert.equal(hidden.reason, 'hidden')
  assert.equal(hidden.fire, null)
  const armed = chooseMoveNotice({
    boundaries: [boundary(now + 1000, 'start', 'start'), boundary(now + 1000, 'leave', 'leave')],
    now, watchedId: null, hiddenAt: 0, visible: true, dismissed: [],
  })
  const same = chooseMoveNotice({
    boundaries: [boundary(now - 1000, 'start', 'start'), boundary(now - 1000, 'leave', 'leave')],
    now, watchedId: armed.watch, hiddenAt: 0, visible: true, dismissed: [],
  })
  assert.equal(same.reason, 'on time')
  assert.equal(same.fire.id, 'leave')
})

test('a phone on Morning Shift still loads a night-only plan', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const date = addDays(today, 66)
  const added = await api('/api/stops', { method: 'POST', body: {
    date, shift: 'night', workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-4'],
  } })
  assert.equal(added.status, 200, added.payload.error)
  const operator = client()
  await operator('/api/auth/login', { method: 'POST', body: { email: 'operator4@kakwa.example', password: 'operator-4-day' } })
  const phone = await operator('/api/operator?date=' + date + '&shift=morning')
  assert.equal(phone.status, 200, phone.payload.error)
  assert.equal(phone.payload.shift, 'night')
  assert.equal(phone.payload.stops.length, 1)
  assert.equal(phone.payload.stops[0].siteName, 'Horizon School')
  const asked = await operator('/api/operator?date=' + date + '&shift=night')
  assert.equal(asked.payload.shift, 'night')
  assert.equal(asked.payload.stops.length, 1)
  const junk = await operator('/api/operator?date=undefined&shift=morning')
  assert.equal(junk.status, 200, junk.payload.error)
  assert.match(junk.payload.date, /^\d{4}-\d{2}-\d{2}$/)
  const dispatcherView = await api('/api/operator?date=' + date + '&shift=morning&operatorId=op-4')
  assert.equal(dispatcherView.status, 200, dispatcherView.payload.error)
  assert.equal(dispatcherView.payload.shift, 'morning')
  assert.equal(dispatcherView.payload.stops.length, 0)
  const secureLogin = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-kakwa': '1', 'x-forwarded-proto': 'https' },
    body: JSON.stringify({ email: 'operator4@kakwa.example', password: 'operator-4-day' }),
  })
  assert.match(secureLogin.headers.get('set-cookie') || '', /Secure/)
  const localLogin = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-kakwa': '1' },
    body: JSON.stringify({ email: 'operator4@kakwa.example', password: 'operator-4-day' }),
  })
  assert.doesNotMatch(localLogin.headers.get('set-cookie') || '', /Secure/)
})

test('timeline scales duration by crew and records site-to-site moves', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const horizon = catalog.payload.sites.find((site) => site.id === 'site-horizon')
  const cedar = catalog.payload.sites.find((site) => site.id === 'site-cedar')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-horizon', { method: 'PATCH', body: { ...horizon, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, pushMinutes: 120 } })).status, 200)
    const date = addDays(today, 41)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const first = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-2'],
    } })
    assert.equal(first.status, 200, first.payload.error)
    assert.equal(first.payload.stop.baseMinutes, 120)
    assert.equal(first.payload.stop.windowStart, '05:00')
    assert.equal(first.payload.stop.windowEnd, '06:00')
    const side = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-3'],
    } })
    assert.equal(side.status, 200, side.payload.error)
    assert.equal(side.payload.stop.windowStart, '05:00')
    assert.equal(side.payload.stop.windowEnd, '07:00')
    const next = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-cedar', operatorIds: ['op-1'],
    } })
    assert.equal(next.status, 200, next.payload.error)
    assert.equal(next.payload.stop.windowStart, '06:00')
    const moved = await api(`/api/stops/${first.payload.stop.id}/move-crew`, { method: 'POST', body: {
      operatorId: 'op-2', at: '05:30', toStopId: side.payload.stop.id,
    } })
    assert.equal(moved.status, 200, moved.payload.error)
    assert.equal(moved.payload.moves.length, 1)
    assert.equal(moved.payload.moves[0].fromStopId, first.payload.stop.id)
    assert.equal(moved.payload.moves[0].toStopId, side.payload.stop.id)
    const leaving = moved.payload.stops.find((stop) => stop.id === first.payload.stop.id).crew.find((seat) => seat.operatorId === 'op-2')
    const joining = moved.payload.stops.find((stop) => stop.id === side.payload.stop.id).crew.find((seat) => seat.operatorId === 'op-2')
    assert.equal(leaving.leaving, true)
    assert.equal(leaving.releaseAt, '05:30')
    assert.equal(joining.joining, true)
    assert.equal(joining.joinAt, '05:30')
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-horizon', { method: 'PATCH', body: horizon })
    await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
  }
})

test('editing site duration updates stops already on a plan', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    const date = addDays(today, 43)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const first = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-2'],
    } })
    assert.equal(first.status, 200, first.payload.error)
    assert.equal(first.payload.stop.baseMinutes, 120)
    assert.equal(first.payload.stop.windowEnd, '06:00')
    const shortened = await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 60 } })
    assert.equal(shortened.status, 200, shortened.payload.error)
    const plan = await api(`/api/plan?date=${date}`)
    const stop = plan.payload.stops.find((item) => item.id === first.payload.stop.id)
    assert.equal(stop.baseMinutes, 60)
    assert.equal(stop.windowStart, '05:00')
    assert.equal(stop.windowEnd, '05:30')
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
  }
})

test('removing an operator from a stop retimes the wall clock', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    const date = addDays(today, 44)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const first = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-2'],
    } })
    assert.equal(first.status, 200, first.payload.error)
    assert.equal(first.payload.stop.windowEnd, '06:00')
    const removed = await api(`/api/stops/${first.payload.stop.id}/remove-crew`, {
      method: 'POST', body: { operatorId: 'op-2' },
    })
    assert.equal(removed.status, 200, removed.payload.error)
    const stop = removed.payload.stops.find((item) => item.id === first.payload.stop.id)
    assert.equal(stop.crew.length, 1)
    assert.equal(stop.crew[0].operatorId, 'op-1')
    assert.equal(stop.baseMinutes, 120)
    assert.equal(stop.windowEnd, '07:00')
    const blocked = await api(`/api/stops/${first.payload.stop.id}/remove-crew`, {
      method: 'POST', body: { operatorId: 'op-1' },
    })
    assert.equal(blocked.status, 400)
    assert.match(blocked.payload.error, /at least one operator/i)
    const added = await api(`/api/stops/${first.payload.stop.id}/add-crew`, {
      method: 'POST', body: { operatorId: 'op-2' },
    })
    assert.equal(added.status, 200, added.payload.error)
    const withTwo = added.payload.stops.find((item) => item.id === first.payload.stop.id)
    assert.equal(withTwo.crew.length, 2)
    assert.equal(withTwo.windowEnd, '06:00')
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
  }
})

test('moving the last operator ends the stop early and marks it incomplete', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const cedar = catalog.payload.sites.find((site) => site.id === 'site-cedar')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, pushMinutes: 60 } })).status, 200)
    const date = addDays(today, 51)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const head = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1'],
    } })
    assert.equal(head.status, 200, head.payload.error)
    assert.equal(head.payload.stop.windowEnd, '07:00')
    const tail = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-cedar', operatorIds: ['op-2'],
    } })
    assert.equal(tail.status, 200, tail.payload.error)
    const moved = await api(`/api/stops/${head.payload.stop.id}/move-crew`, { method: 'POST', body: {
      operatorId: 'op-1', at: '05:45', toStopId: tail.payload.stop.id,
    } })
    assert.equal(moved.status, 200, moved.payload.error)
    const left = moved.payload.stops.find((stop) => stop.id === head.payload.stop.id)
    assert.equal(left.windowEnd, '05:45')
    assert.equal(left.status, 'incomplete')
    assert.equal(left.baseMinutes, 120)
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
  }
})

test('overlapping crew offers resolutions instead of only blocking', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const cedar = catalog.payload.sites.find((site) => site.id === 'site-cedar')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, pushMinutes: 120 } })).status, 200)
    const date = addDays(today, 47)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const head = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-3'],
    } })
    assert.equal(head.status, 200, head.payload.error)
    assert.equal(head.payload.stop.windowEnd, '06:00')
    const tail = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-cedar', operatorIds: ['op-1'],
    } })
    assert.equal(tail.status, 200, tail.payload.error)
    assert.equal(tail.payload.stop.windowStart, '06:00')
    const conflict = await api(`/api/stops/${tail.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '05:30', windowEnd: '07:30', baseMinutes: 120,
    } })
    assert.equal(conflict.status, 409, conflict.payload.error)
    assert.ok(Array.isArray(conflict.payload.conflicts))
    assert.equal(conflict.payload.conflicts[0].operatorId, 'op-1')
    assert.equal(conflict.payload.conflicts[0].otherStopId, head.payload.stop.id)
    assert.equal(conflict.payload.conflicts[0].moveAtOtherEnd, '06:00')
    const resolved = await api(`/api/stops/${tail.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '05:30', windowEnd: '07:30', baseMinutes: 120,
      resolutions: [{
        operatorId: 'op-1',
        otherStopId: head.payload.stop.id,
        action: 'remove-other',
      }],
    } })
    assert.equal(resolved.status, 200, resolved.payload.error)
    assert.equal(resolved.payload.stop.windowStart, '05:30')
    const plan = await api(`/api/plan?date=${date}`)
    const northStop = plan.payload.stops.find((stop) => stop.id === head.payload.stop.id)
    const cedarStop = plan.payload.stops.find((stop) => stop.id === tail.payload.stop.id)
    assert.equal(cedarStop.windowStart, '05:30')
    assert.ok(!northStop.crew.some((seat) => seat.operatorId === 'op-1'))
    assert.ok(northStop.crew.some((seat) => seat.operatorId === 'op-3'))
    assert.ok(cedarStop.crew.some((seat) => seat.operatorId === 'op-1'))
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
  }
})

test('busy conflict can move the operator when the other site ends', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const cedar = catalog.payload.sites.find((site) => site.id === 'site-cedar')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, pushMinutes: 120 } })).status, 200)
    const date = addDays(today, 52)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const head = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-3'],
    } })
    assert.equal(head.status, 200, head.payload.error)
    const tail = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-cedar', operatorIds: ['op-2'],
    } })
    assert.equal(tail.status, 200, tail.payload.error)
    await api(`/api/stops/${tail.payload.stop.id}/add-crew`, { method: 'POST', body: { operatorId: 'op-1' } })
    const conflict = await api(`/api/stops/${tail.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '05:30', windowEnd: '07:30', baseMinutes: 120,
    } })
    assert.equal(conflict.status, 409, conflict.payload.error)
    const hit = conflict.payload.conflicts.find((row) => row.operatorId === 'op-1')
    assert.ok(hit)
    assert.equal(hit.moveAtOtherEnd, head.payload.stop.windowEnd)
    const resolved = await api(`/api/stops/${tail.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '05:30', windowEnd: '07:30', baseMinutes: 120,
      resolutions: [{
        operatorId: 'op-1',
        otherStopId: head.payload.stop.id,
        action: 'move-other-end',
        at: hit.moveAtOtherEnd,
      }],
    } })
    assert.equal(resolved.status, 200, resolved.payload.error)
    const plan = await api(`/api/plan?date=${date}`)
    const northStop = plan.payload.stops.find((stop) => stop.id === head.payload.stop.id)
    const cedarStop = plan.payload.stops.find((stop) => stop.id === tail.payload.stop.id)
    const leaving = northStop.crew.find((seat) => seat.operatorId === 'op-1')
    const joining = cedarStop.crew.find((seat) => seat.operatorId === 'op-1')
    assert.equal(leaving.leaving, true)
    assert.equal(leaving.releaseAt, hit.moveAtOtherEnd)
    assert.equal(joining.joining, true)
    assert.equal(joining.joinAt, hit.moveAtOtherEnd)
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
  }
})

test('dispatcher can edit site start and duration on the plan', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const cedar = catalog.payload.sites.find((site) => site.id === 'site-cedar')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, pushMinutes: 120 } })).status, 200)
    const date = addDays(today, 42)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const first = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1'],
    } })
    assert.equal(first.status, 200, first.payload.error)
    assert.equal(first.payload.stop.windowStart, '05:00')
    assert.equal(first.payload.stop.windowEnd, '07:00')
    const next = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-cedar', operatorIds: ['op-1'],
    } })
    assert.equal(next.status, 200, next.payload.error)
    assert.equal(next.payload.stop.windowStart, '07:00')
    const moved = await api(`/api/stops/${first.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '05:30', baseMinutes: 60,
    } })
    assert.equal(moved.status, 200, moved.payload.error)
    assert.equal(moved.payload.stop.windowStart, '05:30')
    assert.equal(moved.payload.stop.windowEnd, '06:30')
    assert.equal(moved.payload.stop.baseMinutes, 60)
    const plan = await api(`/api/plan?date=${date}`)
    assert.equal(plan.status, 200)
    const stops = plan.payload.stops.filter((stop) => stop.workflow === 'pushing')
    const head = stops.find((stop) => stop.id === first.payload.stop.id)
    const tail = stops.find((stop) => stop.id === next.payload.stop.id)
    assert.equal(head.windowStart, '05:30')
    assert.equal(head.windowEnd, '06:30')
    assert.equal(tail.windowStart, '06:30')
    const shorter = await api(`/api/stops/${first.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '05:30', baseMinutes: 30,
    } })
    assert.equal(shorter.status, 200, shorter.payload.error)
    assert.equal(shorter.payload.stop.windowEnd, '06:00')
    assert.equal(shorter.payload.stop.baseMinutes, 30)
    const after = await api(`/api/plan?date=${date}`)
    const follow = after.payload.stops.find((stop) => stop.id === next.payload.stop.id)
    assert.equal(follow.windowStart, '06:00')
    // Sending an end clock alone must not rewrite single-operator base.
    const ignoredEnd = await api(`/api/stops/${first.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '05:30', windowEnd: '08:00',
    } })
    assert.equal(ignoredEnd.status, 200, ignoredEnd.payload.error)
    assert.equal(ignoredEnd.payload.stop.baseMinutes, 30)
    assert.equal(ignoredEnd.payload.stop.windowEnd, '06:00')
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
  }
})

test('adding crew shortens wall end without inflating single-operator base', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const cedar = catalog.payload.sites.find((site) => site.id === 'site-cedar')
  const horizon = catalog.payload.sites.find((site) => site.id === 'site-horizon')
  try {
    assert.equal((await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, pushMinutes: 360 } })).status, 200)
    assert.equal((await api('/api/sites/site-horizon', { method: 'PATCH', body: { ...horizon, pushMinutes: 60 } })).status, 200)
    const date = addDays(today, 82)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '12:00' } })).status, 200)
    const clinic = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-cedar', operatorIds: ['op-1', 'op-2'],
    } })
    assert.equal(clinic.status, 200, clinic.payload.error)
    assert.equal(clinic.payload.stop.baseMinutes, 360)
    assert.equal(clinic.payload.stop.windowStart, '12:00')
    assert.equal(clinic.payload.stop.windowEnd, '15:00')
    const side = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-3'],
    } })
    assert.equal(side.status, 200, side.payload.error)
    const joined = await api(`/api/stops/${side.payload.stop.id}/move-crew`, { method: 'POST', body: {
      operatorId: 'op-3', at: '13:00', toStopId: clinic.payload.stop.id,
    } })
    assert.equal(joined.status, 200, joined.payload.error)
    const withJoin = joined.payload.stops.find((stop) => stop.id === clinic.payload.stop.id)
    assert.equal(withJoin.baseMinutes, 360)
    // 2 ops 12:00–13:00 (120 done), then 3 ops finish 240 → 14:20
    assert.equal(withJoin.windowEnd, '14:20')
    const addThird = await api(`/api/stops/${clinic.payload.stop.id}/add-crew`, {
      method: 'POST', body: { operatorId: 'op-4' },
    })
    assert.equal(addThird.status, 200, addThird.payload.error)
    let stop = addThird.payload.stops.find((item) => item.id === clinic.payload.stop.id)
    assert.equal(stop.baseMinutes, 360)
    assert.ok(stop.windowEnd < '14:20', `wall should shorten after add, got ${stop.windowEnd}`)
    const endAfterThird = stop.windowEnd
    const addFourth = await api(`/api/stops/${clinic.payload.stop.id}/add-crew`, {
      method: 'POST', body: { operatorId: 'op-5' },
    })
    assert.equal(addFourth.status, 200, addFourth.payload.error)
    stop = addFourth.payload.stops.find((item) => item.id === clinic.payload.stop.id)
    assert.equal(stop.baseMinutes, 360)
    assert.ok(stop.windowEnd <= endAfterThird, `wall should not lengthen after second add, got ${stop.windowEnd}`)
    // Re-saving without a new base must keep single-op hours stable (old bug: end×crew rewrote base).
    const resaved = await api(`/api/stops/${clinic.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '12:00', windowEnd: stop.windowEnd,
    } })
    assert.equal(resaved.status, 200, resaved.payload.error)
    assert.equal(resaved.payload.stop.baseMinutes, 360)
    assert.equal(resaved.payload.stop.windowEnd, stop.windowEnd)
    const removed = await api(`/api/stops/${clinic.payload.stop.id}/remove-crew`, {
      method: 'POST', body: { operatorId: 'op-5' },
    })
    assert.equal(removed.status, 200, removed.payload.error)
    stop = removed.payload.stops.find((item) => item.id === clinic.payload.stop.id)
    assert.equal(stop.baseMinutes, 360)
    const removedAgain = await api(`/api/stops/${clinic.payload.stop.id}/remove-crew`, {
      method: 'POST', body: { operatorId: 'op-4' },
    })
    assert.equal(removedAgain.status, 200, removedAgain.payload.error)
    stop = removedAgain.payload.stops.find((item) => item.id === clinic.payload.stop.id)
    assert.equal(stop.baseMinutes, 360)
    assert.equal(stop.windowEnd, '14:20')
  } finally {
    await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
    await api('/api/sites/site-horizon', { method: 'PATCH', body: horizon })
  }
})

test('shortened stop pulls leave and destination, with move-when-finished for other crew', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const horizon = catalog.payload.sites.find((site) => site.id === 'site-horizon')
  const river = catalog.payload.sites.find((site) => site.id === 'site-riverstone')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-horizon', { method: 'PATCH', body: { ...horizon, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-riverstone', { method: 'PATCH', body: { ...river, pushMinutes: 60 } })).status, 200)
    const date = addDays(today, 83)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)

    const prior = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-riverstone', operatorIds: ['op-3'],
    } })
    assert.equal(prior.status, 200, prior.payload.error)
    assert.equal(prior.payload.stop.windowEnd, '06:00')

    const clinic = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-2'],
    } })
    assert.equal(clinic.status, 200, clinic.payload.error)
    assert.equal(clinic.payload.stop.windowStart, '05:00')
    assert.equal(clinic.payload.stop.windowEnd, '06:00')

    const dest = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-3'],
    } })
    assert.equal(dest.status, 200, dest.payload.error)
    const pinned = await api(`/api/stops/${dest.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '06:00', baseMinutes: 120,
    } })
    assert.equal(pinned.status, 200, pinned.payload.error)
    assert.equal(pinned.payload.stop.windowStart, '06:00')

    const moved = await api(`/api/stops/${clinic.payload.stop.id}/move-crew`, { method: 'POST', body: {
      operatorId: 'op-1', at: '06:00', toStopId: dest.payload.stop.id,
    } })
    assert.equal(moved.status, 200, moved.payload.error)
    assert.equal(moved.payload.moves.length, 1)
    assert.equal(moved.payload.moves[0].at, '06:00')

    const added = await api(`/api/stops/${clinic.payload.stop.id}/add-crew`, {
      method: 'POST', body: { operatorId: 'op-4' },
    })
    assert.equal(added.status, 200, added.payload.error)
    const shortened = added.payload.stops.find((stop) => stop.id === clinic.payload.stop.id)
    const destination = added.payload.stops.find((stop) => stop.id === dest.payload.stop.id)
    const priorStop = added.payload.stops.find((stop) => stop.id === prior.payload.stop.id)
    assert.equal(shortened.baseMinutes, 120)
    assert.equal(shortened.windowEnd, '05:40')
    const pulled = added.payload.moves.find((move) => move.fromStopId === clinic.payload.stop.id && move.operatorId === 'op-1')
    assert.ok(pulled)
    assert.equal(pulled.at, '05:40')
    assert.equal(destination.windowStart, '05:40')
    const lateJoin = added.payload.moves.find((move) => (
      move.fromStopId === prior.payload.stop.id
      && move.toStopId === dest.payload.stop.id
      && move.operatorId === 'op-3'
    ))
    assert.ok(lateJoin, 'other dest crew should move-when-finished from prior site')
    assert.equal(lateJoin.at, priorStop.windowEnd)
    const joining = destination.crew.find((seat) => seat.operatorId === 'op-3')
    assert.equal(joining.joining, true)
    assert.equal(joining.joinAt, lateJoin.at)

    // Early Leave-at still before the new end stays as early departure.
    const withLeave = await api(`/api/stops/${clinic.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '05:00', baseMinutes: 120, releaseAt: '05:20',
    } })
    assert.equal(withLeave.status, 200, withLeave.payload.error)
    assert.equal(withLeave.payload.stop.windowEnd, '05:40')
    assert.equal(withLeave.payload.stop.releaseAt, '05:20')
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-horizon', { method: 'PATCH', body: horizon })
    await api('/api/sites/site-riverstone', { method: 'PATCH', body: river })
  }
})

test('leave before old end does not pin wall when crew shortens past that leave', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const horizon = catalog.payload.sites.find((site) => site.id === 'site-horizon')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 360 } })).status, 200)
    assert.equal((await api('/api/sites/site-horizon', { method: 'PATCH', body: { ...horizon, pushMinutes: 60 } })).status, 200)
    const date = addDays(today, 84)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '12:00' } })).status, 200)
    const clinic = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-2'],
    } })
    assert.equal(clinic.status, 200, clinic.payload.error)
    assert.equal(clinic.payload.stop.windowEnd, '15:00')
    const dest = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-3'],
    } })
    assert.equal(dest.status, 200, dest.payload.error)
    // Leave mid-window (14:30), still before the 2-op end — adding crew should finish before that leave.
    const moved = await api(`/api/stops/${clinic.payload.stop.id}/move-crew`, { method: 'POST', body: {
      operatorId: 'op-1', at: '14:30', toStopId: dest.payload.stop.id,
    } })
    assert.equal(moved.status, 200, moved.payload.error)
    assert.equal(moved.payload.moves[0].at, '14:30')
    const before = moved.payload.stops.find((stop) => stop.id === clinic.payload.stop.id)
    // Mid-leave 2→1 extends remaining work past the leave clock.
    assert.equal(before.windowEnd, '15:30')
    const added = await api(`/api/stops/${clinic.payload.stop.id}/add-crew`, {
      method: 'POST', body: { operatorId: 'op-4' },
    })
    assert.equal(added.status, 200, added.payload.error)
    const shortened = added.payload.stops.find((stop) => stop.id === clinic.payload.stop.id)
    const pulled = added.payload.moves.find((move) => move.fromStopId === clinic.payload.stop.id && move.operatorId === 'op-1')
    assert.equal(shortened.baseMinutes, 360)
    // 3 starters finish at 14:00 — leave at 14:30 must not keep the wall open; pull leave up.
    assert.equal(shortened.windowEnd, '14:00')
    assert.ok(pulled)
    assert.equal(pulled.at, '14:00')
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-horizon', { method: 'PATCH', body: horizon })
  }
})

test('cancel move removes destination join without conflict and leave can be retimed', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const horizon = catalog.payload.sites.find((site) => site.id === 'site-horizon')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-horizon', { method: 'PATCH', body: { ...horizon, pushMinutes: 120 } })).status, 200)
    const date = addDays(today, 85)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const cedar = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-2'],
    } })
    assert.equal(cedar.status, 200, cedar.payload.error)
    assert.equal(cedar.payload.stop.windowEnd, '06:00')
    const lake = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-3'],
    } })
    assert.equal(lake.status, 200, lake.payload.error)
    const pinned = await api(`/api/stops/${lake.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '06:00', baseMinutes: 120,
    } })
    assert.equal(pinned.status, 200, pinned.payload.error)
    // Leave at end → join becomes a starter on destination (joinAt null when dest starts at leave).
    const moved = await api(`/api/stops/${cedar.payload.stop.id}/move-crew`, { method: 'POST', body: {
      operatorId: 'op-2', at: '06:00', toStopId: lake.payload.stop.id,
    } })
    assert.equal(moved.status, 200, moved.payload.error)
    assert.equal(moved.payload.moves.length, 1)
    // Retime leave earlier within the origin window.
    const retimed = await api(`/api/stops/${cedar.payload.stop.id}/move-crew`, { method: 'POST', body: {
      operatorId: 'op-2', at: '05:45', toStopId: lake.payload.stop.id,
    } })
    assert.equal(retimed.status, 200, retimed.payload.error)
    assert.equal(retimed.payload.moves[0].at, '05:45')
    // Cancel must drop leave + dest join without treating dest presence as a hard conflict.
    const canceled = await api(`/api/stops/${cedar.payload.stop.id}/move-crew`, { method: 'POST', body: {
      operatorId: 'op-2', cancel: true,
    } })
    assert.equal(canceled.status, 200, canceled.payload.error)
    assert.equal(canceled.payload.moves.length, 0)
    const origin = canceled.payload.stops.find((stop) => stop.id === cedar.payload.stop.id)
    const dest = canceled.payload.stops.find((stop) => stop.id === lake.payload.stop.id)
    assert.ok(origin.crew.some((seat) => seat.operatorId === 'op-2'))
    assert.ok(!dest.crew.some((seat) => seat.operatorId === 'op-2'))
    assert.equal(origin.windowEnd, '06:00')
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-horizon', { method: 'PATCH', body: horizon })
  }
})

test('mid-site leave gap-fills the next stacked site when safe', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const horizon = catalog.payload.sites.find((site) => site.id === 'site-horizon')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-horizon', { method: 'PATCH', body: { ...horizon, pushMinutes: 120 } })).status, 200)
    const date = addDays(today, 81)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const first = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1'],
    } })
    assert.equal(first.status, 200, first.payload.error)
    assert.equal(first.payload.stop.windowEnd, '07:00')
    const side = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-horizon', operatorIds: ['op-3'],
    } })
    assert.equal(side.status, 200, side.payload.error)
    const pinned = await api(`/api/stops/${side.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '07:00', windowEnd: '09:00', baseMinutes: 120,
    } })
    assert.equal(pinned.status, 200, pinned.payload.error)
    assert.equal(pinned.payload.stop.windowStart, '07:00')
    const moved = await api(`/api/stops/${first.payload.stop.id}/move-crew`, { method: 'POST', body: {
      operatorId: 'op-1', at: '06:00', toStopId: side.payload.stop.id,
    } })
    assert.equal(moved.status, 200, moved.payload.error)
    const shortened = moved.payload.stops.find((stop) => stop.id === first.payload.stop.id)
    const follower = moved.payload.stops.find((stop) => stop.id === side.payload.stop.id)
    assert.equal(shortened.windowEnd, '06:00')
    assert.equal(shortened.status, 'incomplete')
    assert.equal(follower.windowStart, '06:00')
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-horizon', { method: 'PATCH', body: horizon })
  }
})

test('add-crew offers free-after move when overlap is partial', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const cedar = catalog.payload.sites.find((site) => site.id === 'site-cedar')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, pushMinutes: 180 } })).status, 200)
    const date = addDays(today, 86)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const head = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-3'],
    } })
    assert.equal(head.status, 200, head.payload.error)
    assert.equal(head.payload.stop.windowEnd, '06:00')
    const tail = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-cedar', operatorIds: ['op-2'],
    } })
    assert.equal(tail.status, 200, tail.payload.error)
    const stretched = await api(`/api/stops/${tail.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '05:30', windowEnd: '08:30', baseMinutes: 180,
    } })
    assert.equal(stretched.status, 200, stretched.payload.error)
    const blocked = await api(`/api/stops/${tail.payload.stop.id}/add-crew`, {
      method: 'POST', body: { operatorId: 'op-1' },
    })
    assert.equal(blocked.status, 409, blocked.payload.error)
    const hit = blocked.payload.conflicts.find((row) => row.operatorId === 'op-1')
    assert.ok(hit)
    assert.equal(hit.fullyBusy, false)
    assert.equal(hit.canServeAfter, true)
    assert.equal(hit.canServeBefore, false)
    assert.ok(hit.freeAfterMinutes > 0)
    const resolved = await api(`/api/stops/${tail.payload.stop.id}/add-crew`, {
      method: 'POST',
      body: {
        operatorId: 'op-1',
        resolutions: [{
          operatorId: 'op-1',
          otherStopId: head.payload.stop.id,
          action: 'serve-after',
          at: hit.moveAtOtherEnd,
        }],
      },
    })
    assert.equal(resolved.status, 200, resolved.payload.error)
    const plan = await api(`/api/plan?date=${date}`)
    const northStop = plan.payload.stops.find((stop) => stop.id === head.payload.stop.id)
    const cedarStop = plan.payload.stops.find((stop) => stop.id === tail.payload.stop.id)
    const leaving = northStop.crew.find((seat) => seat.operatorId === 'op-1')
    const joining = cedarStop.crew.find((seat) => seat.operatorId === 'op-1')
    assert.equal(leaving.leaving, true)
    assert.equal(leaving.releaseAt, hit.moveAtOtherEnd)
    assert.equal(joining.joining, true)
    assert.equal(joining.joinAt, hit.moveAtOtherEnd)
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
  }
})

test('add-crew offers free-before move when target starts earlier', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const cedar = catalog.payload.sites.find((site) => site.id === 'site-cedar')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 120 } })).status, 200)
    assert.equal((await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, pushMinutes: 180 } })).status, 200)
    const date = addDays(today, 87)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const early = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-cedar', operatorIds: ['op-2'],
    } })
    assert.equal(early.status, 200, early.payload.error)
    const later = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-3'],
    } })
    assert.equal(later.status, 200, later.payload.error)
    // Keep cedar long from plan start; pin north inside that window so cedar has free time before north.
    const pinnedEarly = await api(`/api/stops/${early.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '05:00', windowEnd: '08:00', baseMinutes: 180,
    } })
    assert.equal(pinnedEarly.status, 200, pinnedEarly.payload.error)
    const pinnedLater = await api(`/api/stops/${later.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '06:00', windowEnd: '07:00', baseMinutes: 120,
    } })
    assert.equal(pinnedLater.status, 200, pinnedLater.payload.error)
    const blocked = await api(`/api/stops/${early.payload.stop.id}/add-crew`, {
      method: 'POST', body: { operatorId: 'op-1' },
    })
    assert.equal(blocked.status, 409, blocked.payload.error)
    const hit = blocked.payload.conflicts.find((row) => row.operatorId === 'op-1')
    assert.ok(hit)
    assert.equal(hit.fullyBusy, false)
    assert.equal(hit.canServeBefore, true)
    assert.ok(hit.freeBeforeMinutes > 0)
    const resolved = await api(`/api/stops/${early.payload.stop.id}/add-crew`, {
      method: 'POST',
      body: {
        operatorId: 'op-1',
        resolutions: [{
          operatorId: 'op-1',
          otherStopId: later.payload.stop.id,
          action: 'serve-before',
          at: hit.leaveForOtherAt,
        }],
      },
    })
    assert.equal(resolved.status, 200, resolved.payload.error)
    const plan = await api(`/api/plan?date=${date}`)
    const cedarStop = plan.payload.stops.find((stop) => stop.id === early.payload.stop.id)
    const northStop = plan.payload.stops.find((stop) => stop.id === later.payload.stop.id)
    const leaving = cedarStop.crew.find((seat) => seat.operatorId === 'op-1')
    const continuing = northStop.crew.find((seat) => seat.operatorId === 'op-1')
    assert.equal(leaving.leaving, true)
    assert.equal(leaving.releaseAt, hit.leaveForOtherAt)
    assert.ok(continuing)
    // Original assignment continues at/after the leave time (join may be set if the stop start moves).
    assert.equal(continuing.joinAt || northStop.windowStart, hit.leaveForOtherAt)
    assert.ok(!(continuing.joinAt && continuing.joinAt < hit.leaveForOtherAt))
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
  }
})

test('fully busy add-crew stays blocked for moves', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const cedar = catalog.payload.sites.find((site) => site.id === 'site-cedar')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 180 } })).status, 200)
    assert.equal((await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, pushMinutes: 60 } })).status, 200)
    const date = addDays(today, 88)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    const head = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-3'],
    } })
    assert.equal(head.status, 200, head.payload.error)
    const mid = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-cedar', operatorIds: ['op-2'],
    } })
    assert.equal(mid.status, 200, mid.payload.error)
    const nested = await api(`/api/stops/${mid.payload.stop.id}`, { method: 'PATCH', body: {
      windowStart: '05:30', windowEnd: '06:00', baseMinutes: 60,
    } })
    assert.equal(nested.status, 200, nested.payload.error)
    const blocked = await api(`/api/stops/${mid.payload.stop.id}/add-crew`, {
      method: 'POST', body: { operatorId: 'op-1' },
    })
    assert.equal(blocked.status, 409, blocked.payload.error)
    const hit = blocked.payload.conflicts.find((row) => row.operatorId === 'op-1')
    assert.ok(hit)
    assert.equal(hit.fullyBusy, true)
    assert.equal(hit.canServeBefore, false)
    assert.equal(hit.canServeAfter, false)
    const moveTry = await api(`/api/stops/${mid.payload.stop.id}/add-crew`, {
      method: 'POST',
      body: {
        operatorId: 'op-1',
        resolutions: [{
          operatorId: 'op-1',
          otherStopId: head.payload.stop.id,
          action: 'serve-after',
          at: hit.moveAtOtherEnd,
        }],
      },
    })
    assert.equal(moveTry.status, 400, moveTry.payload.error)
    assert.match(moveTry.payload.error, /No free time/)
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
  }
})

test('add-site conflict includes free-portion flags for partial overlap', async () => {
  const api = client()
  await api('/api/auth/login', { method: 'POST', body: { email: 'dispatcher@kakwa.example', password: 'spruce-day-shift' } })
  const catalog = await api('/api/catalog')
  const north = catalog.payload.sites.find((site) => site.id === 'site-northgate')
  const cedar = catalog.payload.sites.find((site) => site.id === 'site-cedar')
  try {
    assert.equal((await api('/api/sites/site-northgate', { method: 'PATCH', body: { ...north, pushMinutes: 180 } })).status, 200)
    assert.equal((await api('/api/sites/site-cedar', { method: 'PATCH', body: { ...cedar, sandMinutes: 120 } })).status, 200)
    const date = addDays(today, 89)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'pushing', start: '05:00' } })).status, 200)
    assert.equal((await api('/api/plan/start', { method: 'POST', body: { date, workflow: 'sanding', start: '06:00' } })).status, 200)
    const push = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'pushing', siteId: 'site-northgate', operatorIds: ['op-1', 'op-3'],
    } })
    assert.equal(push.status, 200, push.payload.error)
    assert.equal(push.payload.stop.windowEnd, '06:30')
    // Sanding starts later and runs past the push end → free time after push for a same-day busy add.
    const blocked = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'sanding', siteId: 'site-cedar', operatorIds: ['op-1', 'op-2'],
    } })
    assert.equal(blocked.status, 409, blocked.payload.error)
    const hit = blocked.payload.conflicts.find((row) => row.operatorId === 'op-1')
    assert.ok(hit)
    assert.equal(hit.sameWorkflow, false)
    assert.equal(hit.fullyBusy, false)
    assert.ok(hit.freeAfterMinutes > 0 || hit.freeBeforeMinutes > 0)
    assert.equal(hit.canServeAfter, false)
    assert.equal(hit.canServeBefore, false)
    const added = await api('/api/stops', { method: 'POST', body: {
      date, workflow: 'sanding', siteId: 'site-cedar', operatorIds: ['op-1', 'op-2'],
      resolutions: [{
        operatorId: 'op-1',
        otherStopId: push.payload.stop.id,
        action: 'remove-other',
      }],
    } })
    assert.equal(added.status, 200, added.payload.error)
    assert.ok(added.payload.stop.crew.some((seat) => seat.operatorId === 'op-1'))
  } finally {
    await api('/api/sites/site-northgate', { method: 'PATCH', body: north })
    await api('/api/sites/site-cedar', { method: 'PATCH', body: cedar })
  }
})
