import './style.css'
import { startAuthentication, startRegistration } from '@simplewebauthn/browser'
import { chooseMoveNotice } from '../../shared/move-notice.js'
import {
  assignOverlapColumns,
  destinationOrder,
  hourSpine,
  scaledWallMinutes,
  wallEndFromEvents,
} from '../../shared/timeline.js'

const TIMELINE_PX_PER_MIN = 1.25
const TIMELINE_MAX_COLUMNS = 5
const TIMELINE_COL_WIDTH = 320
const TIMELINE_SCROLL_PAD = 160
const MOVE_COLORS = ['#8b0e04', '#8d5a12', '#1c5c4a', '#2f5d8a', '#a34a1a', '#4a6741']

function moveColorMap(moves = []) {
  const colors = new Map()
  const byMinute = new Map()
  let colorIndex = 0
  const sorted = [...moves].sort((a, b) => (a.atMinute - b.atMinute) || String(a.id).localeCompare(String(b.id)))
  for (const move of sorted) {
    const key = move.atMinute
    if (!byMinute.has(key)) {
      byMinute.set(key, MOVE_COLORS[colorIndex % MOVE_COLORS.length])
      colorIndex += 1
    }
    colors.set(move.id, byMinute.get(key))
  }
  return colors
}

function movesGroupedByMinute(moves = []) {
  const groups = new Map()
  for (const move of moves) {
    const key = move.atMinute
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(move)
  }
  return [...groups.entries()].sort((a, b) => a[0] - b[0])
}

function moveColorStyle(color) {
  return color ? `--move-color:${color}` : ''
}

const state = {
  me: null,
  date: '',
  today: '',
  shift: 'morning',
  slideFrom: '',
  shifting: false,
  teamByWorkflow: { pushing: 1, sanding: 1, hauling: 1 },
  teamSlide: '',
  teamSliding: false,
  switchSeat: null,
  error: '',
  notice: '',
  draft: null,
  actingAs: '',
  editorKey: '',
  form: {},
  triggerResult: null,
  holdNotice: false,
  commentFor: '',
  siteComment: '',
  weatherPrompt: '',
  weatherPromptName: '',
  overdue: null,
  dismissedNotices: [],
  boundaries: [],
  boundaryKey: '',
  watchedBoundary: null,
  hiddenAt: 0,
  operatorDraft: null,
  timerRegistered: '',
  timerReason: '',
  pollRegistered: '',
  moveEval: null,
  jobEdgeNotify: 'silent',
  moveTimer: 0,
  pollTimer: 0,
  planConflict: null,
  expandedStops: {},
}

const screenEl = () => document.querySelector('#screen')

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]))
}

async function api(path, { method = 'GET', body } = {}) {
  const response = await fetch(path, {
    method,
    credentials: 'include',
    headers: { 'content-type': 'application/json', 'x-kakwa': '1' },
    body: body == null ? undefined : JSON.stringify(body),
  })
  const type = response.headers.get('content-type') || ''
  const payload = type.includes('json') ? await response.json() : await response.text()
  return { status: response.status, payload }
}

function go(hash, notice = '') {
  state.notice = notice
  state.holdNotice = Boolean(notice)
  if (notice) state.toastText = ''
  state.localActionAt = Date.now()
  if (location.hash === hash) draw()
  else location.hash = hash
}

function captureForm() {
  const form = document.querySelector('form[data-form]')
  if (!form) return
  for (const [key, value] of new FormData(form)) state.form[key] = value
}

function pathOf() {
  const raw = location.hash.replace(/^#/, '') || '/home'
  const [path, query] = raw.split('?')
  return { path, params: new URLSearchParams(query || '') }
}

function screen({ kicker, title, lede, back, body }) {
  const heading = title || kicker || lede
    ? `<div class="screen-h">${kicker ? `<p class="kicker">${esc(kicker)}</p>` : ''}${title ? `<h1>${esc(title)}</h1>` : ''}${lede ? `<p>${esc(lede)}</p>` : ''}</div>`
    : ''
  const toast = (kind, text) => `<div class="toast toast-${kind}" role="${kind === 'warn' ? 'alert' : 'status'}"><p>${esc(text)}</p><button type="button" data-act="dismiss-toast" data-kind="${kind}" aria-label="Dismiss">×</button></div>`
  const toasts = `${state.error ? toast('warn', state.error) : ''}${state.notice ? toast('ok', state.notice) : ''}`
  return `${toasts ? `<div class="toasts">${toasts}</div>` : ''}
    <section class="screen">
      ${back ? `<button type="button" class="back" data-go="${esc(back)}">Back</button>` : ''}
      ${heading}
      ${body}
    </section>`
}

function serviceName(id) {
  return { pushing: 'Pushing', sanding: 'Sanding', hauling: 'Hauling' }[id] || id
}

function tags(list = []) {
  return `<span class="tags">${list.map((tag) => `<span class="tag tag-${tag.service}${tag.mode === 'on_call' ? ' tag-on_call' : ''}">${esc(serviceName(tag.service))}${tag.mode === 'on_call' ? ' · on call' : ''}</span>`).join('')}</span>`
}

async function ensureCatalog() {
  if (!state.catalog) {
    const result = await api('/api/catalog')
    if (result.status !== 200) throw new Error(result.payload?.error || 'The phone could not load dispatch.')
    state.catalog = result.payload
  }
  return state.catalog
}

async function loadPlan() {
  if (!state.plan || state.plan.date !== state.date || state.plan.shift !== state.shift) {
    state.plan = (await api(`/api/plan?date=${state.date}&shift=${state.shift}`)).payload
  }
  return state.plan
}

function shiftQuery(path) {
  const join = path.includes('?') ? '&' : '?'
  return `${path}${join}shift=${state.shift}`
}

function adoptOperatorShift(plan) {
  if (state.me?.role !== 'operator') return
  if (plan?.shift === 'night' || plan?.shift === 'morning') state.shift = plan.shift
}

function siteById(id) {
  return state.catalog?.sites.find((site) => site.id === id)
}

function planStamp(plan) {
  const day = plan?.day || {}
  const step = plan?.shiftStep || {}
  const stops = (plan?.stops || []).map((stop) => [
    stop.id,
    stop.windowStart,
    stop.windowEnd,
    stop.releaseAt,
    stop.expectedStart,
    stop.clockedIn ? '1' : '0',
    stop.startedLabel || '',
    stop.endedLabel || '',
    stop.status,
    (stop.crew || []).map((seat) => `${seat.operatorId}:${seat.machineId}:${seat.closedAt || ''}`).join(','),
  ].join('|')).join(';')
  return `${day.triggerResult || ''}|${day.stoppedAt || ''}|${day.weatherTemp ?? ''}|${day.weatherNote || ''}|${step.step || ''}|${stops}`
}

function armToast() {
  const text = state.error || state.notice || ''
  if (!text) {
    state.toastText = ''
    clearTimeout(state.toastTimer)
    state.toastTimer = 0
    return
  }
  if (text === state.toastText) return
  state.toastText = text
  clearTimeout(state.toastTimer)
  state.toastTimer = setTimeout(() => {
    if ((state.error || state.notice) !== text) return
    state.error = ''
    state.notice = ''
    state.toastText = ''
    if (operatorEntryBusy()) {
      document.querySelector('#screen .toasts')?.remove()
      return
    }
    draw()
  }, 4000)
}

function noticeFromHash() {
  const { path, params } = pathOf()
  const notice = params.get('notice')
  if (!notice || path !== '/operator' || !operatorView()) return
  state.overdue = { stopId: `push:${notice}`, text: notice }
  mountOverdue()
  history.replaceState(null, '', '#/operator')
}

function operatorView() {
  const { path } = pathOf()
  const onOperator = path === '/operator' || path.startsWith('/operator/')
  if (!onOperator || !state.me) return false
  if (state.me.role === 'operator') return true
  return state.me.role === 'dispatcher' && Boolean(state.actingAs)
}

function boundaryKey(list) {
  return (list || []).map((item) => `${item.id}@${item.epoch}`).join('|')
}

function rememberMove(plan) {
  const list = plan?.boundaries || []
  const key = boundaryKey(list)
  state.jobEdgeNotify = plan?.settings?.jobEdgeNotify === 'notify' ? 'notify' : 'silent'
  state.boundaries = list
  if (key !== state.boundaryKey) {
    state.boundaryKey = key
    armMoveTimer('plan')
  }
  evaluateMove('plan')
}

function evaluateMove(why) {
  if (!operatorView()) return
  const now = Date.now()
  // A phone can keep reporting the page as hidden while the operator is looking
  // at it. That report only counts after a real hide. Silent and OS permission
  // are not consulted: the in-app notice stays on.
  const reportedHidden = document.visibilityState === 'hidden'
  const visible = why === 'hidden' ? false : !(reportedHidden && state.hiddenAt)
  const decision = chooseMoveNotice({
    boundaries: state.boundaries,
    now,
    watchedId: state.watchedBoundary,
    hiddenAt: state.hiddenAt,
    visible,
    dismissed: state.dismissedNotices,
  })
  state.watchedBoundary = decision.watch
  state.moveEval = { now, decision, why }
  if (decision.fire && state.overdue?.stopId !== decision.fire.id) {
    state.overdue = { stopId: decision.fire.id, text: decision.fire.text }
    mountOverdue()
  }
}

function mountOverdue() {
  let node = document.getElementById('overdue')
  const show = operatorView() && state.overdue?.text && !state.dismissedNotices.includes(state.overdue.stopId)
  if (!show) {
    node?.remove()
    return
  }
  if (!node) {
    node = document.createElement('div')
    node.id = 'overdue'
    node.className = 'modal-back'
    node.innerHTML = '<div class="modal" role="alertdialog" aria-modal="true" aria-labelledby="overdue-title"><p id="overdue-title"></p><button type="button" class="primary" data-act="dismiss-overdue">OK</button></div>'
    document.body.appendChild(node)
  }
  const title = node.querySelector('#overdue-title')
  if (title && title.textContent !== state.overdue.text) title.textContent = state.overdue.text
}

function armMoveTimer(reason) {
  clearInterval(state.moveTimer)
  state.timerReason = reason
  state.timerRegistered = new Date().toISOString()
  state.moveTimer = setInterval(() => evaluateMove('interval'), 1000)
}

function armPoll() {
  clearInterval(state.pollTimer)
  state.pollRegistered = new Date().toISOString()
  state.pollTimer = setInterval(() => {
    pollOperator().catch(() => {})
  }, 10000)
}

function watchMove() {
  if (!operatorView()) {
    clearInterval(state.moveTimer)
    state.moveTimer = 0
    return
  }
  if (!state.moveTimer) armMoveTimer(state.timerReason || 'load')
}

function watchOperator() {
  if (!operatorView()) {
    clearInterval(state.pollTimer)
    state.pollTimer = 0
    return
  }
  if (!state.pollTimer) armPoll()
}

function operatorEditing() {
  const active = document.activeElement
  if (!active || !active.closest) return false
  if (!active.closest('#screen') && !active.closest('#reading-modal')) return false
  if (!/^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName)) return false
  return active.type !== 'hidden'
}

function entryForm() {
  const root = document.querySelector('#screen')
  if (!root) return null
  return root.querySelector('form[data-form="end-reading"], form[data-form="start-reading"], form[data-form="open-shift"], form[data-form="site-weather"], form[data-form="swap"]')
}

function operatorEntryOpen() {
  const root = document.querySelector('#screen')
  if (!root) return false
  return Boolean(entryForm() || root.querySelector('textarea[data-site-comment]'))
}

function operatorFormKey() {
  const root = document.querySelector('#screen')
  if (!root) return ''
  const form = entryForm()
  const stop = form?.querySelector('input[name="stopId"]')?.value || root.querySelector('[data-site-comment]')?.dataset.stop || ''
  const kind = form?.dataset.form || (root.querySelector('[data-site-comment]') ? 'comment' : '')
  return `${kind}|${stop}|${state.shiftStep || ''}`
}

function rememberOperatorFields() {
  const root = document.querySelector('#screen')
  if (!root || !operatorEntryOpen()) return
  const values = {}
  entryForm()?.querySelectorAll('input[name], textarea[name], select[name]').forEach((field) => {
    if (field.type === 'hidden') return
    values[field.name] = field.value
  })
  const comment = root.querySelector('[data-site-comment]')
  if (comment) values.__comment = comment.value
  state.operatorDraft = { key: operatorFormKey(), values }
}

function restoreOperatorFields() {
  const draft = state.operatorDraft
  const root = document.querySelector('#screen')
  if (!draft || !root || operatorFormKey() !== draft.key) return
  const form = entryForm()
  for (const [name, value] of Object.entries(draft.values)) {
    if (name === '__comment') {
      const comment = root.querySelector('[data-site-comment]')
      if (comment) comment.value = value
      continue
    }
    const field = form?.querySelector(`[name="${name}"]`)
    if (field && field.type !== 'hidden') field.value = value
  }
}

function operatorEntryBusy() {
  if (document.getElementById('reading-modal')) return true
  if (!operatorEntryOpen()) return false
  if (operatorEditing()) return true
  return Boolean(state.operatorDraft && state.operatorDraft.key === operatorFormKey())
}

function focusReading() {
  const modal = document.getElementById('reading-modal')
  if (!modal || modal.contains(document.activeElement)) return
  modal.querySelector('input:not([type="hidden"])')?.focus()
}

function clearOperatorDraft() {
  state.operatorDraft = null
}

function onVisibility() {
  if (!operatorView()) return
  if (document.visibilityState === 'hidden') {
    rememberOperatorFields()
    state.hiddenAt = Date.now()
    evaluateMove('hidden')
    return
  }
  catchUpOperator()
}

function catchUpOperator() {
  if (!operatorView()) return
  armMoveTimer('focus')
  armPoll()
  pollOperator().catch(() => {}).finally(() => {
    evaluateMove('focus')
    state.hiddenAt = 0
  })
}

async function pollOperator() {
  if (state.polling || !operatorView()) return
  state.polling = true
  try {
    const result = await api(shiftQuery(`/api/operator?date=${encodeURIComponent(state.date || '')}&operatorId=${encodeURIComponent(currentOperatorId() || '')}`))
    if (result.status !== 200) {
      if (!document.querySelector('#screen h1') && !operatorEntryBusy()) {
        state.error = result.payload?.error || 'The plan did not load.'
        await draw()
      }
      return
    }
    adoptOperatorShift(result.payload)
    const stamp = planStamp(result.payload)
    const previous = state.planStamp
    const step = result.payload.shiftStep?.step || ''
    const changed = Boolean(previous) && previous !== stamp
    const hadOverdue = state.overdue?.text || ''
    state.planStamp = stamp
    rememberMove(result.payload)
    const refresh = changed || step !== state.shiftStep || hadOverdue !== (state.overdue?.text || '')
    if (operatorEntryBusy()) return
    if (changed && Date.now() - (state.localActionAt || 0) > 2500 && !state.error) {
      state.notice = 'The plan was updated.'
      state.toastText = ''
    }
    if (refresh) {
      state.shiftStep = step
      await draw()
    }
  } finally {
    state.polling = false
  }
}

async function draw() {
  document.body.classList.toggle('signed-in', Boolean(state.me))
  const { path } = pathOf()
  document.body.classList.toggle('plan-wide', Boolean(state.me) && path.startsWith('/plan/'))
  renderMenu()
  if (!state.me && path !== '/signin' && path !== '/recover') {
    location.hash = '#/signin'
    return
  }
  if (state.me?.role === 'operator' && (path === '/home' || path.startsWith('/plan') || path.startsWith('/setup') || path.startsWith('/wizard') || path.startsWith('/trigger') || path.startsWith('/tickets'))) {
    location.hash = '#/operator'
    return
  }
  try {
    screenEl().innerHTML = await render(path)
  } catch (error) {
    screenEl().innerHTML = `<p class="banner">${esc(error.message || 'The screen could not load.')}</p>`
  }
  restoreOperatorFields()
  focusReading()
  armToast()
  watchOperator()
  watchMove()
  noticeFromHash()
  mountOverdue()
}

document.addEventListener('visibilitychange', onVisibility)
window.addEventListener('focus', () => catchUpOperator())
window.addEventListener('pageshow', (event) => {
  if (event.persisted) catchUpOperator()
})

async function render(path) {
  if (path === '/signin') return signin()
  if (path === '/recover') return recover()
  if (path === '/home') return home()
  if (path === '/account') return account()
  if (path === '/trigger') return trigger()
  if (path === '/outbox') return outbox()
  if (path === '/tickets') return tickets()
  if (path === '/export') return exportScreen()
  if (path === '/setup' || path === '/setup/sites' || path.startsWith('/setup/client')) return siteList()
  if (path === '/setup/units') return unitsScreen()
  if (path === '/setup/machines') return machineList()
  if (path === '/setup/machines/new') return machineForm(null)
  if (path === '/setup/operators') return operatorList()
  if (path === '/setup/operators/new') return operatorForm(null)
  const machine = path.match(/^\/setup\/machine\/([^/]+)$/)
  if (machine) return machineForm(machine[1])
  const operator = path.match(/^\/setup\/operator\/([^/]+)$/)
  if (operator) return operatorForm(operator[1])
  const site = path.match(/^\/setup\/site\/([^/]+)$/)
  if (site) return siteForm(site[1])
  if (path === '/setup/sites/new') return siteForm(null)
  const plan = path.match(/^\/plan\/(pushing|sanding|hauling)$/)
  if (plan) return planView(plan[1])
  const wizard = path.match(/^\/wizard\/(pushing|sanding|hauling)\/([a-z]+)$/)
  if (wizard) return wizardView(wizard[1], wizard[2])
  const detail = path.match(/^\/stop\/([^/]+)$/)
  if (detail) return stopDetail(detail[1])
  if (path === '/operator' || path.startsWith('/operator/stop/') || path.startsWith('/operator/meter/')) return operatorHome()
  if (path === '/operator/preference') return screen({ title: 'Settings', back: '#/setup/units', body: '<p class="muted">Job start and end is set for the whole crew on the Settings page.</p>' })
  const swap = path.match(/^\/operator\/swap\/([^/]+)$/)
  if (swap) return swapScreen(swap[1])
  return screen({ title: 'Not found', back: '#/home', body: '' })
}

function signin() {
  return screen({
    kicker: 'Sign in',
    title: 'Day shift',
    lede: 'Use a password or a passkey. Either one signs you in.',
    body: `<form class="stack" data-form="login">
        <label class="field"><span>Email</span><input name="email" type="email" autocomplete="username" required></label>
        <label class="field"><span>Password</span><input name="password" type="password" autocomplete="current-password" required></label>
        <button class="primary" type="submit">Sign in</button>
      </form>
      <button class="tap" type="button" data-act="passkey-login"><span class="tap-title">Sign in with a passkey</span><span class="muted">Face or fingerprint on this phone.</span></button>
      <button class="back" type="button" data-go="#/recover">Email a recovery code</button>`,
  })
}

function recover() {
  return screen({
    kicker: 'Recovery',
    title: 'Get back in',
    lede: 'A one-time code is the way back after a lost phone or a forgotten password.',
    back: '#/signin',
    body: `<form class="stack" data-form="recover-request">
        <label class="field"><span>Email</span><input name="email" type="email" required value="${esc(state.recoverEmail || '')}"></label>
        <button class="primary" type="submit">Create a code</button>
      </form>
      ${state.recovery ? `<p class="banner">${esc(state.recovery.notice)}</p><p class="card"><strong>${esc(state.recovery.code)}</strong></p>
        <form class="stack" data-form="recover-verify">
          <label class="field"><span>Code</span><input name="code" inputmode="numeric" required></label>
          <button class="primary" type="submit">Sign in with the code</button>
        </form>` : ''}`,
  })
}

function namedDate(iso) {
  if (!iso || iso === state.today) return 'Today'
  const [year, month, day] = iso.split('-').map(Number)
  if (!year || !month || !day) return iso
  const todayYear = Number(String(state.today || '').slice(0, 4))
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'long',
    month: 'long',
    day: 'numeric',
    year: year === todayYear ? undefined : 'numeric',
  }).format(new Date(Date.UTC(year, month - 1, day)))
}

function planName() {
  return namedDate(state.date)
}

function shiftLabel() {
  return state.shift === 'night' ? 'Night Shift' : 'Morning Shift'
}

