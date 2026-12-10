import { createReadStream, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { extname, join, normalize, sep } from 'node:path'
import {
  clearCookie,
  loginOptions,
  loginPassword,
  loginVerify,
  logout,
  registrationOptions,
  registrationVerify,
  requestRecovery,
  sessionCookie,
  sessionUser,
  setPassword,
  verifyRecovery,
} from './auth.js'
import { HttpError } from './errors.js'
import {
  addLoad,
  archiveClient,
  archiveMachine,
  archiveOperator,
  archiveSite,
  breakdown,
  catalog,
  choices,
  clientCsv,
  claimMachine,
  closeVisit,
  clock,
  copyPrevious,
  copyWorkflowFromDate,
  clearAllPlans,
  clearWorkflow,
  createStop,
  dispatcherCsv,
  endMeter,
  finishVisit,
  getPlan,
  listMessages,
  listTickets,
  listWorkflows,
  moveStop,
  mustStop,
  operatorPlan,
  publicTicket,
  pullTrigger,
  stopDay,
  removeStop,
  runLong,
  saveClient,
  saveMachine,
  saveOperator,
  saveSettings,
  saveSite,
  setNote,
  addTeam,
  moveToTeam,
  scheduleMove,
  scheduleReturn,
  scheduleSwitch,
  setTeamCrew,
  setPlanStart,
  setPreference,
  setSand,
  setWeather,
  startMeter,
  startShift,
  startVisit,
  stopVisit,
  switchSite,
  updateStop,
  removeStopOperator,
  addStopOperator,
} from './plan.js'
import { zonedDate } from './time.js'

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json',
}

export function startServer(db, port = Number(process.env.PORT || 8787)) {
  const server = createServer((req, res) => {
    handle(db, req, res).catch((error) => sendError(res, error))
  })
  server.listen(port)
  return server
}

async function handle(db, req, res) {
  const url = new URL(req.url, 'http://127.0.0.1')
  if (!url.pathname.startsWith('/api/')) return serveStatic(url.pathname, res)
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-kakwa'] !== '1') {
    throw new HttpError(403, 'Missing app header.')
  }
  const token = readCookie(req, 'kakwa_session')
  const user = sessionUser(db, token)
  const body = req.method === 'GET' || req.method === 'HEAD' ? {} : await readBody(req)
  const secure = requestIsSecure(req)
  const result = await route(db, req.method, url, body, user, token, secure)
  if (result?.cookie) res.setHeader('set-cookie', result.cookie)
  if (result?.csv) {
    res.writeHead(200, {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${result.filename}"`,
    })
    res.end(result.csv)
    return
  }
  send(res, result?.status || 200, result?.body ?? { ok: true })
}

