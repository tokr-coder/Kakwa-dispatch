// Decide whether the open operator view should show one move notice.
// A boundary fires only if this view was already waiting for it.
// A boundary that was already past when the view looked is left alone.
// Several boundaries that slip by while the screen is asleep are a burst: show none.
// Notification settings are not an input. The in-app notice is always allowed.

export function chooseMoveNotice({ boundaries, now, watchedId = null, hiddenAt = 0, visible, dismissed }) {
  const list = [...(boundaries || [])]
    .filter((item) => item && Number.isFinite(Number(item.epoch)))
    .map((item) => ({ ...item, epoch: Number(item.epoch) }))
    .sort((a, b) => a.epoch - b.epoch || (a.kind === 'leave' ? 1 : 0) - (b.kind === 'leave' ? 1 : 0))
  const skipped = new Set(dismissed || [])
  const upcoming = list.find((item) => item.epoch > now && !skipped.has(item.id)) || null
  const watched = list.find((item) => item.id === watchedId && !skipped.has(item.id)) || null
  if (!visible) return { fire: null, next: upcoming, reason: 'hidden', watch: watchedId || null }
  if (watched && watched.epoch <= now) {
    const crossedWhileHidden = hiddenAt > 0 && hiddenAt < watched.epoch
    const sameTime = list.filter((item) => item.epoch === watched.epoch && !skipped.has(item.id))
    const chosen = sameTime.find((item) => item.kind === 'leave') || watched
    if (crossedWhileHidden) {
      const crossed = list.filter((item) => !skipped.has(item.id) && item.epoch > hiddenAt && item.epoch <= now)
      const moments = new Set(crossed.map((item) => item.epoch))
      if (moments.size > 1) return { fire: null, next: upcoming, reason: 'expired batch', watch: upcoming?.id || null }
    }
    return {
      fire: chosen,
      next: upcoming,
      reason: crossedWhileHidden ? 'refocus' : 'on time',
      watch: upcoming?.id || null,
    }
  }
  if (watched && watched.epoch > now) {
    return { fire: null, next: upcoming, reason: 'waiting', watch: upcoming?.id || watched.id }
  }
  const anyPast = list.some((item) => item.epoch <= now)
  return {
    fire: null,
    next: upcoming,
    reason: upcoming ? 'waiting' : (anyPast ? 'stale' : 'waiting'),
    watch: upcoming?.id || null,
  }
}