function whenControl() {
  const morning = state.shift !== 'night'
  return `<button type="button" class="date-chip" data-act="open-when"><span>Date</span><span>${esc(namedDate(state.date))} · ${esc(shiftLabel())}</span></button>
    <dialog class="copy-dialog when-dialog">
      <form class="stack" data-form="pick-when">
        <p class="kicker">Date and shift</p>
        <p>Pick the date and the shift together. Pull the Trigger starts only that shift.</p>
        <label class="field"><span>Date</span><input name="date" type="date" required value="${esc(state.date)}"></label>
        <div class="shift-tabs" role="group">
          <button type="button" class="shift-tab ${morning ? 'is-on' : ''}" data-act="choose-shift" data-shift="morning" aria-selected="${morning}">Morning Shift</button>
          <button type="button" class="shift-tab ${morning ? '' : 'is-on'}" data-act="choose-shift" data-shift="night" aria-selected="${!morning}">Night Shift</button>
        </div>
        <button class="primary" type="submit">Show this plan</button>
        <button class="back" type="button" data-act="close-when">Cancel</button>
      </form>
    </dialog>`
}

async function home() {
  const plan = await loadPlan()
  const counts = Object.fromEntries(plan.workflows.map((item) => [item.id, plan.stops.filter((stop) => stop.workflow === item.id).length]))
  return screen({
    body: `${whenControl()}
      <a class="trigger" href="#/trigger">Pull the Trigger</a>
      ${plan.day?.stoppedAt ? '<p class="banner">The day is stopped.</p>' : plan.day?.triggerResult ? `<button type="button" class="primary" data-act="open-stop-day">Stop the day</button>
        <dialog class="copy-dialog stop-dialog"><div class="stack">
          <p class="kicker">Stop the day</p>
          <p>Operators will not start new sites.</p>
          <button type="button" class="primary" data-act="stop-day">Stop the day</button>
          <button type="button" class="back" data-act="close-stop-day">Cancel</button>
        </div></dialog>` : ''}
      <div class="screen-h"><h1>${esc(planName())}</h1></div>
      <p class="muted">${esc(shiftLabel())}</p>
      ${plan.hasPrevious && !plan.stops.length ? '<button class="tap" type="button" data-act="copy-plan"><span class="tap-title">Start from last storm</span><span class="muted">Copy the previous plan, then adjust it.</span></button>' : ''}
      <div class="stack">
        ${plan.workflows.filter((item) => item.phase === 'snow').map((item) => `<a class="tap" href="#/plan/${item.id}"><span class="tap-title">${esc(item.label)}</span><span class="muted">${counts[item.id] || 0} on the plan</span></a>`).join('')}
      </div>`,
  })
}

function planCopyTool(workflow, plan) {
  const empty = !plan.stops.some((stop) => stop.workflow === workflow)
  const dates = empty ? (plan.copyDates?.[workflow] || []) : []
  if (!dates.length) return ''
  return `<button class="tap" type="button" data-act="open-copy"><span class="tap-title">Copy From</span></button>
    <dialog class="copy-dialog">
      <div class="stack">
        <p class="kicker">Copy from date</p>
        ${dates.map((date) => `<button type="button" class="tap" data-act="copy-plan-date" data-workflow="${esc(workflow)}" data-date="${esc(date)}"><span class="tap-title">${esc(namedDate(date))}</span></button>`).join('')}
        <button class="back" type="button" data-act="close-copy">Cancel</button>
      </div>
    </dialog>`
}

function planClearTool(workflow, plan) {
  const empty = !plan.stops.some((stop) => stop.workflow === workflow)
  if (empty) return ''
  return `<button class="tap" type="button" data-act="clear-plan" data-workflow="${esc(workflow)}"><span class="tap-title">Clear Plan</span><span class="muted">Clears this plan only.</span></button>`
}

function currentTeam(workflow) {
  return state.teamByWorkflow[workflow] || 1
}

function teamCrew(workflow) {
  return state.plan?.teamCrew?.[workflow]?.[String(currentTeam(workflow))] || []
}

function startingTeam(workflow, operatorId) {
  const crews = state.plan?.teamCrew?.[workflow] || {}
  const mine = String(currentTeam(workflow))
  for (const [team, seats] of Object.entries(crews)) {
    if (team === mine) continue
    if ((seats || []).some((seat) => seat.operatorId === operatorId)) return team
  }
  return ''
}

function planLabel(workflow) {
  return state.plan?.workflows?.find((item) => item.id === workflow)?.label || workflow
}

function rangesHit(left, right) {
  if (left.marker && right.marker) return left.start === right.start
  if (left.marker) return right.start <= left.start && left.start < right.end
  if (right.marker) return left.start <= right.start && right.start < left.end
  return left.start < right.end && right.start < left.end
}

function busyRanges(workflow, operatorId, prospectiveTeam) {
  const plan = state.plan
  if (!plan) return []
  const stops = (plan.stops || []).filter((stop) => stop.workflow === workflow)
  if (stops.length) {
    const ranges = []
    for (const stop of stops) {
      if (prospectiveTeam && (stop.team || 1) !== prospectiveTeam) continue
      const seat = prospectiveTeam ? null : (stop.crew || []).find((item) => item.operatorId === operatorId)
      if (!prospectiveTeam && !seat) continue
      const start = minutesOf(stop.windowStart)
      let end = minutesOf(stop.windowEnd)
      const release = minutesOf(seat?.releaseAt || stop.releaseAt)
      if (Number.isFinite(release)) end = Math.min(end, release)
      if (Number.isFinite(start) && Number.isFinite(end) && start < end) ranges.push({ start, end })
    }
    return ranges
  }
  const onCrew = prospectiveTeam
    ? true
    : Object.values(plan.teamCrew?.[workflow] || {}).some((seats) => (seats || []).some((seat) => seat.operatorId === operatorId))
  if (!onCrew) return []
  const start = minutesOf(plan.starts?.[workflow])
  if (!Number.isFinite(start)) return []
  return [{ start, end: start, marker: true }]
}

function otherPlan(workflow, operatorId) {
  const mine = busyRanges(workflow, operatorId, currentTeam(workflow))
  if (!mine.length) return ''
  for (const other of ['pushing', 'sanding', 'hauling']) {
    if (other === workflow) continue
    const theirs = busyRanges(other, operatorId)
    if (mine.some((left) => theirs.some((right) => rangesHit(left, right)))) return planLabel(other)
  }
  return ''
}

function startingCrewMessage(label, team) {
  return `${label} already starts on Team ${team}. Switch Job moves them to another team.`
}

function teamBar(workflow, plan) {
  const teams = plan.teams?.[workflow] || [1]
  const current = currentTeam(workflow)
  return `<div class="shift-tabs team-tabs" role="tablist">
      ${teams.map((team) => `<button type="button" class="shift-tab ${team === current ? 'is-on' : ''}" role="tab" aria-selected="${team === current}" data-act="set-team" data-workflow="${esc(workflow)}" data-team="${team}">Team ${team}</button>`).join('')}
      <button type="button" class="shift-tab team-add" data-act="add-team" data-workflow="${esc(workflow)}" aria-label="Add a team">+</button>
    </div>`
}

function planDuration(workflow, site, buffers) {
  const named = Number({ pushing: site?.pushMinutes, sanding: site?.sandMinutes, hauling: site?.haulMinutes }[workflow])
  if (Number.isFinite(named) && named > 0) return named
  if (workflow === 'hauling' && buffers) {
    const total = Number(buffers.loadMinutes ?? buffers.load) + Number(buffers.travelMinutes ?? buffers.travel) + Number(buffers.unloadMinutes ?? buffers.unload)
    if (Number.isFinite(total) && total > 0) return total
  }
  const span = durationBetween(site?.windowStart, site?.windowEnd)
  if (Number.isFinite(span) && span > 0) return span
  return 120
}

function previewPlacement(workflow, duration, site, operatorIds) {
  const ids = Array.isArray(operatorIds) ? operatorIds : (state.draft?.operatorIds || [])
  const stops = (state.plan?.stops || []).filter((stop) => stop.workflow === workflow)
  let startMin = minutesOf(state.plan?.starts?.[workflow] || '')
  if (!Number.isFinite(startMin)) startMin = minutesOf(site?.windowStart || '')
  if (!Number.isFinite(startMin)) startMin = 5 * 60
  // Only chain after stops that share selected crew. An empty selection stays at plan/site start
  // so toggling operators never invents a zero-length or backwards window.
  if (ids.length) {
    for (const stop of stops) {
      const crew = stop.crew || []
      if (!crew.some((seat) => ids.includes(seat.operatorId))) continue
      // Prefer absolute minutes when present so overnight ends chain correctly.
      const end = Number.isFinite(stop.windowEndMinute) && !stop.releaseAt
        ? stop.windowEndMinute
        : minutesOf(stop.releaseAt || stop.windowEnd)
      if (Number.isFinite(end)) startMin = Math.max(startMin, end)
    }
  }
  const wall = Math.max(1, Number(duration) || 1)
  const endMin = startMin + wall
  return { start: formatMinutes(startMin), end: formatMinutes(endMin), startMin, endMin, wall }
}

function refreshDraftPlacement() {
  const draft = state.draft
  if (!draft?.workflow || !draft.siteId) return null
  const site = siteById(draft.siteId)
  const base = planDuration(draft.workflow, site, draft)
  const wall = Math.max(1, scaledWallMinutes(base, Math.max(1, draft.operatorIds?.length || 1)))
  const placed = previewPlacement(draft.workflow, wall, site, draft.operatorIds || [])
  draft.windowStart = placed.start
  draft.windowEnd = placed.end
  return placed
}

function previousSiteCrew(workflow, plan) {
  const stops = (plan?.stops || [])
    .filter((stop) => stop.workflow === workflow)
    .slice()
    .sort((a, b) => (b.windowStartMinute ?? minutesOf(b.windowStart)) - (a.windowStartMinute ?? minutesOf(a.windowStart)))
  const last = stops[0]
  if (!last) return []
  return (last.crew || [])
    .filter((seat) => !seat.joining && !seat.closedAt)
    .map((seat) => seat.operatorId)
}

function planTimelineBoard(workflow, plan) {
  const stops = (plan.stops || []).filter((stop) => stop.workflow === workflow)
  if (!stops.length) return '<p class="empty">Nothing on this plan yet.</p>'
  const intervals = stops.map((stop) => ({
    id: stop.id,
    start: stop.windowStartMinute ?? minutesOf(stop.windowStart),
    end: stop.windowEndMinute ?? minutesOf(stop.windowEnd),
  }))
  const packed = assignOverlapColumns(intervals, TIMELINE_MAX_COLUMNS)
  const cols = Math.max(1, packed.columnCount)
  const rangeStart = Math.min(...intervals.map((item) => item.start))
  const rangeEnd = Math.max(...intervals.map((item) => item.end))
  const spine = hourSpine(rangeStart, rangeEnd)
  const height = Math.max(120, (spine.rangeEnd - spine.rangeStart) * TIMELINE_PX_PER_MIN)
  const moves = (plan.moves || []).filter((move) => move.workflow === workflow)
  const colors = moveColorMap(moves)
  const highlight = state.focusMove || null
  const expanded = state.expandedStops || {}
  const columns = Array.from({ length: cols }, (_, column) => {
    const cards = stops
      .filter((stop) => packed.byId[stop.id] === column)
      .map((stop) => timelineCard(stop, spine.rangeStart, plan.settings.machineAssignment, highlight, colors, expanded[stop.id]))
      .join('')
    return `<div class="plan-col" data-col="${column}">${cards}</div>`
  }).join('')
  const marks = spine.marks.map((minute) => {
    const top = (minute - spine.rangeStart) * TIMELINE_PX_PER_MIN
    return `<div class="plan-hour" style="top:${top}px"><span>${esc(clockLabel(formatMinutes(minute)))}</span></div>`
  }).join('')
  const ticks = movesGroupedByMinute(moves).map(([minute, group]) => {
    const top = (minute - spine.rangeStart) * TIMELINE_PX_PER_MIN
    const on = highlight && (highlight.atMinute === minute || group.some((move) => move.id === highlight.moveId))
    const color = colors.get(group[0].id) || MOVE_COLORS[0]
    const froms = [...new Set(group.map((move) => move.fromStopId))].join(',')
    const tos = [...new Set(group.map((move) => move.toStopId))].join(',')
    const label = group[0].atLabel || clockLabel(formatMinutes(minute))
    return `<button type="button" class="plan-tick ${on ? 'is-on' : ''}" style="top:${top}px;${moveColorStyle(color)}" data-act="focus-move" data-move="${esc(group[0].id)}" data-at="${minute}" data-from="${esc(group[0].fromStopId)}" data-to="${esc(group[0].toStopId)}" data-froms="${esc(froms)}" data-tos="${esc(tos)}" aria-label="Transfer at ${esc(label)}"></button>`
  }).join('')
  const boardHeight = height + TIMELINE_SCROLL_PAD
  return `<div class="plan-timeline-scroll">
      <div class="plan-timeline" style="--timeline-height:${boardHeight}px;--timeline-cols:${cols};--timeline-col-width:${TIMELINE_COL_WIDTH}px">
        <div class="plan-spine" aria-hidden="false">${marks}${ticks}</div>
        <div class="plan-columns">${columns}</div>
      </div>
    </div>`
}

function timelineCard(stop, rangeStart, assigning, highlight, colors = new Map(), isExpanded = false) {
  const start = stop.windowStartMinute ?? minutesOf(stop.windowStart)
  const end = stop.windowEndMinute ?? minutesOf(stop.windowEnd)
  const top = (start - rangeStart) * TIMELINE_PX_PER_MIN
  const height = Math.max(56, (end - start) * TIMELINE_PX_PER_MIN)
  const locked = Boolean(stop.startedAt)
  const focus = highlight && (
    highlight.from === stop.id
    || highlight.to === stop.id
    || (highlight.fromIds || []).includes(stop.id)
    || (highlight.toIds || []).includes(stop.id)
  )
  const kicker = stop.isReturn
    ? 'Return'
    : stop.status === 'incomplete'
      ? 'Incomplete'
      : stop.status === 'partial'
        ? 'Partly done'
        : ''
  const crewCount = (stop.crew || []).length
  const contentGuess = 64 + crewCount * 42 + (stop.bylawWarning ? 28 : 0) + (assigning ? 22 : 0) + (kicker ? 18 : 0)
  const clipped = contentGuess > height + 8
  const expand = clipped || isExpanded
    ? `<button type="button" class="tl-expand" data-act="toggle-card-expand" data-id="${esc(stop.id)}" aria-expanded="${isExpanded ? 'true' : 'false'}" aria-label="${isExpanded ? 'Collapse card' : 'Expand card'}">${isExpanded ? '▴' : '▾'}</button>`
    : ''
  return `<article class="tl-card ${focus ? 'is-focus' : ''}${stop.status === 'incomplete' ? ' is-incomplete' : ''}${isExpanded ? ' is-expanded' : ''}" style="top:${top}px;--card-h:${height}px;height:${isExpanded ? 'auto' : `${height}px`};min-height:${height}px" data-stop="${esc(stop.id)}">
      <div class="tl-card-main">
        <div class="tl-card-body">
          ${kicker ? `<p class="kicker">${esc(kicker)}</p>` : ''}
          <h2><a href="#/stop/${stop.id}">${esc(stop.siteName)}</a></h2>
          <p class="muted">${esc(clockLabel(stop.windowStart))}–${esc(clockLabel(stop.windowEnd))}${stop.releaseAt ? ` · leave ${esc(clockLabel(stop.releaseAt))}` : ''}</p>
          ${stop.bylawWarning ? `<p class="banner">${esc(stop.bylawWarning)}</p>` : ''}
          ${assigning ? `<p class="muted">${esc((stop.crew || []).map((seat) => seat.machineCode || 'No machine').filter(Boolean).join(' · '))}</p>` : ''}
        </div>
        <div class="tl-crew" role="group" aria-label="Crew">
          ${(stop.crew || []).map((seat) => timelineCrewChip(stop, seat, locked, colors)).join('')}
        </div>
      </div>
      ${expand}
    </article>`
}

function timelineCrewChip(stop, seat, locked, colors = new Map()) {
  const leaving = Boolean(seat.leaving && seat.releaseAt)
  const joining = Boolean(seat.joining)
  const joinColor = colors.get(seat.joinMoveId) || ''
  const leaveColor = colors.get(seat.leaveMoveId || (leaving ? seat.moveId : '')) || ''
  const joinArrow = joining ? `<span class="tl-arrow tl-arrow-in" style="${moveColorStyle(joinColor)}" aria-hidden="true"></span>` : ''
  const leaveArrow = leaving ? `<span class="tl-arrow tl-arrow-out" style="${moveColorStyle(leaveColor)}" aria-hidden="true"></span>` : ''
  const body = `${joinArrow}<span class="tl-chip-name">${esc(seat.operatorLabel)}</span>${leaveArrow}`
  const moveId = seat.leaveMoveId || seat.moveId || ''
  if (locked) return `<span class="tl-chip">${body}</span>`
  return `<button type="button" class="tl-chip" data-act="open-operator-move" data-stop="${esc(stop.id)}" data-operator="${esc(seat.operatorId)}" data-name="${esc(seat.operatorLabel)}" data-at="${esc(seat.releaseAt || stop.windowEnd || '')}" data-to="${esc(seat.moveToStopId || '')}" data-move="${esc(moveId)}">${body}</button>`
}

async function planView(workflow) {
  await ensureCatalog()
  const plan = await loadPlan()
  const info = plan.workflows.find((item) => item.id === workflow)
  const stops = plan.stops.filter((stop) => stop.workflow === workflow)
  const begun = (plan.stops || []).some((stop) => stop.workflow === workflow && stop.startedAt)
  return screen({
    kicker: info.label,
    title: planName(),
    lede: workflow === 'hauling'
      ? 'Snow is hauled away from the site. Travel and load time the stop.'
      : workflow === 'sanding'
        ? 'The sander can cover more than one site at a time.'
        : 'One timeline for the plan. Overlapping sites open columns beside the hour spine.',
    back: '#/home',
    body: `${whenControl()}
      ${planCopyTool(workflow, plan)}
      <div class="plan-board">
        <label class="field"><span>Starts at</span><input type="time" data-act="plan-start" data-workflow="${esc(workflow)}" value="${esc(plan.starts?.[workflow] || '')}" ${begun ? 'disabled' : ''}></label>
        ${planTimelineBoard(workflow, plan)}
        <a class="primary" href="#/wizard/${workflow}/site">Add</a>
        <button type="button" class="back wide" data-go="#/home">Done</button>
      </div>
      ${moveDialog(plan, workflow)}
      ${planClearTool(workflow, plan)}`,
  })
}

function chooseCrew(workflow, plan) {
  const crew = plan.teamCrew?.[workflow]?.[String(currentTeam(workflow))] || []
  const names = crew.map((seat) => seat.operatorLabel).join(', ')
  return `<button type="button" class="crew-pick" data-act="open-crew" data-workflow="${esc(workflow)}">Choose Crew</button>
    <p class="muted">${names ? esc(names) : 'No crew on this team yet.'}</p>`
}

function crewDialog(workflow, plan) {
  const catalog = state.catalog
  if (!catalog) return ''
  const crew = plan.teamCrew?.[workflow]?.[String(currentTeam(workflow))] || []
  const selected = new Set(crew.map((seat) => seat.operatorId))
  const machineType = { pushing: 'loader', sanding: 'sander', hauling: 'haul_truck' }[workflow]
  const machines = plan.settings.machineAssignment ? catalog.machines.filter((machine) => machine.type === machineType) : []
  return `<dialog class="copy-dialog crew-dialog">
      <form class="stack" data-form="save-crew">
        <p class="kicker">Choose Crew</p>
        <p>Team ${currentTeam(workflow)}. This is who starts the day.</p>
        <div class="stack">${catalog.operators.map((person) => {
          const elsewhere = startingTeam(workflow, person.id)
          const planName = elsewhere ? '' : otherPlan(workflow, person.id)
          const machineField = plan.settings.machineAssignment ? `<label class="field crew-machine" data-for="${esc(person.id)}" ${selected.has(person.id) ? '' : 'hidden'}><span>${esc(person.label)}</span><select name="machine:${esc(person.id)}">
            <option value="">No machine</option>
            ${machines.map((machine) => `<option value="${esc(machine.id)}" ${crew.find((seat) => seat.operatorId === person.id)?.machineId === machine.id ? 'selected' : ''}>${esc(machine.code)}</option>`).join('')}
          </select></label>` : ''
          return `<button type="button" class="tap ${selected.has(person.id) ? 'is-on' : ''}" data-act="toggle-crew" data-id="${esc(person.id)}" data-name="${esc(person.label)}" ${elsewhere ? `data-taken="1" data-team="${esc(elsewhere)}"` : planName ? `data-taken="1" data-plan="${esc(planName)}"` : ''}>
            <span class="tap-title">${esc(person.label)}</span>
            ${elsewhere ? `<span class="muted">already on Team ${esc(elsewhere)}</span>` : planName ? `<span class="muted">already on ${esc(planName)}</span>` : ''}
          </button>${machineField}`
        }).join('')}</div>
        <button class="primary" type="submit">Save crew</button>
        <button class="back" type="button" data-act="close-crew">Cancel</button>
      </form>
    </dialog>`
}