async function route(db, method, url, body, user, token, secure = false) {
  const path = url.pathname
  if (method === 'POST' && path === '/api/auth/login') {
    const session = loginPassword(db, body.email, body.password)
    return { body: { user: session.user }, cookie: sessionCookie(session.token, secure) }
  }
  if (method === 'POST' && path === '/api/auth/logout') {
    logout(db, token)
    return { cookie: clearCookie(secure) }
  }
  if (method === 'POST' && path === '/api/auth/recovery/request') return { body: requestRecovery(db, body.email) }
  if (method === 'POST' && path === '/api/auth/recovery/verify') {
    const session = verifyRecovery(db, body.email, body.code)
    return { body: { user: session.user }, cookie: sessionCookie(session.token, secure) }
  }
  if (method === 'POST' && path === '/api/passkey/login/options') return { body: await loginOptions(db) }
  if (method === 'POST' && path === '/api/passkey/login/verify') {
    const session = await loginVerify(db, body)
    return { body: { user: session.user }, cookie: sessionCookie(session.token, secure) }
  }
  if (!user) throw new HttpError(401, 'Sign in first.')
  if (method === 'GET' && path === '/api/me') return { body: { user, today: zonedDate() } }
  if (method === 'POST' && path === '/api/me/password') {
    setPassword(db, user.id, body.password)
    return { body: { ok: true } }
  }
  if (method === 'POST' && path === '/api/passkey/register/options') return { body: await registrationOptions(db, user) }
  if (method === 'POST' && path === '/api/passkey/register/verify') return { body: await registrationVerify(db, user, body) }
  if (method === 'GET' && path === '/api/workflows') return { body: { workflows: listWorkflows() } }
  if (method === 'GET' && path === '/api/catalog') return { body: visibleCatalog(catalog(db), user) }
  if (method === 'GET' && path === '/api/plan') {
    if (user.role !== 'dispatcher') throw new HttpError(403, 'Dispatcher sign-in required.')
    return { body: getPlan(db, url.searchParams.get('date') || zonedDate(), url.searchParams.get('shift')) }
  }
  if (method === 'GET' && path === '/api/choices') {
    return { body: choices(db, {
      date: url.searchParams.get('date'),
      shift: url.searchParams.get('shift'),
      workflow: url.searchParams.get('workflow'),
      windowStart: url.searchParams.get('start'),
      windowEnd: url.searchParams.get('end'),
      releaseAt: url.searchParams.get('release'),
      ignoreStopId: url.searchParams.get('ignore'),
    }) }
  }
  if (method === 'GET' && path === '/api/messages') {
    const messages = listMessages(db, url.searchParams.get('date') || zonedDate(), url.searchParams.get('shift'))
    const visible = user.role === 'dispatcher' ? messages : messages.filter((message) => message.operatorId === user.operatorId)
    return { body: { messages: visible } }
  }
  if (method === 'GET' && path === '/api/tickets') {
    if (user.role !== 'dispatcher') throw new HttpError(403, 'Dispatcher sign-in required.')
    return { body: { tickets: listTickets(db, url.searchParams.get('date') || zonedDate(), url.searchParams.get('shift')) } }
  }
  if (method === 'GET' && path === '/api/operator/ticket') {
    const stop = mustStop(db, url.searchParams.get('stopId'))
    const operatorId = actingOperator(user, url.searchParams.get('operatorId'))
    const seat = db.prepare('SELECT 1 AS ok FROM crew WHERE stop_id = ? AND operator_id = ?').get(stop.id, operatorId)
    if (!seat) throw new HttpError(403, 'This stop is not on your list.')
    const ticket = db.prepare('SELECT * FROM tickets WHERE day_id = ? AND site_id = ? AND workflow = ?').get(stop.day_id, stop.site_id, stop.workflow)
    return { body: { ticket: ticket ? publicTicket(db, ticket) : null } }
  }
  if (method === 'GET' && path === '/api/operator') {
    const operatorId = actingOperator(user, url.searchParams.get('operatorId'))
    const date = workDate(url.searchParams.get('date'))
    const shift = url.searchParams.get('shift') === 'night' ? 'night' : 'morning'
    let plan = operatorPlan(db, operatorId, date, shift)
    // The phone always opens on Morning Shift. If that operator's work is on
    // Night Shift, Morning is an empty plan and a refresh stays empty.
    if (user.role === 'operator' && !plan.stops.length) {
      const other = shift === 'night' ? 'morning' : 'night'
      const alternate = operatorPlan(db, operatorId, date, other)
      if (alternate.stops.length) plan = alternate
    }
    return { body: plan }
  }

  if (user.role !== 'dispatcher' && isDispatcherPath(method, path)) throw new HttpError(403, 'Dispatcher sign-in required.')

  if (method === 'POST' && path === '/api/plan/copy') return { body: copyPrevious(db, body.date, body.shift) }
  if (method === 'POST' && path === '/api/plan/copy-from') {
    return { body: copyWorkflowFromDate(db, body.date, body.shift, body.workflow, body.fromDate) }
  }
  if (method === 'POST' && path === '/api/plan/clear-all') return { body: clearAllPlans(db) }
  if (method === 'POST' && path === '/api/plan/clear') return { body: clearWorkflow(db, body.date, body.shift, body.workflow) }
  if (method === 'POST' && path === '/api/plan/start') return { body: setPlanStart(db, body.date, body.shift, body.workflow, body.start) }
  if (method === 'POST' && path === '/api/plan/team') return { body: addTeam(db, body.date, body.shift, body.workflow) }
  if (method === 'POST' && path === '/api/plan/crew') return { body: setTeamCrew(db, body.date, body.shift, body.workflow, body.team, body) }
  if (method === 'POST' && path === '/api/stops') return { body: createStop(db, body) }
  const stopMove = path.match(/^\/api\/stops\/([^/]+)\/move$/)
  if (method === 'POST' && stopMove) return { body: moveStop(db, stopMove[1], Number(body.direction)) }
  const stopTeam = path.match(/^\/api\/stops\/([^/]+)\/team$/)
  if (method === 'POST' && stopTeam) return { body: moveToTeam(db, stopTeam[1], body.team) }
  const stopRelease = path.match(/^\/api\/stops\/([^/]+)\/release$/)
  if (method === 'POST' && stopRelease) return { body: await scheduleSwitch(db, stopRelease[1], body) }
  const stopMoveCrew = path.match(/^\/api\/stops\/([^/]+)\/move-crew$/)
  if (method === 'POST' && stopMoveCrew) return { body: await scheduleMove(db, stopMoveCrew[1], body) }
  const stopRemoveCrew = path.match(/^\/api\/stops\/([^/]+)\/remove-crew$/)
  if (method === 'POST' && stopRemoveCrew) return { body: removeStopOperator(db, stopRemoveCrew[1], body.operatorId) }
  const stopAddCrew = path.match(/^\/api\/stops\/([^/]+)\/add-crew$/)
  if (method === 'POST' && stopAddCrew) {
    return { body: addStopOperator(db, stopAddCrew[1], body.operatorId, body.machineId, body.resolutions || []) }
  }
  const stopReturn = path.match(/^\/api\/stops\/([^/]+)\/return$/)
  if (method === 'POST' && stopReturn) return { body: scheduleReturn(db, stopReturn[1]) }
  const stopNote = path.match(/^\/api\/stops\/([^/]+)\/note$/)
  if (method === 'POST' && stopNote) return { body: setNote(db, stopNote[1], body.note) }
  const stopLong = path.match(/^\/api\/stops\/([^/]+)\/long$/)
  if (method === 'POST' && stopLong) return { body: { stops: runLong(db, stopLong[1], body.minutes) } }
  const stopSwitch = path.match(/^\/api\/stops\/([^/]+)\/switch$/)
  if (method === 'POST' && stopSwitch) return { body: await switchSite(db, { stopId: stopSwitch[1], ...body }) }
  const stopId = path.match(/^\/api\/stops\/([^/]+)$/)
  if (method === 'PATCH' && stopId) return { body: updateStop(db, stopId[1], body) }
  if (method === 'DELETE' && stopId) {
    removeStop(db, stopId[1])
    return { body: { ok: true } }
  }
  if (method === 'POST' && path === '/api/trigger') return { body: await pullTrigger(db, body.date, body.snow, body.shift, body.decision) }
  if (method === 'POST' && path === '/api/plan/stop') return { body: await stopDay(db, body.date, body.shift) }
  if (method === 'PATCH' && path === '/api/settings') return { body: saveSettings(db, body) }
  if (method === 'POST' && path === '/api/operators') return { body: saveOperator(db, body) }
  const operator = path.match(/^\/api\/operators\/([^/]+)$/)
  if (method === 'PATCH' && operator) return { body: saveOperator(db, body, operator[1]) }
  if (method === 'DELETE' && operator) {
    archiveOperator(db, operator[1])
    return { body: { ok: true } }
  }
  if (method === 'POST' && path === '/api/machines') return { body: saveMachine(db, body) }
  const machine = path.match(/^\/api\/machines\/([^/]+)$/)
  if (method === 'PATCH' && machine) return { body: saveMachine(db, body, machine[1]) }
  if (method === 'DELETE' && machine) {
    archiveMachine(db, machine[1])
    return { body: { ok: true } }
  }
  if (method === 'POST' && path === '/api/clients') return { body: saveClient(db, body) }
  const clientExport = path.match(/^\/api\/clients\/([^/]+)\/export$/)
  if (method === 'GET' && clientExport) return { csv: clientCsv(db, clientExport[1]), filename: 'client-export.csv' }
  const client = path.match(/^\/api\/clients\/([^/]+)$/)
  if (method === 'PATCH' && client) return { body: saveClient(db, body, client[1]) }
  if (method === 'DELETE' && client) {
    archiveClient(db, client[1])
    return { body: { ok: true } }
  }
  if (method === 'POST' && path === '/api/sites') return { body: saveSite(db, body) }
  const site = path.match(/^\/api\/sites\/([^/]+)$/)
  if (method === 'PATCH' && site) return { body: saveSite(db, body, site[1]) }
  if (method === 'DELETE' && site) {
    archiveSite(db, site[1])
    return { body: { ok: true } }
  }
  if (method === 'GET' && path === '/api/export/dispatcher') {
    return { csv: dispatcherCsv(db, url.searchParams.get('date') || '', url.searchParams.get('shift')), filename: 'dispatcher-export.csv' }
  }
  if (method === 'POST' && path === '/api/operator/shift') {
    return { body: startShift(db, { ...body, operatorId: actingOperator(user, body.operatorId) }) }
  }
  if (method === 'POST' && path === '/api/operator/machine') {
    return { body: claimMachine(db, { ...body, operatorId: actingOperator(user, body.operatorId) }) }
  }
  if (method === 'POST' && path === '/api/operator/start') {
    return { body: await startVisit(db, { ...body, operatorId: actingOperator(user, body.operatorId) }) }
  }
  if (method === 'POST' && path === '/api/operator/stop') {
    return { body: await stopVisit(db, { ...body, operatorId: actingOperator(user, body.operatorId) }) }
  }
  if (method === 'POST' && path === '/api/operator/finish') {
    return { body: await finishVisit(db, { ...body, operatorId: actingOperator(user, body.operatorId) }) }
  }
  if (method === 'POST' && path === '/api/operator/close') {
    return { body: await closeVisit(db, { ...body, operatorId: actingOperator(user, body.operatorId) }) }
  }
  if (method === 'POST' && path === '/api/clock') {
    const operatorId = actingOperator(user, body.operatorId)
    return { body: await clock(db, { ...body, operatorId }) }
  }
  if (method === 'POST' && path === '/api/meters/start') {
    return { body: await startMeter(db, { ...body, operatorId: actingOperator(user, body.operatorId) }) }
  }
  if (method === 'POST' && path === '/api/meters/end') {
    return { body: endMeter(db, { ...body, operatorId: actingOperator(user, body.operatorId) }) }
  }
  if (method === 'POST' && path === '/api/breakdown') {
    return { body: breakdown(db, { ...body, operatorId: actingOperator(user, body.operatorId) }) }
  }
  if (method === 'POST' && path === '/api/weather') {
    return { body: setWeather(db, body.date, body.note, body.shift, body.temperature ?? body.temp ?? body.weatherTemp) }
  }
  if (method === 'POST' && path === '/api/sand') {
    return { body: await setSand(db, { ...body, operatorId: actingOperator(user, body.operatorId) }) }
  }
  if (method === 'POST' && path === '/api/loads') {
    return { body: await addLoad(db, { ...body, operatorId: actingOperator(user, body.operatorId) }) }
  }
  if (method === 'POST' && path === '/api/preference') {
    const operatorId = actingOperator(user, body.operatorId)
    return { body: setPreference(db, operatorId, body.notifyJobEdges) }
  }
  if (method === 'POST' && path === '/api/push/subscribe') {
    if (body.off) {
      db.prepare('DELETE FROM push_subscriptions WHERE user_id = ?').run(user.id)
      return { body: { saved: false, on: false, notice: 'Notifications are off for this phone.' } }
    }
    const id = body.endpoint
    if (!id) throw new HttpError(400, 'Missing push subscription.')
    const keys = JSON.stringify(body.keys || {})
    db.prepare(`INSERT INTO push_subscriptions (id, user_id, endpoint, keys_json) VALUES (?, ?, ?, ?)
      ON DUPLICATE KEY UPDATE keys_json = ?`).run(id, user.id, body.endpoint, keys, keys)
    return { body: { saved: true, delivered: false, notice: 'Notifications are on for this phone.' } }
  }
  throw new HttpError(404, 'Not found.')
}

