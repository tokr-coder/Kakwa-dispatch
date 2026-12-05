// Decide whether the open operator view should show one move notice.
// A boundary already past when this plan was armed is stale.
// Several boundaries that slipped by while the screen was asleep are a burst: show none.
// One boundary crossed while the screen was hidden is caught up on return.

export function chooseMoveNotice({ boundaries, now, armedAt, hiddenAt = 0, visible, dismissed }) {
  const list = [...(boundaries || [])]
    .filter((item) => item && Number.isFinite(Number(item.epoch)))
    .map((item) => ({ ...item, epoch: Number(item.epoch) }))
    .sort((a, b) => a.epoch - b.epoch || (a.kind === 'leave' ? 1 : 0) - (b.kind === 'leave' ? 1 : 0))
  const next = list.find((item) => item.epoch > now) || null
  if (!visible) return { fire: null, next, reason: 'hidden' }
  const skipped = new Set(dismissed || [])
  const passed = list.filter((item) => item.epoch <= now && item.epoch >= armedAt && !skipped.has(item.id))
  if (!passed.length) {
    const anyPast = list.some((item) => item.epoch <= now)
    return { fire: null, next, reason: anyPast ? 'stale' : 'waiting' }
  }
  const latest = passed[passed.length - 1]
  const same = passed.filter((item) => item.epoch === latest.epoch)
  const earlier = passed.filter((item) => item.epoch < latest.epoch)
  const chosen = same.find((item) => item.kind === 'leave') || same[0]
  const age = now - chosen.epoch
  const crossedWhileHidden = hiddenAt > 0 && hiddenAt <= chosen.epoch
  if (earlier.length && (crossedWhileHidden || age > 20000)) {
    return { fire: null, next, reason: 'expired batch' }
  }
  if (!crossedWhileHidden && age <= 60000) return { fire: chosen, next, reason: 'on time' }
  if (crossedWhileHidden && earlier.length === 0 && age <= 15 * 60 * 1000) {
    return { fire: chosen, next, reason: 'refocus' }
  }
  if (crossedWhileHidden) return { fire: null, next, reason: 'expired batch' }
  return { fire: null, next, reason: 'stale' }
}