function moveDialog(plan, workflow) {
  const stops = (plan.stops || []).filter((stop) => stop.workflow === workflow)
  return `<dialog class="copy-dialog move-dialog">
      <form class="stack" data-form="schedule-move">
        <p class="kicker">Operator Edit</p>
        <p class="switch-who">Move them to another site, or remove them from this one.</p>
        <label class="field"><span>Leave at</span><input name="at" type="time" required></label>
        <label class="field"><span>Join site</span>
          <select name="toStopId" required>
            ${stops.map((stop) => `<option value="${esc(stop.id)}">${esc(stop.siteName)} · ${esc(clockLabel(stop.windowStart))}</option>`).join('')}
          </select>
        </label>
        <button class="primary" type="submit">Schedule the move</button>
        <button class="back" type="button" data-act="remove-operator">Remove from this site</button>
        <button class="back" type="button" data-act="cancel-move" hidden>Cancel the move</button>
        <button class="back" type="button" data-act="close-move">Close</button>
      </form>
    </dialog>`
}

function addOperatorDialog(stop, catalog) {
  const onStop = new Set((stop.crew || []).map((seat) => seat.operatorId))
  const people = (catalog.operators || []).filter((person) => !onStop.has(person.id))
  return `<dialog class="copy-dialog add-operator-dialog">
      <div class="stack">
        <p class="kicker">Add operator</p>
        <p class="muted">Adds them for the whole site. Timeline duration scales with crew size.</p>
        ${people.length ? people.map((person) => `<button type="button" class="tap" data-act="add-operator" data-stop="${esc(stop.id)}" data-id="${esc(person.id)}">
          <span class="tap-title">${esc(person.label)}</span>
          <span class="muted">${esc(person.experience || '')}</span>
        </button>`).join('') : '<p class="banner">Everyone is already on this site.</p>'}
        <button class="back" type="button" data-act="close-add-operator">Cancel</button>
      </div>
    </dialog>`
}

function teamDialog(teams) {
  return `<dialog class="copy-dialog team-dialog">
      <div class="stack">
        <p class="kicker">Which team?</p>
        ${teams.map((team) => `<button type="button" class="tap" data-act="move-team" data-team="${team}" data-id=""><span class="tap-title">Team ${team}</span></button>`).join('')}
        <button class="back" type="button" data-act="close-team">Cancel</button>
      </div>
    </dialog>`
}

function teamButton(stop, teams) {
  const others = (teams || []).filter((team) => team !== (stop.team || 1))
  if (!others.length) return '<button type="button" disabled aria-label="Change team">↔</button>'
  if (others.length === 1) return `<button type="button" aria-label="Change team" data-act="move-team" data-id="${stop.id}" data-team="${others[0]}">↔</button>`
  return `<button type="button" aria-label="Change team" data-act="open-move-team" data-id="${stop.id}" data-team="${stop.team || 1}">↔</button>`
}

function crewList(crew, assigning, stop, canSwitch) {
  return `<ul class="crew">${crew.map((seat) => {
    const leaving = Boolean(seat.leaving && seat.releaseAt)
    const joining = Boolean(seat.joining)
    const joinMark = joining ? '<span class="tl-arrow tl-arrow-in" aria-hidden="true"></span> ' : ''
    const leaveMark = leaving ? ' <span class="tl-arrow tl-arrow-out" aria-hidden="true"></span>' : ''
    const kind = leaving && joining ? 'is-leave is-join' : leaving ? 'is-leave' : joining ? 'is-join' : ''
    return `<li>
    <div class="crew-line"><strong class="${kind} crew-chip-label">${joinMark}${esc(seat.operatorLabel)}${leaveMark}</strong>${canSwitch && stop && !seat.hideSwitch ? `<button type="button" class="crew-switch" data-act="open-operator-move" data-stop="${esc(stop.id)}" data-operator="${esc(seat.operatorId)}" data-name="${esc(seat.operatorLabel)}" data-at="${esc(seat.releaseAt || stop.windowEnd || '')}" data-to="${esc(seat.moveToStopId || '')}" data-move="${esc(seat.leaveMoveId || seat.moveId || '')}">${seat.releaseLabel ? `Edit · ${esc(seat.releaseLabel)}` : 'Edit'}</button>` : ''}</div>
    ${assigning ? `<span>${esc(seat.machineCode || 'No machine')}</span>` : ''}
  </li>`
  }).join('')}</ul>`
}

function returnControl(stop) {
  if (stop.hasReturn) return '<p class="muted">Coming back later on this plan.</p>'
  if (!stop.releaseAt) return ''
  return `<button type="button" class="tap" data-act="schedule-return" data-id="${esc(stop.id)}" data-workflow="${esc(stop.workflow)}"><span class="tap-title">Put it back later</span><span class="muted">Same site, marked as a return.</span></button>`
}

function card(stop, index, stops, assigning) {
  const title = stop.siteName
  const locked = Boolean(stop.startedAt)
  const prevLocked = index > 0 && Boolean(stops[index - 1].startedAt)
  const nextLocked = index < stops.length - 1 && Boolean(stops[index + 1].startedAt)
  const kicker = stop.isReturn ? 'Return' : stop.status === 'incomplete' ? 'Incomplete' : stop.status === 'partial' ? 'Partly done' : stop.status
  return `<li class="card${stop.status === 'incomplete' ? ' is-incomplete' : ''}">
    <p class="kicker">${esc(kicker)}</p>
    <h2><a href="#/stop/${stop.id}">${esc(title)}</a></h2>
    <p class="muted">${stop.isReturn ? 'Same site, coming back. ' : ''}Start ${esc(clockLabel(stop.windowStart))} · End ${esc(clockLabel(stop.windowEnd))}${stop.releaseAt ? ` · leave ${esc(clockLabel(stop.releaseAt))}` : ''}</p>
    ${returnControl(stop)}
    ${stop.bylawWarning ? `<p class="banner">${esc(stop.bylawWarning)}</p>` : ''}
    ${tags(stop.tags)}
    ${stop.holdReason ? `<p class="banner">${esc(stop.holdReason)}</p>` : ''}
    ${stop.driverNote ? `<p>${esc(stop.driverNote)}</p>` : ''}
    ${crewList(stop.crew, assigning, stop, !locked)}
    <div class="card-moves"><div class="arrows">
      <button type="button" aria-label="Move up" data-act="move-stop" data-id="${stop.id}" data-direction="-1" ${locked || prevLocked || index === 0 ? 'disabled' : ''}>↑</button>
      <button type="button" aria-label="Move down" data-act="move-stop" data-id="${stop.id}" data-direction="1" ${locked || nextLocked || index === stops.length - 1 ? 'disabled' : ''}>↓</button>
    </div></div>
  </li>`
}

async function stopDetail(id) {
  const plan = await loadPlan()
  const stop = plan.stops.find((item) => item.id === id)
  if (!stop) return screen({ title: 'Missing stop', back: '#/home', body: '' })
  if (stop.startedAt) return operatingStop(stop)
  if (state.planConflict?.stopId === stop.id) return conflictStop(stop, state.planConflict)
  return planningStop(stop, plan)
}

function conflictKey(conflict) {
  return `${conflict.operatorId}:${conflict.otherStopId}`
}

function conflictChoiceCards(rows, choices = {}) {
  return rows.map((item) => {
    const key = conflictKey(item)
    const chosen = choices[key] || ''
    const fullyBusy = item.fullyBusy === true
      || (item.freeBeforeMinutes === 0 && item.freeAfterMinutes === 0
        && (item.freeBeforeMinutes != null || item.freeAfterMinutes != null))
    const canBefore = item.canServeBefore === true
    const canAfter = item.canServeAfter === true
      || (item.sameWorkflow && item.freeAfterMinutes > 0 && !fullyBusy)
    const freeNote = fullyBusy
      ? ' No free time in this site’s window — moves are blocked.'
      : (canBefore || canAfter
        ? ' Free time in this window can be scheduled with a move.'
        : '')
    const moveOptions = []
    if (canBefore) {
      moveOptions.push(`<label class="choice"><input type="radio" name="action:${esc(key)}" value="serve-before" ${chosen === 'serve-before' ? 'checked' : ''}> Add for free time before ${esc(item.otherSiteName)} (${esc(clockLabel(item.currentWindowStart))}–${esc(clockLabel(item.leaveForOtherAt || item.otherWindowStart))}), then move to ${esc(item.otherSiteName)}</label>`)
    }
    if (canAfter) {
      moveOptions.push(`<label class="choice"><input type="radio" name="action:${esc(key)}" value="serve-after" ${chosen === 'serve-after' || chosen === 'move-other-end' ? 'checked' : ''}> Add for free time after ${esc(item.otherSiteName)} ends (${esc(clockLabel(item.moveAtOtherEnd || item.otherWindowEnd))}–${esc(clockLabel(item.currentWindowEnd))}) — schedule move from ${esc(item.otherSiteName)}</label>`)
    }
    if (!fullyBusy && item.sameWorkflow && !canBefore && !canAfter
      && item.canServeBefore == null && item.canServeAfter == null) {
      // Legacy same-plan moves when free-portion flags are absent from older payloads.
      moveOptions.push(`<label class="choice"><input type="radio" name="action:${esc(key)}" value="move" ${chosen === 'move' ? 'checked' : ''}> Move from ${esc(item.otherSiteName)} to this site when this site starts (${esc(clockLabel(item.moveAt))})</label>`)
      moveOptions.push(`<label class="choice"><input type="radio" name="action:${esc(key)}" value="move-other-end" ${chosen === 'move-other-end' ? 'checked' : ''}> Move from ${esc(item.otherSiteName)} to this site when ${esc(item.otherSiteName)} ends (${esc(clockLabel(item.moveAtOtherEnd || item.otherWindowEnd))})</label>`)
    }
    return `<fieldset class="conflict-card">
      <legend>${esc(item.operatorLabel)}</legend>
      <p class="muted">Busy on ${esc(item.otherSiteName)} (${esc(clockLabel(item.otherWindowStart))}–${esc(clockLabel(item.otherWindowEnd))}) while this site is ${esc(clockLabel(item.currentWindowStart))}–${esc(clockLabel(item.currentWindowEnd))}.${esc(freeNote)}</p>
      <label class="choice"><input type="radio" name="action:${esc(key)}" value="remove-current" ${chosen === 'remove-current' ? 'checked' : ''}> Remove from <strong>this</strong> site (${esc(item.currentSiteName)})</label>
      <label class="choice"><input type="radio" name="action:${esc(key)}" value="remove-other" ${chosen === 'remove-other' ? 'checked' : ''}> Remove from <strong>${esc(item.otherSiteName)}</strong></label>
      ${moveOptions.join('')}
    </fieldset>`
  }).join('')
}

function buildConflictResolutions(conflict, data) {
  const resolutions = []
  for (const item of conflict.conflicts || []) {
    const key = conflictKey(item)
    const action = data[`action:${key}`]
    if (!action) return { error: `Choose what to do with ${item.operatorLabel}.` }
    const moveActions = new Set(['move', 'move-other-end', 'serve-after', 'serve-before'])
    if (moveActions.has(action) && !item.sameWorkflow) {
      return { error: `${item.operatorLabel}: move only works on the same plan. Remove them from one site instead.` }
    }
    if (moveActions.has(action) && item.fullyBusy) {
      return { error: `${item.operatorLabel}: no free time in this window to schedule a move.` }
    }
    if (action === 'serve-before' && item.canServeBefore === false) {
      return { error: `${item.operatorLabel}: no free time before the other site.` }
    }
    if ((action === 'serve-after' || action === 'move-other-end') && item.canServeAfter === false) {
      return { error: `${item.operatorLabel}: no free time after the other site.` }
    }
    const normalized = action === 'serve-after' ? 'serve-after' : action
    resolutions.push({
      operatorId: item.operatorId,
      otherStopId: item.otherStopId,
      action: normalized,
      at: normalized === 'serve-before'
        ? (item.leaveForOtherAt || item.otherWindowStart)
        : (normalized === 'serve-after' || normalized === 'move-other-end'
          ? (item.moveAtOtherEnd || item.otherWindowEnd)
          : item.moveAt),
    })
  }
  return { resolutions }
}

function conflictStop(stop, conflict) {
  const rows = conflict.conflicts || []
  const body = conflictChoiceCards(rows, conflict.choices || {})
  const submitLabel = conflict.kind === 'add-crew' ? 'Apply and add operator' : 'Apply and save'
  const backLabel = conflict.kind === 'add-crew' ? 'Cancel' : 'Back to editing'
  return screen({
    kicker: 'Busy operators',
    title: stop.siteName,
    lede: conflict.kind === 'add-crew'
      ? 'That operator is busy. Choose a free-portion move or remove them from a site.'
      : 'Choose how to free each operator, then apply and save.',
    body: `<form class="stack plan-stop-form" data-form="resolve-plan-conflict">
        <div class="plan-stop-body stack">${body || '<p class="banner">No conflicts left.</p>'}</div>
        <div class="plan-stop-footer">
          <button class="back wide" type="button" data-act="cancel-plan-conflict">${esc(backLabel)}</button>
          <button class="primary" type="submit">${esc(submitLabel)}</button>
        </div>
      </form>`,
  })
}

function crewEventsFromSeats(crew, startMinute) {
  const events = []
  for (const seat of crew || []) {
    const join = minutesOf(seat.joinAt)
    const leave = minutesOf(seat.releaseAt)
    if (Number.isFinite(join) && join > startMinute) events.push({ at: join, delta: 1 })
    if (Number.isFinite(leave) && leave > startMinute) events.push({ at: leave, delta: -1 })
  }
  return events
}

function planWallEnd(baseMinutes, startMinute, starterCount, events) {
  if (!Number.isFinite(startMinute) || !(baseMinutes > 0)) return null
  return wallEndFromEvents(baseMinutes, startMinute, Math.max(1, starterCount || 1), events || [])
}

async function planningStop(stop, plan) {
  const catalog = await ensureCatalog()
  const site = catalog.sites.find((item) => item.id === stop.siteId)
  const starters = (stop.crew || []).filter((seat) => !seat.joining)
  const crewCount = Math.max(1, starters.length || 1)
  const startMinute = stop.windowStartMinute ?? minutesOf(stop.windowStart)
  const baseMinutes = stop.baseMinutes > 0
    ? stop.baseMinutes
    : (site?.pushMinutes || site?.sandMinutes || site?.haulMinutes || durationBetween(stop.windowStart, stop.windowEnd) || 60)
  const events = crewEventsFromSeats(stop.crew, startMinute)
  const wallEnd = planWallEnd(baseMinutes, startMinute, crewCount, events)
  const wallMinutes = Number.isFinite(wallEnd) ? wallEnd - startMinute : scaledWallMinutes(baseMinutes, crewCount)
  if (state.editorKey !== `plan:${stop.id}`) {
    state.editorKey = `plan:${stop.id}`
    state.form = {
      clientId: site?.clientId || '',
      name: site?.name || stop.siteName,
      address: site?.address || '',
      phone: site?.phone || '',
      usualEnd: site?.windowEnd || '',
      pushHours: hoursFromMinutes(site?.pushMinutes ?? baseMinutes),
      sandHours: hoursFromMinutes(site?.sandMinutes),
      haulHours: hoursFromMinutes(site?.haulMinutes),
      bylawEarliest: site?.bylawEarliest || '',
      area: site?.area ?? '',
      defaultSand: site?.defaultSand ?? '',
      hazards: site?.hazards || '',
      notes: site?.notes || '',
      pushTag: site?.pushTag || 'automatic',
      sandTag: site?.sandTag || 'automatic',
      haulTag: site?.haulTag || 'off',
      planStart: stop.windowStart,
      planEnd: stop.windowEnd || (Number.isFinite(wallEnd) ? formatMinutes(wallEnd) : ''),
      planHours: hoursFromMinutes(baseMinutes),
      planRelease: stop.releaseAt || '',
      fromSiteId: stop.fromSiteId || '',
      travelMinutes: stop.travelMinutes ?? 20,
      loadMinutes: stop.loadMinutes ?? 15,
      unloadMinutes: stop.unloadMinutes ?? 20,
      operatorIds: stop.crew.map((seat) => seat.operatorId),
      note: stop.driverNote || '',
    }
    for (const seat of stop.crew) state.form[`machine:${seat.operatorId}`] = seat.machineId || ''
  }
  const form = state.form
  const siblings = plan.stops.filter((item) => item.workflow === stop.workflow)
    .slice()
    .sort((a, b) => (a.windowStartMinute ?? minutesOf(a.windowStart)) - (b.windowStartMinute ?? minutesOf(b.windowStart)))
  const index = siblings.findIndex((item) => item.id === stop.id)
  const prevLocked = index > 0 && siblings[index - 1].startedAt
  const nextLocked = index >= 0 && index < siblings.length - 1 && siblings[index + 1].startedAt
  const baseHours = form.planHours || hoursFromMinutes(baseMinutes)
  const liveBase = minutesFromHours(baseHours) || baseMinutes
  const liveStart = minutesOf(form.planStart || stop.windowStart)
  const liveEnd = planWallEnd(liveBase, liveStart, crewCount, events)
  const liveWall = Number.isFinite(liveEnd) && Number.isFinite(liveStart)
    ? liveEnd - liveStart
    : scaledWallMinutes(liveBase, crewCount) || wallMinutes
  const wallHours = hoursFromMinutes(liveWall)
  const endDisplay = form.planEnd || stop.windowEnd || (Number.isFinite(liveEnd) ? formatMinutes(liveEnd) : '')
  return screen({
    kicker: 'Planning',
    title: stop.siteName,
    lede: plan.day?.triggerResult ? 'Work has not begun. You can still change this site.' : 'The day has not started. You are editing the plan.',
    body: `<p class="mode mode-plan">Planning</p>
      <form class="stack plan-stop-form" data-form="save-plan-stop" data-crew-events="${esc(JSON.stringify(events))}">
        <div class="plan-stop-body stack">
          <input type="hidden" name="stopId" value="${stop.id}">
          <input type="hidden" name="siteId" value="${stop.siteId}">
          <input type="hidden" name="workflow" value="${stop.workflow}">
          <p class="kicker">This step</p>
          <label class="field"><span>Start</span><input name="planStart" type="time" data-plan="start" required value="${esc(form.planStart || stop.windowStart)}"></label>
          <label class="field"><span>End</span><input name="planEnd" type="time" data-plan="end" readonly tabindex="-1" value="${esc(endDisplay)}"></label>
          <label class="field"><span>Duration, single operator, hours</span><input name="planHours" type="number" min="0.25" step="0.25" data-plan="duration" required value="${esc(baseHours)}"></label>
          <p class="muted" data-plan-helper>${crewCount} operator${crewCount === 1 ? '' : 's'} · timeline duration ${esc(formatHoursLabel(wallHours))}</p>
          <input type="hidden" name="crewCount" value="${crewCount}">
          <input type="hidden" name="workflowKey" value="${esc(stop.workflow)}">
          ${returnControl(stop)}
          ${stop.workflow === 'hauling' ? `<label class="field"><span>Load buffer, minutes</span><input name="loadMinutes" type="number" min="0" required value="${esc(form.loadMinutes)}"></label>
            <label class="field"><span>Travel, minutes</span><input name="travelMinutes" type="number" min="0" required value="${esc(form.travelMinutes)}"></label>
            <label class="field"><span>Unload buffer, minutes</span><input name="unloadMinutes" type="number" min="0" required value="${esc(form.unloadMinutes)}"></label>` : stop.workflow === 'pushing' ? `<label class="field"><span>Leave for the next site at</span><input name="planRelease" type="time" value="${esc(form.planRelease)}"></label>` : ''}
          <div class="card-moves"><div class="arrows">
            <button type="button" aria-label="Move up" data-act="move-stop" data-id="${stop.id}" data-direction="-1" ${index <= 0 || prevLocked ? 'disabled' : ''}>↑</button>
            <button type="button" aria-label="Move down" data-act="move-stop" data-id="${stop.id}" data-direction="1" ${index === siblings.length - 1 || nextLocked ? 'disabled' : ''}>↓</button>
          </div></div>
          ${crewList(stop.crew, plan.settings.machineAssignment, stop, !stop.startedAt)}
          <button class="back wide" type="button" data-act="open-add-operator">Add operator</button>
          <label class="field"><span>Crew note</span><textarea name="note">${esc(form.note)}</textarea></label>
          ${siteDetailFields(form, catalog.settings.units, { end: 'usualEnd' })}
          <button class="back wide" type="button" data-act="remove-stop" data-id="${stop.id}" data-workflow="${stop.workflow}">Remove from the plan</button>
        </div>
        <div class="plan-stop-footer">
          <button class="primary" type="submit">Save plan stop</button>
        </div>
      </form>
      ${moveDialog(plan, stop.workflow)}
      ${addOperatorDialog(stop, catalog)}`,
  })
}

