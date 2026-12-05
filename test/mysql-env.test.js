import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { mysqlConfig } from '../server/mysql.js'

const complete = {
  MYSQL_HOST: 'env-host',
  MYSQL_USER: 'env_user',
  MYSQL_PASSWORD: 'env-secret',
  MYSQL_DATABASE: 'env_database',
  MYSQL_PORT: '3307',
}

test('a set environment variable overrides mysql.env', () => {
  const root = writeEnv(`
MYSQL_HOST=file-host
MYSQL_USER=file_user
MYSQL_PASSWORD=file-secret
MYSQL_DATABASE=file_database
MYSQL_PORT=3308
`)
  try {
    assert.deepEqual(mysqlConfig(complete, root), {
      host: 'env-host',
      port: 3307,
      user: 'env_user',
      password: 'env-secret',
      database: 'env_database',
    })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('missing MySQL settings come from mysql.env, including underscores', () => {
  const root = writeEnv(`
MYSQL_HOST=localhost
MYSQL_USER=ignitemp_dispatchuser
MYSQL_PASSWORD=secret=with=equals
MYSQL_DATABASE=ignitemp_dispatch
MYSQL_PORT=3306
`)
  try {
    assert.deepEqual(mysqlConfig({ MYSQL_HOST: 'localhost', MYSQL_PASSWORD: 'from-env' }, root), {
      host: 'localhost',
      port: 3306,
      user: 'ignitemp_dispatchuser',
      password: 'from-env',
      database: 'ignitemp_dispatch',
    })
    assert.equal(mysqlConfig({}, root).password, 'secret=with=equals')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('tests do not need mysql.env when the environment is complete', () => {
  assert.deepEqual(mysqlConfig(complete, join(tmpdir(), 'missing-mysql-env')), {
    host: 'env-host',
    port: 3307,
    user: 'env_user',
    password: 'env-secret',
    database: 'env_database',
  })
})

test('an empty string is missing and the file can fill it', () => {
  const root = writeEnv('MYSQL_DATABASE=ignitemp_dispatch')
  try {
    assert.equal(mysqlConfig({ ...complete, MYSQL_DATABASE: '' }, root).database, 'ignitemp_dispatch')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

function writeEnv(text) {
  const root = mkdtempSync(join(tmpdir(), 'kakwa-mysql-env-'))
  writeFileSync(join(root, 'mysql.env'), text)
  return root
}
