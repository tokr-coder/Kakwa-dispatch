import { openDatabase } from './db.js'
import { startServer } from './app.js'
import { sweepMoveNotices } from './plan.js'

const port = Number(process.env.PORT || 8787)
const db = openDatabase()
const server = startServer(db, port)

let previousSweep = Date.now()
const sweepTimer = setInterval(() => {
  const now = Date.now()
  const previous = previousSweep
  previousSweep = now
  sweepMoveNotices(db, now, previous).catch((error) => {
    console.error(error)
  })
}, 15000)
sweepTimer.unref?.()

server.on('listening', () => {
  const address = server.address()
  const shown = address && typeof address === 'object' ? address.port : port
  console.log(`Kakwa Dispatch API listening on port ${shown}`)
})

server.on('error', (error) => {
  console.error(error)
  process.exitCode = 1
})