async function operatingStop(stop) {
  const catalog = await ensureCatalog()
  const site = catalog.sites.find((item) => item.id === stop.siteId)
  return screen({
    kicker: 'Operating',
    title: stop.siteName,
    lede: 'The trigger is pulled. You are managing the day.',
    back: `#/plan/${stop.workflow}`,
    body: `<p class="mode mode-live">Operating</p>
      ${site?.phone ? `<p>${esc(site.phone)}</p>` : ''}${stop.notes ? `<p>${esc(stop.notes)}</p>` : ''}${stop.hazards ? `<p class="banner">${esc(stop.hazards)}</p>` : ''}
      ${returnControl(stop)}
      ${crewList(stop.crew, catalog.settings.machineAssignment)}
      <form class="stack" data-form="note">
        <input type="hidden" name="id" value="${stop.id}">
        <label class="field"><span>Crew note</span><textarea name="note">${esc(stop.driverNote)}</textarea></label>
        <button class="primary" type="submit">Save the note</button>
      </form>
      <button class="tap" type="button" data-act="run-long" data-id="${stop.id}" data-minutes="15"><span class="tap-title">Ran 15 minutes long</span></button>
      <button class="tap" type="button" data-act="run-long" data-id="${stop.id}" data-minutes="30"><span class="tap-title">Ran 30 minutes long</span></button>
      <form class="stack" data-form="switch-site">
        <input type="hidden" name="stopId" value="${stop.id}">
        ${stop.crew.map((seat, index) => `<label class="tap"><input type="radio" name="operatorId" value="${seat.operatorId}" ${index === 0 ? 'checked' : ''}> <span class="tap-title">${esc(seat.operatorLabel)}</span></label>`).join('')}
        ${catalog.sites.filter((site) => offers(site, stop.workflow)).map((site) => `<label class="tap"><input type="radio" name="siteId" value="${site.id}"> <span class="tap-title">${esc(site.name)}</span></label>`).join('')}
        <label class="field"><span>New start</span><input name="windowStart" type="time" required value="${esc(stop.windowEnd)}"></label>
        <label class="field"><span>Reason</span><input name="reason" required value="Job ran long"></label>
        <button class="primary" type="submit">Send them on</button>
      </form>`,
  })
}

function offers(site, workflow) {
  return { pushing: site.pushTag, sanding: site.sandTag, hauling: site.haulTag }[workflow] !== 'off'
}

async function wizardView(workflow, step) {
  await ensureCatalog()
  const plan = await loadPlan()
  if (!state.draft || state.draft.workflow !== workflow) {
    state.draft = {
      workflow,
      operatorIds: previousSiteCrew(workflow, plan),
      machines: {},
      travelMinutes: 20,
      loadMinutes: 15,
      unloadMinutes: 20,
      releaseAt: '',
      machineCursor: 0,
    }
  }
  if (step === 'machine' || step === 'confirm') {
    go(`#/wizard/${workflow}/operators`)
    return ''
  }
  if (workflow === 'hauling' && (step === 'from' || step === 'to')) {
    go('#/wizard/hauling/site')
    return ''
  }
  if (step === 'site') return pickSite(workflow, step)
  if (step === 'window') return windowStep()
  if (step === 'times') return haulTimes()
  if (step === 'operators') return operatorStep(workflow)
  if (step === 'conflict') return draftConflictStep(workflow)
  return screen({ title: 'Plan', back: `#/plan/${workflow}`, body: '' })
}

function pickSite(workflow) {
  const sites = state.catalog.sites.filter((site) => offers(site, workflow))
  const taken = new Set((state.plan?.stops || []).filter((stop) => stop.workflow === workflow).map((stop) => stop.siteId))
  return screen({
    kicker: serviceName(workflow),
    title: 'Add a site',
    lede: 'Add the next one. This list stays open.',
    back: `#/plan/${workflow}`,
    body: `<div class="stack">${sites.map((site) => {
      const unavailable = taken.has(site.id)
      return `<article class="site-add">
        <div class="site-copy">
          <p class="site-name">${esc(site.name)}</p>
          <p class="muted">${esc(site.address)}</p>
          ${tags(site.tags)}
          ${site.bylawEarliest ? `<p class="muted">Not before ${esc(site.bylawEarliest)}</p>` : ''}
        </div>
        <button type="button" class="add-site" data-act="add-listed-site" data-id="${esc(site.id)}" ${unavailable ? 'disabled' : ''}>${unavailable ? 'Added' : 'Add'}</button>
      </article>`
    }).join('')}<button type="button" class="back wide" data-go="#/plan/${workflow}">Done Adding Sites</button></div>`,
  })
}

function windowStep() {
  const site = siteById(state.draft.siteId)
  return screen({
    kicker: site?.name || 'Window',
    title: 'What time?',
    lede: site?.bylawEarliest ? `${site.name} cannot start before ${site.bylawEarliest}.` : 'Use the usual window, or change it.',
    back: `#/wizard/${state.draft.workflow}/site`,
    body: `<form class="stack" data-form="window">
      <label class="field"><span>Start</span><input name="windowStart" type="time" required value="${esc(state.draft.windowStart || site?.windowStart || '05:00')}"></label>
      <label class="field"><span>End</span><input name="windowEnd" type="time" required value="${esc(state.draft.windowEnd || site?.windowEnd || '07:00')}"></label>
      ${state.draft.workflow === 'pushing' ? `<label class="field"><span>Leave for the next site at</span><input name="releaseAt" type="time" value="${esc(state.draft.releaseAt || '')}"></label><p class="muted">Optional. The crew can leave before the site is finished.</p>` : ''}
      <button class="primary" type="submit">Choose operators</button>
    </form>`,
  })
}

function haulTimes() {
  const draft = state.draft
  const site = siteById(draft.siteId)
  const duration = planDuration('hauling', site, draft)
  const count = Math.max(1, draft.operatorIds?.length || 1)
  const wall = Math.max(1, scaledWallMinutes(Number.isFinite(duration) ? duration : 0, count))
  const placed = previewPlacement('hauling', wall, site, draft.operatorIds || [])
  return screen({
    kicker: 'Haul',
    title: 'Times and buffers',
    back: '#/wizard/hauling/site',
    body: `<p>Start <span data-step-start>${esc(placed?.start || '')}</span></p>
      <p>End <span data-step-end>${esc(placed?.end || '')}</span></p>
      <form class="stack" data-form="haul-times">
      <label class="field"><span>Load buffer, minutes</span><input name="loadMinutes" type="number" min="0" required data-haul="1" value="${esc(draft.loadMinutes)}"></label>
      <label class="field"><span>Travel, minutes</span><input name="travelMinutes" type="number" min="0" required data-haul="1" value="${esc(draft.travelMinutes)}"></label>
      <label class="field"><span>Unload buffer, minutes</span><input name="unloadMinutes" type="number" min="0" required data-haul="1" value="${esc(draft.unloadMinutes)}"></label>
      <button class="primary" type="submit">Choose operators</button>
    </form>`,
  })
}

async function loadOperatorChoices(workflow, draft) {
  const site = siteById(draft.siteId)
  const base = planDuration(workflow, site, draft)
  const wall = Math.max(1, scaledWallMinutes(base, Math.max(1, draft.operatorIds?.length || 1)))
  refreshDraftPlacement()
  const query = shiftQuery(
    `/api/choices?date=${encodeURIComponent(state.date)}&workflow=${encodeURIComponent(workflow)}&start=${encodeURIComponent(draft.windowStart || '')}&end=${encodeURIComponent(draft.windowEnd || '')}&release=${encodeURIComponent(draft.releaseAt || '')}`,
  )
  let result = await api(query)
  if (result.status !== 200) {
    // Operator toggles must not dead-end the wizard on a bad/transient window.
    let startMin = minutesOf(state.plan?.starts?.[workflow] || '')
    if (!Number.isFinite(startMin)) startMin = minutesOf(site?.windowStart || '')
    if (!Number.isFinite(startMin)) startMin = 5 * 60
    draft.windowStart = formatMinutes(startMin)
    draft.windowEnd = formatMinutes(startMin + wall)
    draft.releaseAt = ''
    result = await api(shiftQuery(
      `/api/choices?date=${encodeURIComponent(state.date)}&workflow=${encodeURIComponent(workflow)}&start=${encodeURIComponent(draft.windowStart)}&end=${encodeURIComponent(draft.windowEnd)}&release=`,
    ))
  }
  return { result, site, wall }
}

async function operatorStep(workflow) {
  const draft = state.draft
  const { result, site, wall } = await loadOperatorChoices(workflow, draft)
  if (result.status !== 200) {
    state.error = result.payload.error || 'Enter a start and an end.'
    const people = state.choices?.operators || state.catalog?.operators || []
    return screen({
      kicker: 'Operators',
      title: 'Who works this site?',
      lede: 'Defaults to the previous site’s operators. Timeline height scales with crew size.',
      back: `#/wizard/${workflow}/site`,
      body: `${state.error ? `<p class="banner">${esc(state.error)}</p>` : ''}
        <div class="stack">${people.map((person) => {
          const id = person.id
          const label = person.label || person.name || id
          return `<button type="button" class="tap ${draft.operatorIds.includes(id) ? 'is-on' : ''}" data-act="toggle-operator" data-id="${id}" data-name="${esc(label)}">
          <span class="tap-title">${esc(label)}</span>
        </button>`
        }).join('')}</div>
        <button class="primary" type="button" data-act="save-stop" ${draft.operatorIds.length ? '' : 'disabled'}>Add to Plan</button>`,
    })
  }
  state.choices = result.payload
  state.error = ''
  return screen({
    kicker: 'Operators',
    title: 'Who works this site?',
    lede: 'Defaults to the previous site’s operators. Busy operators stay selectable — Add to Plan offers remove/move choices when needed.',
    back: `#/wizard/${workflow}/site`,
    body: `${pairingText(draft.operatorIds) ? `<p class="banner">${esc(pairingText(draft.operatorIds))}</p>` : ''}
      <p class="muted">${esc(site?.name || 'Site')} · about ${wall} min on the timeline with ${Math.max(1, draft.operatorIds.length || 1)} operator${(draft.operatorIds.length || 1) === 1 ? '' : 's'}.</p>
      <div class="stack">${result.payload.operators.map((person) => {
        const onPlan = person.onPlan
        const busy = person.state === 'taken'
        return `<button type="button" class="tap ${draft.operatorIds.includes(person.id) ? 'is-on' : ''}" data-act="toggle-operator" data-id="${person.id}" data-name="${esc(person.label)}">
        <span class="tap-title">${esc(person.label)}</span>
        <span class="muted">${esc(person.experience)}</span>
        ${person.suggested ? '<span class="muted">Usual crew</span>' : ''}
        ${onPlan ? `<span class="muted">already on ${esc(person.where)}</span>` : ''}
        ${busy && !onPlan ? `<span class="muted">On ${esc(person.where)} in this window</span>` : ''}
        ${person.state === 'coming' ? `<span class="muted">Coming from ${esc(person.where)}</span>` : ''}
        ${person.where && person.state === 'free' ? `<span class="muted">Also at ${esc(person.where)}</span>` : ''}
      </button>`
      }).join('')}</div>
      <button class="primary" type="button" data-act="save-stop" ${draft.operatorIds.length ? '' : 'disabled'}>Add to Plan</button>`,
  })
}

function draftConflictStep(workflow) {
  const conflict = state.draftConflict
  if (!conflict || conflict.workflow !== workflow) {
    go(`#/wizard/${workflow}/operators`)
    return ''
  }
  const body = conflictChoiceCards(conflict.conflicts || [], conflict.choices || {})
  return screen({
    kicker: 'Busy operators',
    title: conflict.siteName || 'Add to Plan',
    lede: 'Choose how to free each operator (or schedule free-portion moves), then apply and add the site.',
    back: `#/wizard/${workflow}/operators`,
    body: `<form class="stack" data-form="resolve-draft-conflict">
        <div class="stack">${body || '<p class="banner">No conflicts left.</p>'}</div>
        <button class="back wide" type="button" data-act="cancel-draft-conflict">Back to operators</button>
        <button class="primary" type="submit">Apply and add</button>
      </form>`,
  })
}

function pairingText(ids) {
  if (ids.length < 2) return ''
  const rows = ids.map((id) => state.catalog.operators.find((person) => person.id === id))
  if (rows.some((person) => person?.experience === 'experienced')) return ''
  return 'This site has no experienced lead.'
}

function machineStep(workflow) {
  const draft = state.draft
  const operatorId = draft.operatorIds[draft.machineCursor || 0]
  const person = state.catalog.operators.find((item) => item.id === operatorId)
  const machines = (state.choices?.machines || []).filter((machine) => machine.state !== 'unneeded')
  return screen({
    kicker: person?.label || 'Machine',
    title: 'Which machine?',
    lede: 'Optional. Skip it if they will jump in whatever is free.',
    back: `#/wizard/${workflow}/operators`,
    body: `<div class="stack">
      <button type="button" class="tap ${draft.machines[operatorId] ? '' : 'is-on'}" data-act="pick-machine" data-id=""><span class="tap-title">No machine</span></button>
      ${machines.map((machine) => `<button type="button" class="tap ${draft.machines[operatorId] === machine.id ? 'is-on' : ''}" data-act="pick-machine" data-id="${machine.id}" ${machine.state === 'taken' ? 'disabled' : ''}>
        <span class="tap-title">${esc(machine.code)} · ${esc(machine.implement)}</span>
        ${person?.usualMachineId === machine.id ? '<span class="muted">Preferred machine</span>' : ''}
        ${machine.state === 'taken' ? `<span class="muted">On ${esc(machine.where)} in this window</span>` : ''}
        ${machine.state === 'coming' ? `<span class="muted">Coming from ${esc(machine.where)}</span>` : ''}
      </button>`).join('')}
    </div>
    <button class="primary" type="button" data-act="machine-next">Continue</button>`,
  })
}

function confirmCrew() {
  return state.draft.operatorIds.map((id) => {
    const person = state.catalog.operators.find((item) => item.id === id)
    const machine = state.catalog.machines.find((item) => item.id === state.draft.machines[id])
    return `${person?.label || 'Operator'}${machine ? ` · ${machine.code}` : ''}`
  }).join(', ')
}

function confirmBack(workflow) {
  return `#/wizard/${workflow}/${state.catalog.settings.machineAssignment ? 'machine' : 'operators'}`
}

function confirmStep(workflow) {
  const draft = state.draft
  const site = siteById(draft.siteId)
  const ids = draft.operatorIds
  const base = planDuration(workflow, site, draft)
  const wall = scaledWallMinutes(base, Math.max(1, ids.length || 1))
  const placed = previewPlacement(workflow, wall, site)
  draft.windowStart = placed.start
  draft.windowEnd = placed.end
  const people = confirmCrew()
  return screen({
    kicker: 'Confirm',
    title: site?.name || 'Confirm',
    lede: `${clockLabel(draft.windowStart)}–${clockLabel(draft.windowEnd)} · ${wall} min on the timeline`,
    back: confirmBack(workflow),
    body: `<div class="card"><p>${esc(people || 'Choose operators for this site.')}</p>${draft.releaseAt ? `<p>Leave at ${esc(draft.releaseAt)}</p>` : ''}${pairingText(ids) ? `<p class="banner">${esc(pairingText(ids))}</p>` : ''}</div>
      <button class="primary" type="button" data-act="save-stop">Add to the plan</button>`,
  })
}

async function trigger() {
  const plan = await loadPlan()
  return screen({
    kicker: 'Go / no-go',
    title: 'Pull the trigger',
    lede: `${shiftLabel()} · ${planName()}. You decide go or no-go. This starts only that shift.`,
    back: '#/home',
    body: `<form class="stack">
        <label class="field"><span>Snow fallen (${esc(plan.settings.snowUnit)})</span><input name="snow" type="number" min="0" step="0.1"></label>
        <p class="muted">Optional. Kept as a record. It does not decide the shift.</p>
        <button class="primary" type="button" data-act="decide-shift" data-decision="go">It's a go</button>
        <button class="tap" type="button" data-act="decide-shift" data-decision="no_go"><span class="tap-title">No-go</span></button>
      </form>
      ${triggerLog(state.triggerResult?.messages)}`,
  })
}

function deliveryLabel(message) {
  if (message.channel === 'sms') return 'simulated'
  return message.delivered ? 'delivered' : 'not delivered'
}

function triggerLog(messages) {
  if (!messages?.length) return ''
  const lines = messages.map((message) => `${message.channel} · ${deliveryLabel(message)} · ${message.body}`).join('\n')
  const rows = lines.split('\n').reduce((count, line) => count + Math.max(1, Math.ceil(line.length / 36)), 0)
  return `<label class="field"><span>SMS and push log</span><textarea class="log" readonly rows="${Math.min(18, Math.max(6, rows))}">${esc(lines)}</textarea></label>`
}

async function outbox() {
  const result = await api(shiftQuery('/api/messages?date=' + state.date))
  const messages = result.payload.messages || []
  if (state.me.role === 'operator') {
    const seen = new Set()
    const notices = []
    for (const message of messages) {
      const key = `${message.kind}|${message.body}`
      if (seen.has(key)) continue
      seen.add(key)
      notices.push(message)
    }
    return screen({
      kicker: 'Notices',
      title: 'Messages',
      lede: 'Notices sent to you.',
      back: '#/operator',
      body: notices.length ? notices.map((message) => `<article class="card"><p>${esc(message.body)}</p></article>`).join('') : '<p class="empty">No notices yet.</p>',
    })
  }
  return screen({
    kicker: 'Outbox',
    title: 'Messages',
    lede: 'Texts are logged here and are not sent. A push says delivered only when the phone accepted it.',
    back: state.me.role === 'dispatcher' ? '#/home' : '#/operator',
    body: messages.length ? messages.map((message) => `<article class="card"><p class="kicker">${esc(message.channel)} · ${esc(message.kind)} · ${esc(deliveryLabel(message))}</p><p>${esc(message.body)}</p></article>`).join('') : '<p class="empty">No messages for this day.</p>',
  })
}

async function tickets() {
  const result = await api(shiftQuery('/api/tickets?date=' + state.date))
  const rows = result.payload.tickets || []
  return screen({
    kicker: 'Records',
    title: 'Tickets',
    lede: 'Two loaders on one site are one occurrence. Nothing is sent on its own.',
    back: '#/home',
    body: `${rows.map((ticket) => `<article class="card"><h2>${esc(ticket.siteName)}</h2><p>${esc(serviceName(ticket.workflow))} · ${esc(ticket.hours)} h</p><p class="muted">${esc(ticket.billingNote)}</p><p>${esc(ticket.operators.join(', '))}</p></article>`).join('') || '<p class="empty">No tickets yet.</p>'}
      <button class="primary" type="button" data-act="download" data-path="${shiftQuery(`/api/export/dispatcher?date=${state.date}`)}" data-file="dispatcher-export.csv">Dispatcher export</button>`,
  })
}

function exportScreen() {
  return screen({
    kicker: 'Records',
    title: 'Export',
    back: '#/home',
    body: `<button class="primary" type="button" data-act="download" data-path="${shiftQuery(`/api/export/dispatcher?date=${state.date}`)}" data-file="dispatcher-export.csv">Dispatcher export</button>
      <p class="muted">A client export is on each site. It groups every site that shares that client and leaves out meters, operators, and machines.</p>`,
  })
}

async function siteList() {
  const catalog = await ensureCatalog()
  return screen({
    kicker: 'Sites',
    title: 'Sites',
    back: '#/home',
    body: `<div class="stack">${catalog.sites.map((site) => `<a class="tap" href="#/setup/site/${site.id}"><span class="tap-title">${esc(site.name)}</span>${tags(site.tags)}</a>`).join('')}</div>
      <a class="primary" href="#/setup/sites/new">Add a site</a>`,
  })
}