function visibleCatalog(data, user) {
  if (user.role === 'dispatcher') return data
  return {
    ...data,
    clients: data.clients.map((item) => ({ id: item.id, name: item.name, billing: item.billing })),
    operators: data.operators.map((item) => ({
      id: item.id,
      label: item.label,
      experience: item.experience,
      usualMachineId: item.usualMachineId,
      notifyJobEdges: item.notifyJobEdges,
    })),
  }
}

function isDispatcherPath(method, path) {
  if (path.startsWith('/api/stops') && method !== 'POST') return true
  if (path.endsWith('/note')) return false
  return [
    '/api/plan/copy', '/api/plan/copy-from', '/api/plan/clear-all', '/api/plan/clear', '/api/plan/start', '/api/plan/stop', '/api/plan/team', '/api/plan/crew', '/api/stops', '/api/trigger', '/api/settings', '/api/operators', '/api/machines', '/api/clients', '/api/sites', '/api/export/dispatcher',
  ].some((prefix) => path === prefix || path.startsWith(`${prefix}/`)) || path.includes('/move') || path.includes('/long') || path.includes('/switch') || path.includes('/return') || path.includes('/export')
}

function actingOperator(user, requested) {
  if (user.role === 'operator') {
    if (requested && requested !== user.operatorId) throw new HttpError(403, 'Operators can only update their own work.')
    return user.operatorId
  }
  if (!requested) throw new HttpError(400, 'Pick which operator you are working as.')
  return requested
}

