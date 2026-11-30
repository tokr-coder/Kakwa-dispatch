import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { MessageChannel, Worker, receiveMessageOnPort } from 'node:worker_threads'

const FILE_NAME = 'mysql.env'
const NAMES = ['MYSQL_HOST', 'MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_DATABASE', 'MYSQL_PORT']

export function mysqlConfig(env = process.env, root = process.cwd()) {
  const file = NAMES.some((name) => !isSet(env[name])) ? readMysqlEnv(root) : {}
  const values = Object.fromEntries(NAMES.map((name) => [name, isSet(env[name]) ? env[name] : file[name]]))
  const missing = NAMES.filter((name) => name !== 'MYSQL_PORT' && !isSet(values[name]))
  if (missing.length) {
    throw new Error(`Set ${missing.join(', ')} in the environment or in ${FILE_NAME}. MYSQL_PORT defaults to 3306.`)
  }
  const port = !isSet(values.MYSQL_PORT) ? 3306 : Number(values.MYSQL_PORT)
  if (!Number.isInteger(port) || port <= 0) throw new Error('MYSQL_PORT must be a port number.')
  return {
    host: values.MYSQL_HOST,
    port,
    user: values.MYSQL_USER,
    password: values.MYSQL_PASSWORD,
    database: values.MYSQL_DATABASE,
  }
}

function isSet(value) {
  return value != null && value !== ''
}

function readMysqlEnv(root) {
  let text
  try {
    text = readFileSync(join(root, FILE_NAME), 'utf8')
  } catch (error) {
    if (error.code === 'ENOENT') return {}
    throw error
  }
  const values = {}
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const split = trimmed.indexOf('=')
    if (split === -1) continue
    const key = trimmed.slice(0, split).trim()
    if (!NAMES.includes(key)) continue
    values[key] = trimmed.slice(split + 1).trim()
  }
  return values
}

export function openMysql(env = process.env) {
  const config = mysqlConfig(env)
  const worker = new Worker(new URL('./mysql-worker.js', import.meta.url), { workerData: config })
  let failed = null
  worker.on('error', (error) => {
    failed = error
  })
  worker.on('exit', (code) => {
    if (code !== 0) failed = new Error(`MySQL connection closed (${code}).`)
  })

  function call(type, fields) {
    if (failed) throw failed
    const { port1, port2 } = new MessageChannel()
    const sab = new SharedArrayBuffer(4)
    const flag = new Int32Array(sab)
    worker.postMessage({ type, ...fields, port: port2, sab }, [port2])
    const status = Atomics.wait(flag, 0, 0, 60000)
    if (status === 'timed-out') throw new Error('MySQL did not answer.')
    const received = receiveMessageOnPort(port1)
    if (!received) throw new Error(failed?.message || 'MySQL returned no result.')
    if (!received.message.ok) {
      const error = new Error(received.message.message)
      error.code = received.message.code
      throw error
    }
    return received.message.result
  }

  return {
    prepare(sql) {
      return {
        get: (...params) => call('query', { sql, params, mode: 'get' }),
        all: (...params) => call('query', { sql, params, mode: 'all' }),
        run: (...params) => call('query', { sql, params, mode: 'run' }),
      }
    },
    exec(sql) {
      call('exec', { sql })
    },
    close() {
      try {
        call('close', {})
      } catch {
        // The process is shutting down. The connection can close on its own.
      }
      worker.terminate()
    },
  }
}