async function unitsScreen() {
  const settings = (await ensureCatalog()).settings
  if (state.editorKey !== 'units') {
    state.editorKey = 'units'
    state.form = {
      units: settings.units,
      machineAssignment: settings.machineAssignment ? '1' : '0',
      jobEdgeNotify: settings.jobEdgeNotify === 'notify' ? 'notify' : 'silent',
    }
  }
  const assigning = state.form.machineAssignment === '1'
  return screen({
    kicker: 'Setup',
    title: 'Settings',
    back: '#/home',
    body: `<button type="button" class="toggle ${assigning ? 'is-on' : ''}" data-act="toggle-assignment">${assigning ? 'Assign Machines ON' : 'Assign Machines OFF'}</button>
      <p class="muted">Enforce assigning machines to operators</p>
      <form class="stack" data-form="save-units">
        <label class="field"><span>Move to the next site</span>
          <select name="jobEdgeNotify">
            <option value="notify" ${state.form.jobEdgeNotify === 'notify' ? 'selected' : ''}>Notify</option>
            <option value="silent" ${state.form.jobEdgeNotify !== 'notify' ? 'selected' : ''}>Silent</option>
          </select>
        </label>
        <p class="muted">Notify sends a push when it is time to move to the next site. A go, a hold, and a team switch still notify when this is Silent.</p>
        ${choice('units', [['imperial', 'Imperial'], ['metric', 'Metric']])}
        <button class="primary" type="submit">Save settings</button>
      </form>
      <button class="tap" type="button" data-act="open-clear-plans"><span class="tap-title">Clear all plans</span><span class="muted">Removes every plan, stop, and go. Sites, operators, machines, and accounts stay.</span></button>
      <dialog class="copy-dialog clear-plans-dialog"><div class="stack">
        <p class="kicker">Clear all plans</p>
        <p>This removes every plan, every stop, and every go. Sites, operators, machines, and accounts stay.</p>
        <button class="primary" type="button" data-act="clear-plans">Clear all plans</button>
        <button class="back" type="button" data-act="close-clear-plans">Cancel</button>
      </div></dialog>`,
  })
}

function choice(key, options) {
  return `<div class="stack">${options.map(([value, label]) => `<button type="button" class="tap ${String(state.form[key]) === value ? 'is-on' : ''}" data-act="set-form" data-key="${key}" data-value="${value}"><span class="tap-title">${esc(label)}</span></button>`).join('')}</div>`
}

async function machineList() {
  const catalog = await ensureCatalog()
  return screen({
    kicker: 'Fleet',
    title: 'Machines',
    back: '#/home',
    body: `<div class="stack">${catalog.machines.map((machine) => `<a class="tap" href="#/setup/machine/${machine.id}"><span class="tap-title">${esc(machine.code)}</span><span class="muted">${esc(machine.implement)}</span></a>`).join('')}</div>
      <a class="primary" href="#/setup/machines/new">Add a machine</a>`,
  })
}

async function machineForm(id) {
  const catalog = await ensureCatalog()
  const existing = catalog.machines.find((machine) => machine.id === id)
  if (state.editorKey !== `machine:${id || 'new'}`) {
    state.editorKey = `machine:${id || 'new'}`
    state.form = {
      code: existing?.code || '',
      type: existing?.type || 'loader',
      implement: existing?.implement || '',
      tracking: trackingMode(existing),
      lastHours: existing?.lastHours ?? '',
      lastKm: existing?.lastKm ?? '',
    }
  }
  const tracking = state.form.tracking
  const showHours = tracking === 'hours' || tracking === 'both'
  const showKilometers = tracking === 'kilometers' || tracking === 'both'
  return screen({
    kicker: 'Machine',
    title: existing ? existing.code : 'New machine',
    back: '#/setup/machines',
    body: `<form class="stack" data-form="save-machine">
        <label class="field"><span>Id</span><input name="code" required value="${esc(state.form.code)}"></label>
        <label class="field"><span>Implement</span><input name="implement" value="${esc(state.form.implement)}"></label>
        <label class="field"><span>Machine Type</span>
          <select name="type" data-key="type">
            ${[['loader', 'Loader'], ['sander', 'Sander'], ['haul_truck', 'Haul truck']].map(([value, label]) => `<option value="${value}" ${state.form.type === value ? 'selected' : ''}>${label}</option>`).join('')}
          </select>
        </label>
        <label class="field"><span>Tracking</span>
          <select name="tracking" data-key="tracking">
            ${[['hours', 'Track Hours'], ['kilometers', 'Track Kilometers'], ['both', 'Track both'], ['none', 'none']].map(([value, label]) => `<option value="${value}" ${tracking === value ? 'selected' : ''}>${label}</option>`).join('')}
          </select>
        </label>
        ${showHours ? `<label class="field"><span>Last hours</span><input name="lastHours" type="number" step="0.1" value="${esc(state.form.lastHours)}"></label>` : ''}
        ${showKilometers ? `<label class="field"><span>Last kilometers</span><input name="lastKm" type="number" step="0.1" value="${esc(state.form.lastKm)}"></label>` : ''}
        ${id ? `<button class="back" type="button" data-act="archive" data-kind="machines" data-id="${esc(id)}">Remove from the fleet</button>` : ''}
        <button class="primary" type="submit" data-id="${esc(id || '')}">Save Machine</button>
      </form>`,
  })
}

function trackingMode(machine) {
  if (!machine) return 'none'
  const hours = machine.trackHours === true
  const kilometers = machine.trackKm === true
  if (hours && kilometers) return 'both'
  if (hours) return 'hours'
  if (kilometers) return 'kilometers'
  return 'none'
}

async function operatorList() {
  const catalog = await ensureCatalog()
  return screen({
    kicker: 'Crew',
    title: 'Operators',
    back: '#/home',
    body: `<div class="stack">${catalog.operators.map((person) => `<a class="tap" href="#/setup/operator/${person.id}"><span class="tap-title">${esc(person.label)}</span><span class="muted">${esc(person.experience)}</span></a>`).join('')}</div>
      <a class="primary" href="#/setup/operators/new">Add an operator</a>`,
  })
}

async function operatorForm(id) {
  const catalog = await ensureCatalog()
  const existing = catalog.operators.find((person) => person.id === id)
  if (state.editorKey !== `operator:${id || 'new'}`) {
    if (state.passwordFor !== id) state.createdPassword = ''
    state.editorKey = `operator:${id || 'new'}`
    state.form = {
      label: existing?.label || '',
      experience: existing?.experience === 'inexperienced' ? 'inexperienced' : 'experienced',
      usualMachineId: existing?.usualMachineId || '',
      phone: existing?.phone || '',
      email: existing?.email || '',
    }
  }
  const experienced = state.form.experience !== 'inexperienced'
  return screen({
    kicker: 'Operator',
    title: existing?.label || 'New operator',
    back: '#/setup/operators',
    body: `<form class="stack" data-form="save-operator">
        <label class="field"><span>Label</span><input name="label" required value="${esc(state.form.label)}"></label>
        <label class="field"><span>Phone for texts</span><input name="phone" value="${esc(state.form.phone)}"></label>
        <label class="field"><span>Email for recovery</span><input name="email" type="email" value="${esc(state.form.email)}"></label>
        <button type="button" class="toggle ${experienced ? 'is-on' : ''}" data-act="toggle-experience">Experienced: ${experienced ? 'YES' : 'NO'}</button>
        <label class="field"><span>Preferred Machine</span>
          <select name="usualMachineId">
            <option value="" ${state.form.usualMachineId ? '' : 'selected'}>None</option>
            ${catalog.machines.map((machine) => `<option value="${machine.id}" ${state.form.usualMachineId === machine.id ? 'selected' : ''}>${esc(machine.code)}</option>`).join('')}
          </select>
        </label>
        ${state.createdPassword ? `<p class="banner">Not emailed. Share this password: ${esc(state.createdPassword)}</p>` : ''}
        ${id ? `<button class="back" type="button" data-act="archive" data-kind="operators" data-id="${esc(id)}">Remove operator</button>` : ''}
        <button class="primary" type="submit" data-id="${esc(id || '')}">Save operator</button>
      </form>`,
  })
}

function durationBetween(start, end) {
  const from = minutesOf(start)
  const to = minutesOf(end)
  if (!Number.isFinite(from) || !Number.isFinite(to)) return ''
  let span = to - from
  // Equal times are empty, not a full day. Only a negative span wraps overnight.
  if (span < 0) span += 24 * 60
  if (span <= 0) return ''
  return span
}

function hoursFromMinutes(minutes) {
  const value = Number(minutes)
  if (!Number.isFinite(value) || value <= 0) return ''
  return String(Math.round((value / 60) * 100) / 100)
}

function minutesFromHours(hours) {
  const value = Number(hours)
  if (!Number.isFinite(value) || value <= 0) return null
  return Math.max(1, Math.round(value * 60))
}

function formatHoursLabel(hours) {
  const value = Number(hours)
  if (!Number.isFinite(value) || value <= 0) return '0h'
  const rounded = Math.round(value * 100) / 100
  return `${rounded}h`
}

function updatePlanHelper(form, wallMinutes, crewCount) {
  const helper = form.querySelector('[data-plan-helper]')
  if (!helper) return
  helper.textContent = `${crewCount} operator${crewCount === 1 ? '' : 's'} · timeline duration ${formatHoursLabel(hoursFromMinutes(wallMinutes))}`
}

function syncPlanWindow(input) {
  const form = input.form
  if (!form) return
  const start = form.querySelector('[data-plan="start"]')
  const duration = form.querySelector('[data-plan="duration"]')
  const end = form.querySelector('[data-plan="end"]')
  if (!start || !duration || !end) return
  // End is display-only. Editing it must never rewrite single-operator duration.
  if (input.dataset.plan === 'end') return
  const startMin = minutesOf(start.value)
  if (!Number.isFinite(startMin)) return
  const crewCount = Math.max(1, Number(form.querySelector('[name="crewCount"]')?.value) || 1)
  const baseMinutes = minutesFromHours(duration.value)
  if (baseMinutes == null) return
  let events = []
  try {
    events = JSON.parse(form.dataset.crewEvents || '[]')
  } catch {
    events = []
  }
  const endMin = planWallEnd(baseMinutes, startMin, crewCount, events)
  const wall = Number.isFinite(endMin) ? endMin - startMin : scaledWallMinutes(baseMinutes, crewCount)
  end.value = formatMinutes(startMin + wall)
  updatePlanHelper(form, wall, crewCount)
  const workflow = form.querySelector('[name="workflowKey"]')?.value
    || form.querySelector('[name="workflow"]')?.value
  const siteField = {
    pushing: form.querySelector('[name="pushHours"]'),
    sanding: form.querySelector('[name="sandHours"]'),
    hauling: form.querySelector('[name="haulHours"]'),
  }[workflow]
  if (siteField && duration.value !== '') siteField.value = duration.value
  captureForm()
}

function syncSiteBaseToPlan(input) {
  const form = input.form
  if (!form) return
  const workflow = form.querySelector('[name="workflowKey"]')?.value
    || form.querySelector('[name="workflow"]')?.value
  if (!workflow || input.dataset.siteBase !== workflow) return
  const start = form.querySelector('[data-plan="start"]')
  const duration = form.querySelector('[data-plan="duration"]')
  const end = form.querySelector('[data-plan="end"]')
  if (!start || !duration || !end) return
  const baseMinutes = minutesFromHours(input.value)
  const crewCount = Math.max(1, Number(form.querySelector('[name="crewCount"]')?.value) || 1)
  if (baseMinutes == null) return
  duration.value = hoursFromMinutes(baseMinutes)
  const startMin = minutesOf(start.value)
  let events = []
  try {
    events = JSON.parse(form.dataset.crewEvents || '[]')
  } catch {
    events = []
  }
  const endMin = planWallEnd(baseMinutes, startMin, crewCount, events)
  const wall = Number.isFinite(endMin) && Number.isFinite(startMin)
    ? endMin - startMin
    : scaledWallMinutes(baseMinutes, crewCount)
  if (Number.isFinite(startMin)) end.value = formatMinutes(startMin + wall)
  updatePlanHelper(form, wall, crewCount)
  captureForm()
}

function syncWindow(input) {
  const form = input.form
  if (!form) return
  const start = form.querySelector('[data-window="start"]')
  const duration = form.querySelector('[data-window="duration"]')
  const end = form.querySelector('[data-window="end"]')
  if (!start || !duration || !end) return
  const startMin = minutesOf(start.value)
  if (!Number.isFinite(startMin)) return
  if (input.dataset.window === 'end') {
    const endMin = minutesOf(end.value)
    if (!Number.isFinite(endMin)) return
    let span = endMin - startMin
    if (span <= 0) span += 24 * 60
    duration.value = String(span)
  } else if (duration.value !== '') {
    const span = Number(duration.value)
    if (!Number.isFinite(span) || span < 0) return
    end.value = formatMinutes(startMin + span)
  }
  captureForm()
}

function serviceSelect(name, label, value) {
  const options = [['automatic', 'Automatic'], ['on_call', 'On call'], ['off', 'Not offered']]
  return `<label class="field"><span>${esc(label)}</span><select name="${name}" ${name === 'sandTag' ? 'data-key="sandTag"' : ''}>${options.map(([option, text]) => `<option value="${option}" ${value === option ? 'selected' : ''}>${text}</option>`).join('')}</select></label>`
}

function siteDetailFields(form, units, names = {}) {
  const areaUnit = units === 'metric' ? 'm²' : 'sq ft'
  const sandUnit = units === 'metric' ? 'm³' : 'yards'
  const showSand = form.sandTag === 'automatic' || form.sandTag === 'on_call'
  const endName = names.end || 'windowEnd'
  return `<section class="form-section">
      <h2 class="form-section-title">Client Info</h2>
      <label class="field"><span>Name</span><input name="name" required value="${esc(form.name || '')}"></label>
      <label class="field"><span>Address</span><input name="address" value="${esc(form.address || '')}"></label>
      <label class="field"><span>Phone</span><input name="phone" type="tel" inputmode="tel" autocomplete="tel" value="${esc(form.phone || '')}"></label>
    </section>
    <section class="form-section">
      <h2 class="form-section-title">Site Time</h2>
      <label class="field"><span>Earliest allowed start</span><input name="bylawEarliest" type="time" value="${esc(form.bylawEarliest || '')}"></label>
      <label class="field"><span>End By</span><input name="${endName}" type="time" value="${esc(form[endName] || form.windowEnd || '')}"></label>
      <p class="muted">Duration is the single-operator hours required to complete the site. More operators shorten the timeline.</p>
      <label class="field"><span>Pushing duration, hours</span><input name="pushHours" type="number" min="0.25" step="0.25" data-site-base="pushing" value="${esc(form.pushHours ?? hoursFromMinutes(form.pushMinutes))}"></label>
      <label class="field"><span>Hauling duration, hours</span><input name="haulHours" type="number" min="0.25" step="0.25" data-site-base="hauling" value="${esc(form.haulHours ?? hoursFromMinutes(form.haulMinutes))}"></label>
      <label class="field"><span>Sanding duration, hours</span><input name="sandHours" type="number" min="0.25" step="0.25" data-site-base="sanding" value="${esc(form.sandHours ?? hoursFromMinutes(form.sandMinutes))}"></label>
    </section>
    <section class="form-section">
      <h2 class="form-section-title">Site Info</h2>
      <label class="field"><span>Area (${esc(areaUnit)})</span><input name="area" type="number" step="0.01" value="${esc(form.area ?? '')}"></label>
      ${showSand
        ? `<label class="field"><span>Default sand (${esc(sandUnit)})</span><input name="defaultSand" type="number" step="0.01" value="${esc(form.defaultSand ?? '')}"></label>`
        : `<input type="hidden" name="defaultSand" value="${esc(form.defaultSand ?? '')}">`}
      <label class="field"><span>Hazards</span><input name="hazards" value="${esc(form.hazards || '')}"></label>
      <label class="field"><span>Notes</span><textarea name="notes">${esc(form.notes || '')}</textarea></label>
      ${serviceSelect('pushTag', 'Pushing', form.pushTag || 'automatic')}
      ${serviceSelect('sandTag', 'Sanding', form.sandTag || 'automatic')}
      ${serviceSelect('haulTag', 'Hauling', form.haulTag || 'off')}
    </section>`
}

async function siteForm(id) {
  const catalog = await ensureCatalog()
  const existing = catalog.sites.find((site) => site.id === id)
  if (state.editorKey !== `site:${id || 'new'}`) {
    state.editorKey = `site:${id || 'new'}`
    state.form = existing ? {
      ...existing,
      pushHours: hoursFromMinutes(existing.pushMinutes),
      sandHours: hoursFromMinutes(existing.sandMinutes),
      haulHours: hoursFromMinutes(existing.haulMinutes),
    } : {
      pushTag: 'automatic', sandTag: 'automatic', haulTag: 'off',
      windowEnd: '07:00',
      pushHours: '', sandHours: '', haulHours: '',
    }
  }
  const form = state.form
  return screen({
    kicker: 'Site',
    title: existing?.name || 'New site',
    back: '#/setup/sites',
    body: `<form class="stack" data-form="save-site">
        ${siteDetailFields(form, catalog.settings.units, { end: 'windowEnd' })}
        ${id && form.clientId ? `<button class="back" type="button" data-act="download" data-path="/api/clients/${form.clientId}/export" data-file="client-export.csv">Client export</button>` : ''}
        ${id ? `<button class="back" type="button" data-act="archive" data-kind="sites" data-id="${esc(id)}">Delete site</button>` : ''}
        <button class="primary" type="submit" data-id="${esc(id || '')}">Save Site</button>
      </form>`,
  })
}

async function account() {
  await refreshPushState()
  return screen({
    kicker: state.me.role,
    title: 'Account',
    lede: state.me.email,
    back: state.me.role === 'dispatcher' ? '#/home' : '#/operator',
    body: `<form class="stack" data-form="password">
        <label class="field"><span>New password</span><input name="password" type="password" minlength="10" required></label>
        <button class="primary" type="submit">Save password</button>
      </form>
      <button class="tap" type="button" data-act="add-passkey"><span class="tap-title">Add a passkey</span></button>
      ${notificationToggle()}
      <button class="back" type="button" data-act="logout">Sign out</button>`,
  })
}

function companyLines(stop) {
  const me = currentOperatorId()
  const others = (stop.crew || []).filter((item) => item.operatorId !== me)
  const left = others.filter((item) => item.closedAt).map((item) => item.operatorLabel)
  const here = others.filter((item) => !item.closedAt).map((item) => item.operatorLabel)
  const who = left.length === 1 ? left[0] : left.length ? `${left.slice(0, -1).join(', ')} and ${left.at(-1)}` : ''
  const gone = who ? `<p>${esc(who)} ${left.length === 1 ? 'has' : 'have'} left.</p>` : ''
  if (!here.length && !left.length) return '<p><span class="muted">With you</span> Just you</p>'
  return `<p><span class="muted">With you</span> ${esc(here.length ? here.join(', ') : 'Just you')}</p>${gone}`
}

function weatherFields(plan, step, required) {
  const temp = step?.weatherTemp ?? plan.day?.weatherTemp
  const note = step?.weatherNote ?? plan.day?.weatherNote ?? ''
  const mark = required ? 'required' : ''
  return `<label class="field"><span>Temperature</span><input name="temperature" type="number" step="0.1" ${mark} value="${esc(temp == null ? '' : temp)}"></label>
    <label class="field"><span>Weather conditions</span><textarea name="conditions" rows="3" ${mark}>${esc(note || '')}</textarea></label>`
}

function readingFields(machine, ending) {
  const hours = machine?.trackHours ? `<label class="field"><span>${ending ? 'Ending' : 'Starting'} hours</span><input name="hours" type="number" step="0.1" required ${ending ? '' : `value="${esc(machine.lastHours ?? '')}"`}></label>` : ''
  const km = machine?.trackKm ? `<label class="field"><span>${ending ? 'Ending' : 'Starting'} kilometers</span><input name="km" type="number" step="0.1" required ${ending ? '' : `value="${esc(machine.lastKm ?? '')}"`}></label>` : ''
  return hours + km
}

function currentSiteFacts(step, stop) {
  const machine = step.machine
  const seat = (stop.crew || []).find((item) => item.operatorId === currentOperatorId())
  const started = stop.clockInLabel || stop.startedLabel || ''
  const leave = stop.releaseAt ? `<p>Leave at ${esc(clockLabel(stop.releaseAt))}</p>` : ''
  const team = seat?.switchTo ? `Team ${seat.switchTo}` : 'another team'
  const job = seat?.releaseLabel ? `<p>Switch to ${esc(team)} at ${esc(seat.releaseLabel)}</p>` : ''
  return `${stop.isReturn ? '<p class="muted">Same site, coming back.</p>' : ''}
    <p><span class="muted">Hazards</span> ${esc(stop.hazards || 'None')}</p>
    <p><span class="muted">Notes</span> ${esc(stop.notes || 'None')}</p>
    ${machine?.code ? `<p><span class="muted">Machine</span> ${esc(machine.code)}</p>` : ''}
    <p><span class="muted">Started</span> ${esc(started || '—')}</p>
    <p><span class="muted">Should end</span> ${esc(clockLabel(stop.windowEnd) || '—')}</p>
    ${leave}${job}
    ${companyLines(stop)}`
}

function clockLabel(value) {
  const total = minutesOf(value)
  if (!Number.isFinite(total)) return ''
  const hour24 = Math.floor(total / 60) % 24
  const minute = total % 60
  const suffix = hour24 >= 12 ? 'PM' : 'AM'
  const hour = hour24 % 12 || 12
  return `${hour}:${String(minute).padStart(2, '0')} ${suffix}`
}

function openTimelineId(nextId) {
  if (state.timelineFor !== nextId) return nextId
  return state.timelineOpenId ?? nextId
}