function readCookie(req, name) {
  const header = req.headers.cookie || ''
  const match = header.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`))
  return match ? decodeURIComponent(match.slice(name.length + 1)) : ''
}

async function readBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (!chunks.length) return {}
  try {
    return JSON.parse(Buffer.concat(chunks).toString())
  } catch {
    throw new HttpError(400, 'The request was not valid.')
  }
}

function send(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(body))
}

function sendError(res, error) {
  const status = error.status || 500
  if (status === 500) console.error(error)
  const body = { error: status === 500 ? 'Something went wrong.' : error.message }
  if (error.details && typeof error.details === 'object') Object.assign(body, error.details)
  send(res, status, body)
}

function serveStatic(pathname, res) {
  const root = join(process.cwd(), 'dist')
  const requested = pathname === '/' ? '/index.html' : pathname
  const file = normalize(join(root, requested))
  if (!file.startsWith(root) || !existsSync(file)) {
    const fallback = join(root, 'index.html')
    if (!existsSync(fallback)) {
      res.writeHead(404)
      res.end('Not found')
      return
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': cacheControl(fallback) })
    createReadStream(fallback).pipe(res)
    return
  }
  res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': cacheControl(file) })
  createReadStream(file).pipe(res)
}

function cacheControl(file) {
  const name = file.split(sep).pop()
  if (name === 'index.html' || name === 'sw.js' || name === 'manifest.webmanifest') return 'no-cache'
  if (file.includes(`${sep}assets${sep}`)) return 'public, max-age=31536000, immutable'
  return 'no-cache'
}

function workDate(value) {
  return /^\d{4}-\d{2}-\d{2}$/.test(value || '') ? value : zonedDate()
}

function requestIsSecure(req) {
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
  return proto === 'https' || Boolean(req.socket?.encrypted)
}
