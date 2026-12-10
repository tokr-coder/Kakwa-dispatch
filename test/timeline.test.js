import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  assignOverlapColumns,
  destinationOrder,
  endAfterCrewChange,
  hourSpine,
  scaledWallMinutes,
  wallEndFromEvents,
} from '../shared/timeline.js'

test('scaled wall minutes divide by operator count', () => {
  assert.equal(scaledWallMinutes(120, 1), 120)
  assert.equal(scaledWallMinutes(120, 2), 60)
  assert.equal(scaledWallMinutes(120, 3), 40)
  assert.equal(scaledWallMinutes(100, 3), 34)
  assert.equal(scaledWallMinutes(0, 2), 0)
})

test('mid-site crew change only recalculates the remaining stretch', () => {
  // 120 operator-minutes, two operators for 30 wall minutes → 60 done, 60 left for one → +60
  assert.equal(endAfterCrewChange(120, 300, 330, 2, 1), 390)
  // one operator for 60 minutes → 60 done, 60 left for two → +30
  assert.equal(endAfterCrewChange(120, 300, 360, 1, 2), 390)
})

test('wall end walks join and leave events', () => {
  assert.equal(wallEndFromEvents(120, 300, 1, []), 420)
  assert.equal(wallEndFromEvents(120, 300, 2, []), 360)
  assert.equal(wallEndFromEvents(120, 300, 2, [{ at: 330, delta: -1 }]), 390)
  assert.equal(wallEndFromEvents(120, 300, 1, [{ at: 360, delta: 1 }]), 390)
  // Leave after work is done must not pin the wall open (2 ops finish at 360; leave at 390 ignored).
  assert.equal(wallEndFromEvents(120, 300, 2, [{ at: 390, delta: -1 }]), 360)
})

test('overlap columns pack concurrent stops', () => {
  const packed = assignOverlapColumns([
    { id: 'a', start: 300, end: 420 },
    { id: 'b', start: 300, end: 360 },
    { id: 'c', start: 360, end: 480 },
  ], 5)
  assert.equal(packed.columnCount, 2)
  assert.equal(packed.byId.b, 0)
  assert.equal(packed.byId.a, 1)
  assert.equal(packed.byId.c, 0)
})

test('hour spine marks whole hours on the range', () => {
  const spine = hourSpine(310, 500)
  assert.equal(spine.rangeStart, 300)
  assert.deepEqual(spine.marks.slice(0, 3), [300, 360, 420])
})

test('destination order prefers concurrent then next sites', () => {
  const from = { id: 'from', window_start: 300, window_end: 420 }
  const ordered = destinationOrder(from, [
    { id: 'early', window_start: 180, window_end: 240 },
    { id: 'next', window_start: 420, window_end: 500 },
    { id: 'overlap', window_start: 360, window_end: 480 },
    from,
  ])
  assert.deepEqual(ordered.map((stop) => stop.id), ['overlap', 'next', 'early'])
})