function siteActions(step, stop, plan) {
  const site = step.site || stop
  const sand = site.workflow === 'sanding' ? (state.catalog?.sandSteps || []).map((item) => `<button class="tap" type="button" data-act="set-sand" data-id="${esc(site.id)}" data-yards="${item.yards}"><span class="tap-title">${esc(item.label)}</span></button>`).join('') : ''
  const haul = site.workflow === 'hauling' ? `<button class="tap" type="button" data-act="add-load" data-id="${esc(site.id)}"><span class="tap-title">Add a load</span></button>` : ''
  const clockedIn = Boolean(stop.clockedIn)
  const clock = clockedIn
    ? `<button type="button" class="primary" data-act="stop-site" data-id="${esc(site.id)}" data-name="${esc(stop.siteName)}">Stop</button>`
    : `<button type="button" class="primary" data-act="prompt-start-site" data-id="${esc(site.id)}" data-name="${esc(stop.siteName)}">Start</button>`
  return `${sand}${haul}
    <label class="field"><span>Comment</span><textarea data-site-comment data-stop="${esc(site.id)}">${esc(state.siteComment || '')}</textarea></label>
    ${clock}
    <button type="button" class="tap" data-act="open-swap" data-id="${esc(site.id)}"><span class="tap-title">Swap machine</span></button>`
}

function operatorTimeline(plan, step, canClock) {
  const nextId = step.site?.id || ''
  return `<div class="timeline">${plan.stops.map((stop) => {
    const working = stop.id === nextId && step.step === 'on-site'
    const open = working || openTimelineId(nextId) === stop.id
    const name = stop.isReturn ? `Return · ${stop.siteName}` : stop.siteName
    const begin = stop.expectedStart || stop.windowStart
    const leaveAt = stop.releaseAt
    const when = stop.clockedIn
      ? `On site · ${stop.startedLabel || '—'}`
      : stop.started
        ? `Stopped · ${stop.startedLabel || '—'}–${stop.endedLabel || '—'}`
        : leaveAt
          ? `${clockLabel(stop.windowStart)} · leave ${clockLabel(leaveAt)}`
          : `${clockLabel(begin)}–${clockLabel(stop.windowEnd)}`
    const head = `<span class="line-copy"><span class="line-name">${working ? '<span class="now">Now</span>' : ''}${esc(name)}</span><span class="line-when">${esc(when)}</span></span>`
    const toggle = working
      ? `<div class="line-toggle" aria-current="true">${head}</div>`
      : `<button type="button" class="line-toggle" data-act="toggle-timeline" data-id="${esc(stop.id)}" data-next="${esc(nextId)}" aria-expanded="${open ? 'true' : 'false'}" aria-label="${esc(name)}, ${open ? 'hide' : 'show'} details">${head}<span class="line-mark" aria-hidden="true">${open ? 'Hide' : 'Show'}</span></button>`
    const body = working
      ? `${currentSiteFacts(step, stop)}${siteActions(step, stop, plan)}`
      : `<p>Expected start ${esc(clockLabel(stop.expectedStart || stop.windowStart))}</p>
        ${stop.joinTeam ? `<p>Join team ${esc(stop.joinTeam)} at ${esc(clockLabel(stop.expectedStart))}</p>` : ''}
        ${leaveAt ? `<p>Leave at ${esc(clockLabel(leaveAt))}</p>` : `<p>Expected end ${esc(clockLabel(stop.windowEnd))}</p>`}
        <p><span class="muted">Hazards</span> ${esc(stop.hazards || 'None')}</p>
        <p><span class="muted">Notes</span> ${esc(stop.notes || 'None')}</p>
        ${companyLines(stop)}
        ${!canClock ? '' : stop.clockedIn
          ? `<button type="button" class="primary" data-act="stop-site" data-id="${esc(stop.id)}" data-name="${esc(stop.siteName)}">Stop</button>`
          : `<button type="button" class="primary" data-act="prompt-start-site" data-id="${esc(stop.id)}" data-name="${esc(stop.siteName)}">Start</button>`}`
    return `<div class="timeline-stop${working ? ' is-current' : ''}">
      ${toggle}
      ${open ? `<div class="line-card">${body}</div>` : ''}
    </div>`
  }).join('')}</div>`
}

function readingModal(step, plan) {
  const machine = step.machine
  const ending = step.step === 'end-meter'
  if (!machine || (step.step !== 'open-shift' && step.step !== 'end-meter')) return ''
  const title = ending ? 'Ending reading' : 'Start the shift'
  return `<div class="modal-back" id="reading-modal">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="reading-title">
      <p id="reading-title" class="reading-title">${title}</p>
      ${machine.code ? `<p class="machine-code">${esc(machine.code)}</p>` : ''}
      <form class="stack" data-form="${ending ? 'end-reading' : 'open-shift'}">
        <input type="hidden" name="machineId" value="${esc(machine.id)}">
        ${ending ? '' : weatherFields(plan, step, true)}
        ${readingFields(machine, ending)}
        <button class="primary" type="submit">${ending ? 'Save ending reading' : 'Open shift'}</button>
      </form>
    </div>
  </div>`
}

function siteWeatherModal(plan, stopId, siteName) {
  if (state.weatherPrompt !== stopId) return ''
  return `<div class="modal-back" id="reading-modal">
    <div class="modal" role="dialog" aria-modal="true" aria-labelledby="reading-title">
      <p id="reading-title" class="reading-title">Weather at ${esc(siteName)}</p>
      <p class="muted">Change it only if it has changed.</p>
      <form class="stack" data-form="site-weather">
        <input type="hidden" name="stopId" value="${esc(stopId)}">
        ${weatherFields(plan, plan.shiftStep, true)}
        <button class="primary" type="submit">Start</button>
        <button class="back" type="button" data-act="cancel-weather">Cancel</button>
      </form>
    </div>
  </div>`
}

function wizardBody(plan) {
  const step = plan.shiftStep || { step: 'waiting', machine: null, site: null, others: [] }
  const site = step.site
  const machine = step.machine
  if (step.step === 'go') {
    return `<p class="ok">It's a go. Start ${esc(step.startLabel)}.</p>
      <button type="button" class="primary" data-act="start-shift">Start Shift</button>
      <p class="kicker">The plan</p>
      ${operatorTimeline(plan, step, false)}`
  }
  if (step.step === 'on-site' && site && state.commentFor !== site.id) {
    const noted = (plan.stops || []).find((item) => item.id === site.id) || {}
    state.commentFor = site.id
    state.siteComment = noted.driverNote || ''
  }
  const canClock = step.step === 'active' || step.step === 'on-site'
  const showPlanLabel = step.step === 'machine' || step.step === 'open-shift'
  const planBelow = `${showPlanLabel ? '<p class="kicker">The plan</p>' : ''}${operatorTimeline(plan, step, canClock)}`
  if (step.step === 'machine') {
    const picker = machine
      ? `<p>Confirm the machine you are using.</p><button type="button" class="tap" data-act="claim-machine" data-id="${esc(machine.id)}" data-code="${esc(machine.code)}"><span class="tap-title">${esc(machine.code)}</span></button>`
      : (() => {
        const groups = plan.machineChoices || []
        if (!groups.length || groups.every((group) => !group.machines.length)) return '<p class="muted">No machine is free.</p>'
        return groups.map((group) => group.machines.length
          ? group.machines.map((item) => `<button type="button" class="tap" data-act="claim-machine" data-id="${esc(item.id)}" data-code="${esc(item.code)}"><span class="tap-title">${esc(item.code)}</span><span class="muted">${esc(group.label)}</span></button>`).join('')
          : `<p class="muted">No ${esc(group.label.toLowerCase())} is free.</p>`).join('')
      })()
    return `${picker}${planBelow}`
  }
  if (step.step === 'open-shift' && machine) {
    return `${planBelow}${readingModal(step, plan)}`
  }
  if (step.step === 'end-meter' && machine) {
    return `${planBelow}${readingModal(step, plan)}`
  }
  if (step.step === 'active' || step.step === 'on-site' || step.step === 'done') {
    const promptStop = state.weatherPrompt
      ? (plan.stops || []).find((item) => item.id === state.weatherPrompt)
      : null
    const weather = promptStop ? siteWeatherModal(plan, promptStop.id, promptStop.isReturn ? `Return · ${promptStop.siteName}` : promptStop.siteName) : ''
    return `${step.step === 'done' ? '<p class="ok">The plan is done.</p>' : ''}${planBelow}${weather}`
  }
  if (step.step === 'stopped') return '<p class="banner">The day is stopped.</p>'
  return `${plan.day?.triggerResult ? '' : '<p class="muted">The day has not started.</p>'}
    ${plan.stops.map((stop) => `<p class="tap"><span class="tap-title">${esc(stop.isReturn ? `Return · ${stop.siteName}` : stop.siteName)}</span><span class="muted">${esc(stop.windowLabel)}</span></p>`).join('') || '<p class="empty">Nothing is assigned for today.</p>'}
    <form class="stack" data-form="weather">
      ${weatherFields(plan, step, false)}
      <button class="primary" type="submit">Save weather</button>
    </form>`
}

async function operatorHome() {
  await ensureCatalog()
  if (state.me.role === 'dispatcher' && !state.actingAs) {
    return screen({
      kicker: 'Operator view',
      title: 'Who are you working as?',
      back: '#/home',
      body: `<div class="stack">${state.catalog.operators.map((person) => `<button class="tap" type="button" data-act="act-as" data-id="${person.id}"><span class="tap-title">${esc(person.label)}</span></button>`).join('')}</div>`,
    })
  }
  const operatorId = currentOperatorId()
  if (!/^\d{4}-\d{2}-\d{2}$/.test(state.date || '') && /^\d{4}-\d{2}-\d{2}$/.test(state.today || '')) state.date = state.today
  const result = await api(shiftQuery(`/api/operator?date=${encodeURIComponent(state.date || '')}&operatorId=${encodeURIComponent(operatorId || '')}`))
  if (result.status !== 200) throw new Error(result.payload?.error || 'The plan did not load.')
  const plan = result.payload
  if (state.error === 'The plan did not load.') state.error = ''
  adoptOperatorShift(plan)
  const step = plan.shiftStep || { step: 'waiting' }
  state.planStamp = planStamp(plan)
  state.shiftStep = step.step
  rememberMove(plan)
  const asDispatcher = state.me.role === 'dispatcher'
  const title = step.step === 'go' ? "It's a go"
    : step.step === 'machine' ? 'Which machine are you using?'
    : step.step === 'open-shift' ? 'Open the shift'
    : step.step === 'end-meter' ? 'Ending reading'
    : step.step === 'stopped' ? 'The day is stopped'
    : step.step === 'done' ? "That's the list"
    : 'The plan'
  return screen({
    kicker: plan.operator.label,
    title,
    lede: step.step === 'start' && step.site?.isReturn ? 'Same site, coming back.' : '',
    back: asDispatcher ? '#/home' : '',
    body: `${asDispatcher ? whenControl() : ''}${wizardBody(plan)}${asDispatcher ? '<button class="back" type="button" data-act="clear-acting">Switch operator</button>' : ''}`,
  })
}

function currentOperatorId() {
  return state.me.role === 'operator' ? state.me.operatorId : state.actingAs
}

function readingMachine(machine, role) {
  if (!machine) return ''
  const leaving = role === 'leave'
  const hours = machine.trackHours ? `<label class="field"><span>${leaving ? 'Ending' : 'Starting'} hours</span><input name="${leaving ? 'endHours' : 'startHours'}" type="number" step="0.1" ${leaving ? '' : `value="${esc(machine.lastHours ?? '')}"`}></label>` : ''
  const km = machine.trackKm ? `<label class="field"><span>${leaving ? 'Ending' : 'Starting'} kilometers</span><input name="${leaving ? 'endKm' : 'startKm'}" type="number" step="0.1" ${leaving ? '' : `value="${esc(machine.lastKm ?? '')}"`}></label>` : ''
  if (!hours && !km) return ''
  return `<div class="reading-machine">
    <p class="machine-code">${esc(machine.code)}</p>
    <p class="muted">${leaving ? 'The machine you are leaving.' : 'The machine you are taking.'}</p>
    ${hours}${km}
  </div>`
}

async function swapScreen(stopId) {
  const operatorId = currentOperatorId()
  const plan = (await api(shiftQuery(`/api/operator?date=${state.date}&operatorId=${operatorId}`))).payload
  const stop = plan.stops.find((item) => item.id === stopId)
  const catalog = await ensureCatalog()
  const seat = stop?.crew.find((item) => item.operatorId === operatorId)
  const current = catalog.machines.find((item) => item.id === seat?.machineId)
  const options = catalog.machines.filter((item) => current && item.type === current.type && item.id !== current.id)
  if (state.editorKey !== `break:${stopId}`) {
    state.editorKey = `break:${stopId}`
    state.form = { toMachineId: options[0]?.id || '' }
  }
  const next = options.find((item) => item.id === state.form.toMachineId)
  return screen({
    kicker: 'Machine swap',
    title: current ? `Leave ${current.code}` : 'No machine yet',
    lede: 'The dispatcher sees the swap. The notice is logged, not sent.',
    back: `#/operator/stop/${stopId}`,
    body: `${options.map((item) => `<button type="button" class="tap ${state.form.toMachineId === item.id ? 'is-on' : ''}" data-act="set-form" data-key="toMachineId" data-value="${item.id}"><span class="tap-title">${esc(item.code)}</span></button>`).join('')}
      <form class="stack" data-form="swap">
        <input type="hidden" name="stopId" value="${stopId}">
        ${readingMachine(current, 'leave')}
        ${readingMachine(next, 'take')}
        <label class="field"><span>Note</span><input name="note" value="Swap machine"></label>
        <button class="primary" type="submit">Swap machine</button>
      </form>`,
  })
}

function fail(message) {
  state.error = message || 'That did not work.'
  state.notice = ''
  state.holdNotice = true
  state.toastText = ''
  draw()
}

async function signedIn(user) {
  state.me = user
  state.error = ''
  state.catalog = null
  state.plan = null
  if (!state.date) {
    const me = await api('/api/me')
    state.today = me.payload.today || state.today
    state.date = me.payload.today || ''
  }
  go(user.role === 'dispatcher' ? '#/home' : '#/operator')
}

function numberOrNull(input) {
  if (input == null || input === '') return null
  return Number(input)
}

function minutesOf(value) {
  const [hour, minute] = String(value).split(':').map(Number)
  return hour * 60 + minute
}

function formatMinutes(total) {
  const hour = Math.floor(total / 60) % 24
  const minute = total % 60
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`
}

function notificationToggle() {
  const on = Boolean(state.pushOn)
  const blocked = typeof Notification !== 'undefined' && Notification.permission === 'denied'
  return `<button type="button" class="toggle ${on ? 'is-on' : ''}" data-act="enable-push">Allow notifications ${on ? 'ON' : 'OFF'}</button>${blocked ? '<p class="muted">Notifications are blocked on this phone. A notice stays in Messages and is not delivered here.</p>' : ''}`
}

function askNotificationPermission() {
  if (typeof Notification === 'undefined') return Promise.resolve('unsupported')
  if (Notification.permission !== 'default') return Promise.resolve(Notification.permission)
  return Notification.requestPermission()
}

async function refreshPushState() {
  if (typeof Notification === 'undefined' || !('serviceWorker' in navigator) || Notification.permission !== 'granted') {
    state.pushOn = false
    return
  }
  try {
    const registration = await navigator.serviceWorker.getRegistration()
    const subscription = registration ? await registration.pushManager.getSubscription() : null
    state.pushOn = Boolean(subscription)
  } catch {
    state.pushOn = false
  }
}

async function disablePush() {
  if ('serviceWorker' in navigator) {
    const registration = await navigator.serviceWorker.getRegistration()
    const subscription = registration ? await registration.pushManager.getSubscription() : null
    if (subscription) await subscription.unsubscribe()
  }
  await api('/api/push/subscribe', { method: 'POST', body: { off: true } })
  state.pushOn = false
}

async function subscribePush() {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false
  if (!('serviceWorker' in navigator)) return false
  const catalog = await ensureCatalog()
  if (!catalog.settings?.vapidPublic) return false
  const registration = await navigator.serviceWorker.register('./sw.js')
  const ready = registration || await navigator.serviceWorker.ready
  const existing = await ready.pushManager.getSubscription()
  const subscription = existing || await ready.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: vapidKey(catalog.settings.vapidPublic),
  })
  const result = await api('/api/push/subscribe', { method: 'POST', body: subscription.toJSON() })
  state.pushOn = result.status === 200
  return state.pushOn
}

function vapidKey(value) {
  const padding = '='.repeat((4 - (value.length % 4)) % 4)
  const base64 = (value + padding).replace(/-/g, '+').replace(/_/g, '/')
  const raw = atob(base64)
  const output = new Uint8Array(raw.length)
  for (let index = 0; index < raw.length; index += 1) output[index] = raw.charCodeAt(index)
  return output
}

const actions = {
  async login(data) {
    const permission = askNotificationPermission()
    const result = await api('/api/auth/login', { method: 'POST', body: data })
    if (result.status !== 200) return fail(result.payload.error)
    await signedIn(result.payload.user)
    if ((await permission) === 'granted') await subscribePush().catch(() => {})
  },
  async 'passkey-login'() {
    const permission = askNotificationPermission()
    try {
      const options = await api('/api/passkey/login/options', { method: 'POST', body: {} })
      const credential = await startAuthentication({ optionsJSON: options.payload })
      const result = await api('/api/passkey/login/verify', { method: 'POST', body: credential })
      if (result.status !== 200) return fail(result.payload.error)
      await signedIn(result.payload.user)
      if ((await permission) === 'granted') await subscribePush().catch(() => {})
    } catch (error) {
      fail(error.message || 'The passkey was not accepted.')
    }
  },
  async 'recover-request'(data) {
    const result = await api('/api/auth/recovery/request', { method: 'POST', body: data })
    if (result.status !== 200) return fail(result.payload.error)
    state.recoverEmail = data.email
    state.recovery = result.payload
    draw()
  },
  async 'recover-verify'(data) {
    const result = await api('/api/auth/recovery/verify', { method: 'POST', body: { email: state.recoverEmail, code: data.code } })
    if (result.status !== 200) return fail(result.payload.error)
    await signedIn(result.payload.user)
  },
  'open-when'() {
    state.pendingShift = state.shift
    const dialog = document.querySelector('.when-dialog')
    dialog?.querySelectorAll('[data-act="choose-shift"]').forEach((button) => {
      const on = button.dataset.shift === state.shift
      button.classList.toggle('is-on', on)
      button.setAttribute('aria-selected', on ? 'true' : 'false')
    })
    const input = dialog?.querySelector('input[name="date"]')
    if (input) input.value = state.date
    dialog?.showModal()
  },
  'close-when'() {
    document.querySelector('.when-dialog')?.close()
  },
  'choose-shift'(button) {
    state.pendingShift = button.dataset.shift === 'night' ? 'night' : 'morning'
    button.closest('.shift-tabs')?.querySelectorAll('[data-act="choose-shift"]').forEach((item) => {
      const on = item === button
      item.classList.toggle('is-on', on)
      item.setAttribute('aria-selected', on ? 'true' : 'false')
    })
  },
  'pick-when'(data) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(data.date || '')) return fail('Pick a date.')
    state.date = data.date
    state.shift = state.pendingShift === 'night' ? 'night' : 'morning'
    state.plan = null
    document.querySelector('.when-dialog')?.close()
    draw()
  },
  async 'set-team'(button) {
    const workflow = button.dataset.workflow
    const next = Number(button.dataset.team)
    const current = currentTeam(workflow)
    if (next === current || state.teamSliding) return
    state.teamSliding = true
    const pane = document.querySelector('.plan-pane')
    if (pane) {
      pane.classList.add(next > current ? 'out-left' : 'out-right')
      await new Promise((resolve) => setTimeout(resolve, 240))
    }
    state.teamByWorkflow[workflow] = next
    state.teamSlide = next > current ? 'from-right' : 'from-left'
    await draw()
    const incoming = document.querySelector('.plan-pane')
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        incoming?.classList.remove('from-right', 'from-left')
        state.teamSlide = ''
        state.teamSliding = false
      })
    })
  },
  async 'add-team'(button) {
    if (state.teamSliding) return
    const workflow = button.dataset.workflow
    const result = await api('/api/plan/team', { method: 'POST', body: { date: state.date, shift: state.shift, workflow } })
    if (result.status !== 200) return fail(result.payload.error)
    const next = result.payload.teams[workflow].at(-1)
    state.teamSliding = true
    const pane = document.querySelector('.plan-pane')
    if (pane) {
      pane.classList.add('out-left')
      await new Promise((resolve) => setTimeout(resolve, 240))
    }
    state.teamByWorkflow[workflow] = next
    state.plan = result.payload
    state.teamSlide = 'from-right'
    await draw()
    const incoming = document.querySelector('.plan-pane')
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        incoming?.classList.remove('from-right', 'from-left')
        state.teamSlide = ''
        state.teamSliding = false
      })
    })
  },
  async 'move-team'(button) {
    document.querySelector('.team-dialog')?.close()
    const result = await api(`/api/stops/${button.dataset.id}/team`, { method: 'POST', body: { team: Number(button.dataset.team) } })
    if (result.status !== 200) return fail(result.payload.error)
    state.plan = result.payload
    state.editorKey = ''
    draw()
  },
  'open-move-team'(button) {
    const dialog = document.querySelector('.team-dialog')
    dialog?.querySelectorAll('[data-act="move-team"]').forEach((item) => {
      item.dataset.id = button.dataset.id
      item.hidden = item.dataset.team === button.dataset.team
    })
    dialog?.showModal()
  },
  'close-team'() {
    document.querySelector('.team-dialog')?.close()
  },
  'open-operator-move'(button) {
    state.switchSeat = { stopId: button.dataset.stop, operatorId: button.dataset.operator, moveId: button.dataset.move || '' }
    const dialog = document.querySelector('.move-dialog')
    if (!dialog) return
    const who = dialog.querySelector('.switch-who')
    if (who) who.textContent = `${button.dataset.name}: move to another site, or remove from this one.`
    const input = dialog.querySelector('[name="at"]')
    if (input) input.value = button.dataset.at || ''
    const select = dialog.querySelector('[name="toStopId"]')
    if (select) {
      const from = (state.plan?.stops || []).find((stop) => stop.id === button.dataset.stop)
      const ordered = from ? destinationOrder({
        id: from.id,
        window_start: from.windowStartMinute ?? minutesOf(from.windowStart),
        window_end: from.windowEndMinute ?? minutesOf(from.windowEnd),
      }, (state.plan?.stops || [])
        .filter((stop) => stop.workflow === from.workflow && stop.id !== from.id)
        .map((stop) => ({
          id: stop.id,
          window_start: stop.windowStartMinute ?? minutesOf(stop.windowStart),
          window_end: stop.windowEndMinute ?? minutesOf(stop.windowEnd),
          siteName: stop.siteName,
          windowStart: stop.windowStart,
        }))) : []
      const labels = new Map((state.plan?.stops || []).map((stop) => [stop.id, `${stop.siteName} · ${clockLabel(stop.windowStart)}`]))
      select.innerHTML = ordered.map((stop) => `<option value="${esc(stop.id)}">${esc(labels.get(stop.id) || stop.id)}</option>`).join('')
      for (const option of select.options) option.hidden = option.value === button.dataset.stop
      const chosen = [...select.options].find((option) => option.value === button.dataset.to && !option.hidden)
      const next = chosen || [...select.options].find((option) => !option.hidden)
      if (next) select.value = next.value
      select.required = ordered.length > 0
      select.disabled = ordered.length === 0
    }
    const cancel = dialog.querySelector('[data-act="cancel-move"]')
    if (cancel) cancel.hidden = !button.dataset.move
    dialog.showModal()
  },
  'close-move'() {
    document.querySelector('.move-dialog')?.close()
  },
  async 'cancel-move'() {
    const seat = state.switchSeat
    if (!seat?.moveId) return
    const result = await api(`/api/stops/${seat.stopId}/move-crew`, { method: 'POST', body: {
      operatorId: seat.operatorId, cancel: true,
    } })
    if (result.status !== 200) return fail(result.payload.error)
    document.querySelector('.move-dialog')?.close()
    state.plan = result.payload
    state.switchSeat = null
    draw()
  },
  async 'remove-operator'() {
    const seat = state.switchSeat
    if (!seat) return
    const result = await api(`/api/stops/${seat.stopId}/remove-crew`, {
      method: 'POST',
      body: { operatorId: seat.operatorId },
    })
    if (result.status !== 200) return fail(result.payload.error)
    document.querySelector('.move-dialog')?.close()
    state.plan = result.payload
    state.switchSeat = null
    state.editorKey = ''
    draw()
  },
  'open-add-operator'() {
    document.querySelector('.add-operator-dialog')?.showModal()
  },
  'close-add-operator'() {
    document.querySelector('.add-operator-dialog')?.close()
  },
  async 'add-operator'(button) {
    const stopId = button.dataset.stop
    const operatorId = button.dataset.id
    const result = await api(`/api/stops/${stopId}/add-crew`, {
      method: 'POST',
      body: { operatorId },
    })
    if (result.status === 409 && Array.isArray(result.payload.conflicts)) {
      document.querySelector('.add-operator-dialog')?.close()
      const stop = (state.plan?.stops || []).find((row) => row.id === stopId)
      state.error = ''
      state.planConflict = {
        stopId,
        kind: 'add-crew',
        workflow: stop?.workflow || state.route?.workflow,
        pending: { operatorId },
        conflicts: result.payload.conflicts,
        choices: {},
      }
      go(`#/stop/${stopId}`)
      return
    }
    if (result.status !== 200) return fail(result.payload.error)
    document.querySelector('.add-operator-dialog')?.close()
    state.plan = result.payload
    state.catalog = null
    state.editorKey = ''
    draw()
  },
  async 'schedule-move'(data) {
    const seat = state.switchSeat
    if (!seat) return
    const result = await api(`/api/stops/${seat.stopId}/move-crew`, { method: 'POST', body: {
      operatorId: seat.operatorId, at: data.at, toStopId: data.toStopId,
    } })
    if (result.status !== 200) return fail(result.payload.error)
    document.querySelector('.move-dialog')?.close()
    state.plan = result.payload
    state.switchSeat = null
    draw()
  },
  'focus-move'(button) {
    const at = Number(button.dataset.at)
    state.focusMove = {
      moveId: button.dataset.move,
      atMinute: Number.isFinite(at) ? at : null,
      from: button.dataset.from,
      to: button.dataset.to,
      fromIds: String(button.dataset.froms || button.dataset.from || '').split(',').filter(Boolean),
      toIds: String(button.dataset.tos || button.dataset.to || '').split(',').filter(Boolean),
    }
    draw()
  },
  'open-operator-switch'(button) {
    return actions['open-operator-move'](button)
  },
  'close-switch'() {
    document.querySelector('.move-dialog')?.close()
  },
  async 'cancel-switch'() {
    return actions['cancel-move']()
  },
  async 'schedule-switch'(data) {
    return actions['schedule-move'](data)
  },
  'open-clear-plans'() {
    document.querySelector('.clear-plans-dialog')?.showModal()
  },
  'close-clear-plans'() {
    document.querySelector('.clear-plans-dialog')?.close()
  },
  async 'clear-plans'() {
    const result = await api('/api/plan/clear-all', { method: 'POST', body: {} })
    if (result.status !== 200) return fail(result.payload.error)
    document.querySelector('.clear-plans-dialog')?.close()
    state.plan = null
    go('#/home', 'All plans are cleared.')
  },
  'toggle-assignment'() {
    captureForm()
    state.form.machineAssignment = state.form.machineAssignment === '1' ? '0' : '1'
    draw()
  },
  'toggle-experience'() {
    captureForm()
    state.form.experience = state.form.experience === 'inexperienced' ? 'experienced' : 'inexperienced'
    draw()
  },
  async 'copy-plan'() {
    const result = await api('/api/plan/copy', { method: 'POST', body: { date: state.date, shift: state.shift } })
    if (result.status !== 200) return fail(result.payload.error)
    state.plan = result.payload
    go('#/home', 'Copied the previous plan.')
  },
  async 'move-stop'(button) {
    captureForm()
    const result = await api(`/api/stops/${button.dataset.id}/move`, { method: 'POST', body: { direction: Number(button.dataset.direction) } })
    if (result.status !== 200) return fail(result.payload.error)
    state.plan = null
    state.error = ''
    draw()
  },
  async 'remove-stop'(button) {
    const result = await api(`/api/stops/${button.dataset.id}`, { method: 'DELETE' })
    if (result.status !== 200) return fail(result.payload.error)
    state.plan = null
    go(`#/plan/${button.dataset.workflow}`)
  },
  async note(data) {
    const result = await api(`/api/stops/${data.id}/note`, { method: 'POST', body: { note: data.note } })
    if (result.status !== 200) return fail(result.payload.error)
    state.plan = null
    go(location.hash, 'Note saved.')
  },
  async 'run-long'(button) {
    const result = await api(`/api/stops/${button.dataset.id}/long`, { method: 'POST', body: { minutes: Number(button.dataset.minutes) } })
    if (result.status !== 200) return fail(result.payload.error)
    state.plan = null
    const plan = await loadPlan()
    const stop = plan.stops.find((item) => item.id === button.dataset.id)
    go(`#/plan/${stop?.workflow || 'pushing'}`, 'The later stops moved.')
  },
  async 'switch-site'(data) {
    const result = await api(`/api/stops/${data.stopId}/switch`, { method: 'POST', body: data })
    if (result.status !== 200) return fail(result.payload.error)
    state.plan = null
    go(`#/plan/${result.payload.workflow}`, 'New go logged. It was not sent to a phone.')
  },
  async 'add-listed-site'(button) {
    if (button.disabled) return
    const workflow = state.draft?.workflow
    const site = siteById(button.dataset.id)
    if (!state.draft) state.draft = { workflow, operatorIds: [], machines: {}, travelMinutes: 20, loadMinutes: 15, unloadMinutes: 20, releaseAt: '', machineCursor: 0 }
    state.draft.siteId = button.dataset.id
    state.draft.fromSiteId = ''
    state.draft.releaseAt = ''
    state.draft.operatorIds = previousSiteCrew(workflow, state.plan)
    state.draft.machines = {}
    state.draft.machineCursor = 0
    if (workflow === 'hauling') {
      go('#/wizard/hauling/times')
      return
    }
    const base = planDuration(workflow, site)
    const wall = scaledWallMinutes(base, Math.max(1, state.draft.operatorIds.length || 1))
    const placed = previewPlacement(workflow, wall, site, state.draft.operatorIds)
    state.draft.windowStart = placed.start
    state.draft.windowEnd = placed.end
    go(`#/wizard/${workflow}/operators`)
  },
  'pick-site'(button) {
    state.draft.siteId = button.dataset.id
    state.draft.fromSiteId = ''
    const site = siteById(button.dataset.id)
    if (!state.draft.operatorIds?.length) state.draft.operatorIds = previousSiteCrew(state.draft.workflow, state.plan)
    if (state.draft.workflow === 'hauling') {
      go('#/wizard/hauling/times')
      return
    }
    const base = planDuration(state.draft.workflow, site)
    const wall = scaledWallMinutes(base, Math.max(1, state.draft.operatorIds.length || 1))
    const placed = previewPlacement(state.draft.workflow, wall, site, state.draft.operatorIds)
    state.draft.windowStart = placed.start
    state.draft.windowEnd = placed.end
    state.draft.releaseAt = ''
    go(`#/wizard/${state.draft.workflow}/operators`)
  },
  window(data) {
    Object.assign(state.draft, data)
    go(`#/wizard/${state.draft.workflow}/operators`)
  },
  'haul-times'(data) {
    state.draft.loadMinutes = data.loadMinutes
    state.draft.travelMinutes = data.travelMinutes
    state.draft.unloadMinutes = data.unloadMinutes
    if (!state.draft.operatorIds?.length) state.draft.operatorIds = previousSiteCrew('hauling', state.plan)
    const site = siteById(state.draft.siteId)
    const duration = planDuration('hauling', site, data)
    const wall = scaledWallMinutes(duration, Math.max(1, state.draft.operatorIds.length || 1))
    const placed = previewPlacement('hauling', wall, site, state.draft.operatorIds)
    if (placed) {
      state.draft.windowStart = placed.start
      state.draft.windowEnd = placed.end
    }
    go('#/wizard/hauling/operators')
  },
  async 'plan-start'(input) {
    const result = await api('/api/plan/start', { method: 'POST', body: { date: state.date, shift: state.shift, workflow: input.dataset.workflow, start: input.value } })
    if (result.status !== 200) return fail(result.payload.error)
    state.plan = result.payload
    draw()
  },
  async 'clear-plan'(button) {
    const result = await api('/api/plan/clear', { method: 'POST', body: { date: state.date, shift: state.shift, workflow: button.dataset.workflow } })
    if (result.status !== 200) return fail(result.payload.error)
    state.plan = result.payload
    go(`#/plan/${button.dataset.workflow}`, 'Plan cleared.')
  },
  'open-copy'() {
    document.querySelector('.copy-dialog')?.showModal()
  },
  'close-copy'() {
    document.querySelector('.copy-dialog')?.close()
  },
  async 'copy-plan-date'(button) {
    const result = await api('/api/plan/copy-from', { method: 'POST', body: { date: state.date, shift: state.shift, workflow: button.dataset.workflow, fromDate: button.dataset.date } })
    if (result.status !== 200) return fail(result.payload.error)
    state.plan = result.payload
    go(`#/plan/${button.dataset.workflow}`, 'Copied that plan.')
  },
  'toggle-operator'(button) {
    const id = button.dataset.id
    const list = state.draft.operatorIds || []
    state.draft.operatorIds = list.includes(id) ? list.filter((item) => item !== id) : [...list, id]
    refreshDraftPlacement()
    draw()
  },
  'operators-next'() {
    return actions['save-stop']()
  },
  'pick-machine'(button) {
    const operatorId = state.draft.operatorIds[state.draft.machineCursor || 0]
    state.draft.machines[operatorId] = button.dataset.id || null
    draw()
  },
  'machine-next'() {
    return actions['save-stop']()
  },
  async 'save-stop'() {
    const draft = state.draft
    const body = { ...draft, date: state.date, shift: state.shift, team: 1 }
    const result = await api('/api/stops', { method: 'POST', body })
    if (result.status === 409 && Array.isArray(result.payload.conflicts)) {
      state.error = ''
      state.draftConflict = {
        workflow: draft.workflow,
        siteName: siteById(draft.siteId)?.name || 'Site',
        pending: body,
        conflicts: result.payload.conflicts,
        choices: {},
      }
      go(`#/wizard/${draft.workflow}/conflict`)
      return
    }
    if (result.status !== 200) return fail(result.payload.error)
    state.draftConflict = null
    state.draft = { workflow: draft.workflow, operatorIds: [...draft.operatorIds], machines: {}, travelMinutes: draft.travelMinutes, loadMinutes: draft.loadMinutes, unloadMinutes: draft.unloadMinutes, releaseAt: '', machineCursor: 0 }
    state.plan = null
    go(`#/plan/${draft.workflow}`, result.payload.warning || 'Added to the plan.')
  },
  'cancel-draft-conflict'() {
    state.draftConflict = null
    state.error = ''
    go(`#/wizard/${state.draft?.workflow || 'pushing'}/operators`)
  },
  async 'resolve-draft-conflict'(data) {
    const conflict = state.draftConflict
    if (!conflict?.pending) return fail('Nothing to resolve.')
    const built = buildConflictResolutions(conflict, data)
    if (built.error) return fail(built.error)
    const result = await api('/api/stops', {
      method: 'POST',
      body: { ...conflict.pending, resolutions: built.resolutions },
    })
    if (result.status === 409 && Array.isArray(result.payload.conflicts)) {
      state.draftConflict = {
        ...conflict,
        conflicts: result.payload.conflicts,
        choices: {},
      }
      state.error = ''
      draw()
      return
    }
    if (result.status !== 200) return fail(result.payload.error)
    const draft = state.draft
    state.draftConflict = null
    state.draft = {
      workflow: draft.workflow,
      operatorIds: [...(draft.operatorIds || [])],
      machines: {},
      travelMinutes: draft.travelMinutes,
      loadMinutes: draft.loadMinutes,
      unloadMinutes: draft.unloadMinutes,
      releaseAt: '',
      machineCursor: 0,
    }
    state.plan = null
    go(`#/plan/${conflict.workflow}`, result.payload.warning || 'Added to the plan.')
  },
  async 'decide-shift'(button) {
    const input = document.querySelector('form [name="snow"]')
    const snow = input && input.value !== '' ? Number(input.value) : null
    const result = await api('/api/trigger', { method: 'POST', body: {
      date: state.date, shift: state.shift, decision: button.dataset.decision, snow,
    } })
    if (result.status !== 200) return fail(result.payload.error)
    state.triggerResult = result.payload
    state.plan = null
    state.notice = result.payload.result === 'go' ? 'Go logged. Nothing was sent to a phone.' : 'No-go. The shift is held. Nothing was sent to a phone.'
    draw()
  },
  async download(button) {
    const response = await fetch(button.dataset.path, { credentials: 'include', headers: { 'x-kakwa': '1' } })
    if (!response.ok) return fail('The export failed.')
    const blob = await response.blob()
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = button.dataset.file
    link.click()
    URL.revokeObjectURL(url)
  },
  'set-form'(button) {
    captureForm()
    state.form[button.dataset.key] = button.dataset.value
    draw()
  },
  async 'save-units'(data) {
    const result = await api('/api/settings', { method: 'PATCH', body: {
      units: state.form.units,
      machineAssignment: state.form.machineAssignment === '1',
      jobEdgeNotify: data.jobEdgeNotify === 'notify' ? 'notify' : 'silent',
    } })
    if (result.status !== 200) return fail(result.payload.error)
    state.catalog = null
    state.plan = null
    state.editorKey = ''
    go('#/setup/units', 'Settings saved.')
  },
  async 'save-machine'(data) {
    const id = document.querySelector('[data-form="save-machine"] button[type="submit"]').dataset.id
    const tracking = data.tracking || state.form.tracking
    const result = await api(id ? `/api/machines/${id}` : '/api/machines', {
      method: id ? 'PATCH' : 'POST',
      body: {
        code: data.code,
        implement: data.implement,
        type: data.type || state.form.type,
        trackHours: tracking === 'hours' || tracking === 'both',
        trackKm: tracking === 'kilometers' || tracking === 'both',
        lastHours: data.lastHours ?? state.form.lastHours,
        lastKm: data.lastKm ?? state.form.lastKm,
      },
    })
    if (result.status !== 200) return fail(result.payload.error)
    state.catalog = null
    state.editorKey = ''
    go('#/setup/machines', 'Machine saved.')
  },
  async 'save-operator'(data) {
    const id = document.querySelector('[data-form="save-operator"] button[type="submit"]').dataset.id
    const result = await api(id ? `/api/operators/${id}` : '/api/operators', {
      method: id ? 'PATCH' : 'POST',
      body: {
        ...data,
        experience: state.form.experience,
        usualMachineId: data.usualMachineId ?? state.form.usualMachineId,
      },
    })
    if (result.status !== 200) return fail(result.payload.error)
    state.catalog = null
    state.createdPassword = result.payload.initialPassword || ''
    state.passwordFor = result.payload.id
    state.editorKey = ''
    go(`#/setup/operator/${result.payload.id}`, result.payload.initialPassword ? 'Not emailed. The password is on this screen.' : 'Operator saved.')
  },
  async 'save-plan-stop'(data) {
    const pushMinutes = minutesFromHours(data.pushHours ?? data.planHours)
    const sandMinutes = minutesFromHours(data.sandHours)
    const haulMinutes = minutesFromHours(data.haulHours)
    const workflow = data.workflow || data.workflowKey
    let baseMinutes = minutesFromHours(data.planHours)
    if (baseMinutes == null) {
      const named = { pushing: pushMinutes, sanding: sandMinutes, hauling: haulMinutes }[workflow]
      baseMinutes = named
    }
    if (baseMinutes == null || !(baseMinutes > 0)) return fail('Enter the single-operator duration in hours.')
    const siteBody = {
      name: data.name,
      address: data.address,
      phone: data.phone,
      windowEnd: data.usualEnd || data.windowEnd || '',
      bylawEarliest: data.bylawEarliest,
      area: data.area,
      defaultSand: data.defaultSand,
      hazards: data.hazards,
      notes: data.notes,
      pushTag: state.form.pushTag,
      sandTag: state.form.sandTag,
      haulTag: state.form.haulTag,
    }
    if (pushMinutes != null) siteBody.pushMinutes = pushMinutes
    if (sandMinutes != null) siteBody.sandMinutes = sandMinutes
    if (haulMinutes != null) siteBody.haulMinutes = haulMinutes
    if (workflow === 'pushing') siteBody.pushMinutes = baseMinutes
    if (workflow === 'sanding') siteBody.sandMinutes = baseMinutes
    if (workflow === 'hauling') siteBody.haulMinutes = baseMinutes
    const siteResult = await api(`/api/sites/${data.siteId}`, {
      method: 'PATCH',
      body: siteBody,
    })
    if (siteResult.status !== 200) return fail(siteResult.payload.error)
    // Server derives wall end from base + crew over time. Do not send an end clock that can rewrite base.
    const stopBody = {
      windowStart: data.planStart,
      baseMinutes,
      releaseAt: data.planRelease || '',
      travelMinutes: Number(data.travelMinutes),
      loadMinutes: Number(data.loadMinutes),
      unloadMinutes: Number(data.unloadMinutes),
    }
    const stopResult = await api(`/api/stops/${data.stopId}`, {
      method: 'PATCH',
      body: stopBody,
    })
    if (stopResult.status === 409 && Array.isArray(stopResult.payload.conflicts)) {
      state.catalog = null
      state.plan = null
      state.error = ''
      state.planConflict = {
        stopId: data.stopId,
        workflow,
        note: data.note || '',
        pending: stopBody,
        conflicts: stopResult.payload.conflicts,
        choices: {},
      }
      go(`#/stop/${data.stopId}`)
      return
    }
    if (stopResult.status !== 200) return fail(stopResult.payload.error)
    await api(`/api/stops/${data.stopId}/note`, { method: 'POST', body: { note: data.note || '' } })
    state.catalog = null
    state.plan = null
    state.editorKey = ''
    state.planConflict = null
    go(`#/plan/${workflow}`, stopResult.payload.warning || 'Plan stop saved.')
  },
  'cancel-plan-conflict'() {
    state.planConflict = null
    state.error = ''
    draw()
  },
  'toggle-card-expand'(button) {
    const id = button.dataset.id
    if (!id) return
    state.expandedStops = { ...(state.expandedStops || {}) }
    if (state.expandedStops[id]) delete state.expandedStops[id]
    else state.expandedStops[id] = true
    draw()
  },
  async 'resolve-plan-conflict'(data) {
    const conflict = state.planConflict
    if (!conflict?.pending) return fail('Nothing to resolve.')
    const built = buildConflictResolutions(conflict, data)
    if (built.error) return fail(built.error)
    if (conflict.kind === 'add-crew') {
      const result = await api(`/api/stops/${conflict.stopId}/add-crew`, {
        method: 'POST',
        body: { ...conflict.pending, resolutions: built.resolutions },
      })
      if (result.status === 409 && Array.isArray(result.payload.conflicts)) {
        state.planConflict = {
          ...conflict,
          conflicts: result.payload.conflicts,
          choices: {},
        }
        state.error = ''
        draw()
        return
      }
      if (result.status !== 200) return fail(result.payload.error)
      state.plan = result.payload
      state.catalog = null
      state.editorKey = ''
      state.planConflict = null
      go(`#/stop/${conflict.stopId}`, 'Operator added.')
      return
    }
    const stopResult = await api(`/api/stops/${conflict.stopId}`, {
      method: 'PATCH',
      body: { ...conflict.pending, resolutions: built.resolutions },
    })
    if (stopResult.status === 409 && Array.isArray(stopResult.payload.conflicts)) {
      state.planConflict = {
        ...conflict,
        conflicts: stopResult.payload.conflicts,
        choices: {},
      }
      state.error = ''
      draw()
      return
    }
    if (stopResult.status !== 200) return fail(stopResult.payload.error)
    await api(`/api/stops/${conflict.stopId}/note`, { method: 'POST', body: { note: conflict.note || '' } })
    const workflow = conflict.workflow
    state.catalog = null
    state.plan = null
    state.editorKey = ''
    state.planConflict = null
    go(`#/plan/${workflow}`, stopResult.payload.warning || 'Plan stop saved.')
  },
  'open-crew'() {
    document.querySelector('.crew-dialog')?.showModal()
  },
  'close-crew'() {
    document.querySelector('.crew-dialog')?.close()
  },
  'open-stop-day'() {
    document.querySelector('.stop-dialog')?.showModal()
  },
  'close-stop-day'() {
    document.querySelector('.stop-dialog')?.close()
  },
  async 'stop-day'() {
    const result = await api('/api/plan/stop', { method: 'POST', body: { date: state.date, shift: state.shift } })
    if (result.status !== 200) return fail(result.payload.error)
    document.querySelector('.stop-dialog')?.close()
    state.plan = result.payload
    go('#/home', 'The day is stopped.')
  },
  async 'start-shift'() {
    const result = await api('/api/operator/shift', { method: 'POST', body: {
      date: state.date, shift: state.shift, operatorId: currentOperatorId(),
    } })
    if (result.status !== 200) return fail(result.payload.error)
    go('#/operator', 'Shift started.')
  },
  async 'claim-machine'(button) {
    const result = await api('/api/operator/machine', { method: 'POST', body: {
      date: state.date, shift: state.shift, operatorId: currentOperatorId(), machineId: button.dataset.id,
    } })
    if (result.status !== 200) return fail(result.payload.error)
    go('#/operator', `Using ${button.dataset.code}.`)
  },
  async 'schedule-return'(button) {
    const result = await api(`/api/stops/${button.dataset.id}/return`, { method: 'POST', body: {} })
    if (result.status !== 200) return fail(result.payload.error)
    state.plan = result.payload
    go(`#/plan/${button.dataset.workflow}`, 'That site is coming back later.')
  },
  'prompt-start-site'(button) {
    state.weatherPrompt = button.dataset.id
    state.weatherPromptName = button.dataset.name || ''
    draw()
  },
  'cancel-weather'() {
    state.weatherPrompt = ''
    state.weatherPromptName = ''
    draw()
  },
  async 'start-site'(button) {
    const result = await api('/api/operator/start', { method: 'POST', body: {
      operatorId: currentOperatorId(), stopId: button.dataset.id,
    } })
    if (result.status !== 200) return fail(result.payload.error)
    state.weatherPrompt = ''
    go('#/operator', `Start ${button.dataset.name}.`)
  },
  async 'site-weather'(data) {
    const comment = document.querySelector('[data-site-comment]')?.value ?? state.siteComment ?? ''
    const result = await api('/api/operator/start', { method: 'POST', body: {
      operatorId: currentOperatorId(),
      stopId: data.stopId,
      temperature: numberOrNull(data.temperature),
      note: data.conditions,
      comment,
    } })
    if (result.status !== 200) return fail(result.payload.error)
    state.weatherPrompt = ''
    state.weatherPromptName = ''
    clearOperatorDraft()
    go('#/operator', 'Started.')
  },
  async 'open-shift'(data) {
    const result = await api('/api/meters/start', { method: 'POST', body: {
      date: state.date,
      shift: state.shift,
      machineId: data.machineId,
      operatorId: currentOperatorId(),
      readings: { hours: numberOrNull(data.hours), km: numberOrNull(data.km) },
      temperature: numberOrNull(data.temperature),
      note: data.conditions,
    } })
    if (result.status !== 200) return fail(result.payload.error)
    clearOperatorDraft()
    go('#/operator', 'Shift opened.')
  },
  async 'start-reading'(data) {
    return actions['open-shift'](data)
  },
  async 'stop-site'(button) {
    const comment = document.querySelector('[data-site-comment]')?.value ?? state.siteComment ?? ''
    const result = await api('/api/operator/stop', { method: 'POST', body: {
      operatorId: currentOperatorId(), stopId: button.dataset.id, comment,
    } })
    if (result.status !== 200) return fail(result.payload.error)
    state.siteComment = ''
    state.commentFor = ''
    clearOperatorDraft()
    go('#/operator', `Stopped at ${button.dataset.name}.`)
  },
  'open-swap'(button) {
    state.siteComment = document.querySelector('[data-site-comment]')?.value ?? state.siteComment ?? ''
    state.commentFor = button.dataset.id
    go(`#/operator/swap/${button.dataset.id}`)
  },
  async 'end-reading'(data) {
    const result = await api('/api/operator/close', { method: 'POST', body: {
      date: state.date,
      shift: state.shift,
      machineId: data.machineId,
      operatorId: currentOperatorId(),
      readings: { hours: numberOrNull(data.hours), km: numberOrNull(data.km) },
    } })
    if (result.status !== 200) return fail(result.payload.error)
    clearOperatorDraft()
    go('#/operator', 'Ending reading saved.')
  },
  'toggle-timeline'(button) {
    const id = button.dataset.id
    const nextId = button.dataset.next || ''
    state.timelineFor = nextId
    state.timelineOpenId = button.getAttribute('aria-expanded') === 'true' ? '' : id
    draw()
  },
  'toggle-crew'(button) {
    if (button.dataset.plan) return fail(`${button.dataset.name} is already on ${button.dataset.plan}.`)
    if (button.dataset.taken) return fail(`already on Team ${button.dataset.team}`)
    button.classList.toggle('is-on')
    const field = document.querySelector(`.crew-machine[data-for="${button.dataset.id}"]`)
    if (field) field.hidden = !button.classList.contains('is-on')
  },
  async 'save-crew'(data) {
    const workflow = document.querySelector('[data-act="open-crew"]')?.dataset.workflow
    const operatorIds = [...document.querySelectorAll('.crew-dialog [data-act="toggle-crew"].is-on')].map((button) => button.dataset.id)
    const machines = {}
    for (const operatorId of operatorIds) machines[operatorId] = data[`machine:${operatorId}`] || null
    const result = await api('/api/plan/crew', { method: 'POST', body: {
      date: state.date, shift: state.shift, workflow, team: currentTeam(workflow), operatorIds, machines,
    } })
    if (result.status !== 200) return fail(result.payload.error)
    document.querySelector('.crew-dialog')?.close()
    state.plan = result.payload
    draw()
  },
  'dismiss-toast'(button) {
    if (button.dataset.kind === 'warn') state.error = ''
    else state.notice = ''
    draw()
  },
  'dismiss-overdue'() {
    const id = state.overdue?.stopId
    if (id && !state.dismissedNotices.includes(id)) state.dismissedNotices.push(id)
    state.overdue = null
    mountOverdue()
  },
  'toggle-plan-operator'(button) {
    captureForm()
    const ids = new Set(state.form.operatorIds || [])
    if (ids.has(button.dataset.id)) ids.delete(button.dataset.id)
    else ids.add(button.dataset.id)
    state.form.operatorIds = [...ids]
    draw()
  },
  async 'save-site'(data) {
    const id = document.querySelector('[data-form="save-site"] button[type="submit"]').dataset.id
    const body = {
      name: data.name,
      address: data.address,
      phone: data.phone,
      windowEnd: data.windowEnd || '',
      bylawEarliest: data.bylawEarliest,
      area: data.area,
      defaultSand: data.defaultSand,
      hazards: data.hazards,
      notes: data.notes,
      pushTag: state.form.pushTag,
      sandTag: state.form.sandTag,
      haulTag: state.form.haulTag,
    }
    const pushMinutes = minutesFromHours(data.pushHours)
    const sandMinutes = minutesFromHours(data.sandHours)
    const haulMinutes = minutesFromHours(data.haulHours)
    if (pushMinutes != null) body.pushMinutes = pushMinutes
    if (sandMinutes != null) body.sandMinutes = sandMinutes
    if (haulMinutes != null) body.haulMinutes = haulMinutes
    const result = await api(id ? `/api/sites/${id}` : '/api/sites', {
      method: id ? 'PATCH' : 'POST',
      body,
    })
    if (result.status !== 200) return fail(result.payload.error)
    state.catalog = null
    state.plan = null
    state.editorKey = ''
    go('#/setup/sites', 'Site saved.')
  },
  async archive(button) {
    const result = await api(`/api/${button.dataset.kind}/${button.dataset.id}`, { method: 'DELETE' })
    if (result.status !== 200) return fail(result.payload.error)
    state.catalog = null
    const home = { machines: '#/setup/machines', operators: '#/setup/operators', sites: '#/setup/sites' }
    go(home[button.dataset.kind] || '#/home', 'Removed.')
  },
  async password(data) {
    const result = await api('/api/me/password', { method: 'POST', body: data })
    if (result.status !== 200) return fail(result.payload.error)
    go('#/account', 'Password saved.')
  },
  async 'add-passkey'() {
    try {
      const options = await api('/api/passkey/register/options', { method: 'POST', body: {} })
      const credential = await startRegistration({ optionsJSON: options.payload })
      const result = await api('/api/passkey/register/verify', { method: 'POST', body: credential })
      if (result.status !== 200) return fail(result.payload.error)
      go('#/account', 'Passkey saved on this phone.')
    } catch (error) {
      fail(error.message || 'The passkey was not saved.')
    }
  },
  async 'enable-push'() {
    await refreshPushState()
    if (state.pushOn) {
      try {
        await disablePush()
        go(location.hash || '#/account', 'Notifications are off.')
      } catch {
        fail('Notifications stayed on.')
      }
      return
    }
    try {
      const choice = await askNotificationPermission()
      if (choice !== 'granted') return fail('Notifications are off. Nothing will be delivered to this phone.')
      const saved = await subscribePush()
      if (!saved) return fail('This phone did not subscribe. Nothing will be delivered here.')
      go(location.hash || '#/account', 'Notifications are on for this phone.')
    } catch {
      fail('This phone did not subscribe. Nothing will be delivered here.')
    }
  },
  async logout() {
    await api('/api/auth/logout', { method: 'POST', body: {} })
    state.me = null
    go('#/signin')
  },
  'act-as'(button) {
    state.actingAs = button.dataset.id
    state.dismissedNotices = []
    state.overdue = null
    state.watchedBoundary = null
    state.boundaryKey = ''
    draw()
  },
  'clear-acting'() {
    state.actingAs = ''
    state.dismissedNotices = []
    state.overdue = null
    state.watchedBoundary = null
    state.boundaryKey = ''
    draw()
  },
  async weather(data) {
    const result = await api('/api/weather', { method: 'POST', body: {
      date: state.date,
      shift: state.shift,
      note: data.conditions || data.note,
      temperature: numberOrNull(data.temperature),
    } })
    if (result.status !== 200) return fail(result.payload.error)
    go('#/operator', 'Weather saved for the day.')
  },
  async clock(button) {
    const result = await api('/api/clock', { method: 'POST', body: { stopId: button.dataset.id, operatorId: currentOperatorId(), edge: button.dataset.edge } })
    if (result.status !== 200) return fail(result.payload.error)
    go(location.hash, 'Time recorded.')
  },
  'choose-meter-machine'(button) {
    state.meterMachine = button.dataset.id
    draw()
  },
  async 'meter-start'(data) {
    const result = await api('/api/meters/start', { method: 'POST', body: { stopId: data.stopId, machineId: data.machineId, operatorId: currentOperatorId(), readings: { hours: numberOrNull(data.hours), km: numberOrNull(data.km) } } })
    if (result.status !== 200) return fail(result.payload.error)
    clearOperatorDraft()
    go(`#/operator/stop/${data.stopId}`, 'Starting reading saved.')
  },
  async 'meter-end'(data) {
    const result = await api('/api/meters/end', { method: 'POST', body: { stopId: data.stopId, machineId: data.machineId, operatorId: currentOperatorId(), readings: { hours: numberOrNull(data.hours), km: numberOrNull(data.km) } } })
    if (result.status !== 200) return fail(result.payload.error)
    clearOperatorDraft()
    go(`#/operator/stop/${data.stopId}`, 'Ending reading saved.')
  },
  async 'set-sand'(button) {
    const result = await api('/api/sand', { method: 'POST', body: { stopId: button.dataset.id, operatorId: currentOperatorId(), yards: Number(button.dataset.yards) } })
    if (result.status !== 200) return fail(result.payload.error)
    go(location.hash, 'Sand volume saved.')
  },
  async 'add-load'(button) {
    const result = await api('/api/loads', { method: 'POST', body: { stopId: button.dataset.id, operatorId: currentOperatorId() } })
    if (result.status !== 200) return fail(result.payload.error)
    go(location.hash, 'Load counted.')
  },
  async swap(data) {
    const result = await api('/api/breakdown', { method: 'POST', body: {
      stopId: data.stopId,
      operatorId: currentOperatorId(),
      toMachineId: state.form.toMachineId,
      ending: { hours: numberOrNull(data.endHours), km: numberOrNull(data.endKm) },
      starting: { hours: numberOrNull(data.startHours), km: numberOrNull(data.startKm) },
      note: data.note,
      siteComment: state.siteComment || '',
    } })
    if (result.status !== 200) return fail(result.payload.error)
    clearOperatorDraft()
    go(`#/operator/stop/${data.stopId}`, 'Swap recorded. Nothing was sent.')
  },
}

document.addEventListener('click', (event) => {
  const nav = document.querySelector('#nav')
  if (event.target.closest('[data-act="toggle-menu"]')) {
    event.preventDefault()
    nav?.classList.toggle('is-open')
    return
  }
  nav?.classList.remove('is-open')
  const link = event.target.closest('[data-go]')
  if (link) {
    event.preventDefault()
    go(link.dataset.go)
    return
  }
  const button = event.target.closest('[data-act]')
  if (!button || button.matches('input, select, textarea')) return
  actions[button.dataset.act]?.(button)
})

document.addEventListener('input', (event) => {
  const input = event.target
  if (!(input instanceof HTMLElement)) return
  if (input.closest('#screen') && operatorEntryOpen()) rememberOperatorFields()
  if (input.dataset.siteComment != null) {
    state.siteComment = input.value
    state.commentFor = input.dataset.stop || state.commentFor
    return
  }
  if (input.dataset.plan) syncPlanWindow(input)
  if (input.dataset.siteBase) syncSiteBaseToPlan(input)
  if (!input.dataset.window) return
  syncWindow(input)
})

document.addEventListener('change', (event) => {
  const input = event.target
  if (!(input instanceof HTMLElement)) return
  if (input.dataset.haul) {
    state.draft[input.name] = input.value
    const site = siteById(state.draft?.siteId)
    const duration = planDuration('hauling', site, state.draft)
    const placed = previewPlacement('hauling', duration, site)
    const start = document.querySelector('[data-step-start]')
    const end = document.querySelector('[data-step-end]')
    if (start) start.textContent = placed?.start || ''
    if (end) end.textContent = placed?.end || ''
    return
  }
  if (input.dataset.plan) syncPlanWindow(input)
  if (input.dataset.siteBase) syncSiteBaseToPlan(input)
  if (input.dataset.window) syncWindow(input)
  if (input.dataset.act === 'plan-start') {
    actions['plan-start'](input)
    return
  }
  if (input.dataset.act === 'pick-date') {
    state.date = input.value
    state.plan = null
    draw()
    return
  }
  if (!input.dataset.key) return
  captureForm()
  state.form[input.dataset.key] = input.value
  draw()
})

function renderMenu() {
  const nav = document.querySelector('#nav')
  if (!nav) return
  if (!state.me) {
    nav.classList.remove('is-open')
    nav.innerHTML = ''
    return
  }
  const items = state.me.role === 'dispatcher'
    ? [['#/setup/sites', 'Sites'], ['#/setup/operators', 'Operators'], ['#/setup/machines', 'Machines'], ['#/setup/units', 'Settings'], ['#/outbox', 'Messages'], ['#/tickets', 'Tickets'], ['#/export', 'Export'], ['#/operator', 'Operator Mode'], ['#/account', 'Account']]
    : [['#/outbox', 'Messages'], ['#/account', 'Account']]
  const open = nav.classList.contains('is-open')
  nav.innerHTML = items.map(([href, label]) => `<a href="${href}">${esc(label)}</a>`).join('')
  nav.classList.toggle('is-open', open)
}

document.addEventListener('submit', (event) => {
  const form = event.target
  if (!(form instanceof HTMLFormElement) || !form.dataset.form) return
  event.preventDefault()
  const data = Object.fromEntries(new FormData(form))
  Object.assign(state.form, data)
  actions[form.dataset.form](data)
})

window.addEventListener('hashchange', () => {
  if (!state.holdNotice) state.notice = ''
  state.holdNotice = false
  state.error = ''
  draw()
})

let swWatching = false

function watchServiceWorker() {
  if (!('serviceWorker' in navigator) || swWatching) return
  swWatching = true
  let reloaded = false
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded) return
    reloaded = true
    location.reload()
  })
  navigator.serviceWorker.register('./sw.js').catch(() => {})
}

async function restoreSession() {
  try {
    const me = await api('/api/me')
    if (me.status === 200 && me.payload?.user) {
      state.me = me.payload.user
      if (/^\d{4}-\d{2}-\d{2}$/.test(me.payload.today || '')) {
        state.today = me.payload.today
        state.date = me.payload.today
      }
    }
  } catch {
    state.error = 'The phone could not reach dispatch. Pull to refresh.'
  }
  if (state.me?.role === 'operator' && typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    subscribePush().catch(() => {})
  }
  refreshPushState().catch(() => {})
  if (!location.hash) location.hash = state.me ? (state.me.role === 'dispatcher' ? '#/home' : '#/operator') : '#/signin'
  try {
    await draw()
  } catch {
    screenEl().innerHTML = '<p class="banner">The plan did not load. Pull to refresh.</p>'
  }
  watchServiceWorker()
}

restoreSession()
