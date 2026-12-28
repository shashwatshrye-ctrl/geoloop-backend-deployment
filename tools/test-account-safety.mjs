// Tests for password reset, saving runs exactly once, and keeping users' data
// and sessions apart, through the real Express app over HTTP.
//
//   npm run test:account-safety
//
// Needs no network, .env or database. Supabase is a small in-memory fake that
// applies the filters the backend sends and records who each request ran as.
import test, { before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'

const USER = '11111111-1111-4111-8111-111111111111'
const FRIEND = '22222222-2222-4222-8222-222222222222'
const MY_ROOM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const OTHER_ROOM = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const EMAIL = 'riya@example.com'

// ── Fake Supabase ────────────────────────────────────────────────────────────
let db, requests, passwords, credits, scored, fail
const UNIQUE = { route_sessions: 'local_session_id', route_points: 'id' }

function matches(row, params) {
  for (const [column, filter] of params) {
    if (['select', 'order', 'limit', 'columns', 'or', 'on_conflict'].includes(column)) continue
    const [, op, value] = filter.match(/^(\w+)\.(.*)$/s)
    const cell = row[column]
    if (op === 'eq' && String(cell) !== value) return false
    if (op === 'gt' && !(new Date(cell) > new Date(value))) return false
    if (op === 'gte' && !(new Date(cell) >= new Date(value))) return false
    if (op === 'lt' && !(new Date(cell) < new Date(value))) return false
    if (op === 'in' && !value.slice(1, -1).split(',').includes(String(cell))) return false
  }
  return true
}

function rest(method, url, body) {
  const table = url.pathname.replace('/rest/v1/', '')
  if (fail[table] > 0 && method === 'POST') {
    fail[table]--
    return [500, { code: 'XX000', message: 'database unavailable' }]
  }
  if (table === 'rpc/add_tracking_stats') { credits.push(body); return [200, null] }
  if (table === 'rpc/record_room_loop') {
    scored.push(body)
    return [200, { alreadySaved: false, outcome: 'first', isLoop: true, pointsEarned: 10 }]
  }
  const rows = (db[table] ||= [])
  if (method === 'POST') {
    const added = [].concat(body).map((row) => ({ id: crypto.randomUUID(), created_at: new Date().toISOString(), ...row }))
    const key = UNIQUE[table]
    if (key && added.some((row) => rows.some((other) => other[key] === row[key]))) {
      return [409, { code: '23505', message: `duplicate key value violates unique constraint on ${table}` }]
    }
    rows.push(...added)
    return [201, added]
  }
  const found = rows.filter((row) => matches(row, url.searchParams))
  if (method === 'PATCH') found.forEach((row) => Object.assign(row, body))
  if (method === 'DELETE') db[table] = rows.filter((row) => !found.includes(row))
  if (url.searchParams.get('order')?.startsWith('created_at.desc')) {
    found.sort((a, b) => new Date(b.created_at) - new Date(a.created_at))
  }
  const limit = url.searchParams.get('limit')
  return [200, limit ? found.slice(0, Number(limit)) : found]
}

function fakeSupabase(req, url, body) {
  requests.push({ method: req.method, target: url.pathname, as: req.headers.authorization?.replace('Bearer ', '') })
  if (url.pathname.startsWith('/rest/v1/')) return rest(req.method, url, body)
  if (url.pathname === '/auth/v1/user') return [200, { id: USER, email: EMAIL, aud: 'authenticated' }]
  if (url.pathname.startsWith('/auth/v1/admin/users/')) { passwords.push(body.password); return [200, { id: USER, email: EMAIL }] }
  if (url.pathname === '/auth/v1/token') {
    return [200, {
      access_token: `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ sub: FRIEND, exp: 4102444800 })).toString('base64url')}.x`,
      refresh_token: 'r', token_type: 'bearer', expires_in: 3600, user: { id: FRIEND, email: 'friend@example.com' },
    }]
  }
  return [404, {}]
}

let base, bcrypt
before(async () => {
  const supabase = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk }).on('end', () => setTimeout(() => {
      let [status, reply] = fakeSupabase(req, new URL(req.url, 'http://fake'), raw ? JSON.parse(raw) : undefined)
      if (status < 300 && (req.headers.accept || '').includes('pgrst.object') && Array.isArray(reply)) {
        if (reply.length === 1) reply = reply[0]
        else [status, reply] = [406, { code: 'PGRST116', message: 'not one row', details: `The result contains ${reply.length} rows` }]
      }
      if (req.headers.prefer?.includes('count=exact')) res.setHeader('content-range', `*/${[].concat(reply ?? []).length}`)
      res.statusCode = status
      res.setHeader('content-type', 'application/json')
      res.end(req.method === 'HEAD' ? undefined : JSON.stringify(reply))
    }, 2)) // a little latency, so parallel requests really overlap
  })
  await new Promise((resolve) => supabase.listen(0, '127.0.0.1', resolve))
  const free = http.createServer()
  await new Promise((resolve) => free.listen(0, '127.0.0.1', resolve))
  const { port } = free.address()
  await new Promise((resolve) => free.close(resolve))

  Object.assign(process.env, {
    PORT: String(port),
    SUPABASE_URL: `http://127.0.0.1:${supabase.address().port}`,
    SUPABASE_ANON_KEY: 'anon',
    SUPABASE_SERVICE_ROLE_KEY: 'service',
    FIREBASE_PROJECT_ID: 'test',
    FIREBASE_CLIENT_EMAIL: 'test@example.com',
    FIREBASE_PRIVATE_KEY: crypto.generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey,
    BCRYPT_ROUNDS: '8',
    TRACKING_ROOMLESS_MODE: 'all_rooms',
    PASSWORD_RESET_MAX_ATTEMPTS: '',
    PASSWORD_RESET_MAX_DAILY_ATTEMPTS: '',
  })
  base = `http://127.0.0.1:${port}`
  bcrypt = (await import('bcrypt')).default
  await import('../src/server.js')
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('server did not start')
})
beforeEach(() => {
  db = {
    profiles: [{ id: USER, email: EMAIL, username: 'riya' }],
    room_members: [{ id: 'm1', room_id: MY_ROOM, user_id: USER }],
  }
  requests = []; passwords = []; credits = []; scored = []; fail = {}
})

async function call(method, path, body) {
  const payload = body && JSON.stringify(body)
  // http.request, because fetch refuses a GET with a body
  return new Promise((resolve, reject) => {
    const req = http.request(base + path, {
      method,
      headers: {
        'content-type': 'application/json', authorization: 'Bearer token',
        ...(payload && { 'content-length': Buffer.byteLength(payload) }),
      },
    }, (res) => {
      let raw = ''
      res.on('data', (chunk) => { raw += chunk }).on('end', () => resolve({ status: res.statusCode, body: JSON.parse(raw) }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

// ── Password reset ───────────────────────────────────────────────────────────
const HOUR = 3600 * 1000
async function addCode(code, { attempts = 0, age = 0, expired = false } = {}) {
  (db.otp_codes ||= []).push({
    id: crypto.randomUUID(), email: EMAIL, otp_type: 'password_reset', verified: false, attempts,
    otp_code: await bcrypt.hash(code, 8),
    created_at: new Date(Date.now() - age).toISOString(),
    expires_at: new Date(Date.now() + (expired ? -HOUR : HOUR)).toISOString(),
  })
}
const reset = (code) => call('POST', '/auth/password-reset/complete', { email: EMAIL, otp: code, new_password: 'new-password' })

test('password reset works with the field names the app sends', async () => {
  await addCode('0042')
  assert.equal((await reset('0042')).status, 200)
  assert.deepEqual(passwords, ['new-password'])
})

test('password reset still works with otpCode and newPassword', async () => {
  await addCode('0042')
  const res = await call('POST', '/auth/password-reset/complete', { email: EMAIL, otpCode: '0042', newPassword: 'new-password' })
  assert.equal(res.status, 200)
})

test('a reset code works once', async () => {
  await addCode('0042')
  await reset('0042')
  assert.equal((await reset('0042')).status, 400)
  assert.equal(passwords.length, 1)
})

test('guesses sent at the same time cannot pass the attempt limit', async () => {
  await addCode('0042')
  const guesses = Array.from({ length: 60 }, (_, i) => String(i + 100).padStart(4, '0'))
  const results = await Promise.all(guesses.map(reset))
  assert.equal(results.filter((r) => r.body.code === 'INVALID_OTP').length, 5)
  assert.equal(results.filter((r) => r.body.code === 'OTP_ATTEMPTS_EXCEEDED').length, 55)
  assert.equal((await reset('0042')).status, 429)
  assert.deepEqual(passwords, [])
})

test('wrong guesses add up over a day, across codes', async () => {
  await addCode('1111', { attempts: 5, age: 3 * HOUR, expired: true })
  await addCode('2222', { attempts: 4, age: 2 * HOUR, expired: true })
  await addCode('0042')
  assert.equal((await reset('9999')).body.code, 'INVALID_OTP')
  const res = await reset('0042')
  assert.equal(res.status, 429)
  assert.equal(res.body.code, 'RESET_LOCKED')
  assert.deepEqual(passwords, [])
})

test('guesses older than a day no longer count', async () => {
  await addCode('1111', { attempts: 10, age: 25 * HOUR, expired: true })
  await addCode('0042')
  assert.equal((await reset('0042')).status, 200)
})

test('no new code is sent while the account is locked', async () => {
  await addCode('1111', { attempts: 10, age: HOUR, expired: true })
  const res = await call('POST', '/auth/password-reset/request', { email: EMAIL })
  assert.equal(res.status, 429)
  assert.equal(res.body.code, 'RESET_LOCKED')
  assert.equal(db.otp_codes.length, 1)
})

test('the open OTP endpoints cannot touch password reset codes', async () => {
  await addCode('0042', { attempts: 5 })
  for (const [path, body] of [['/otp/verify-otp', { otp: '0042' }], ['/otp/request-otp', {}]]) {
    const res = await call('POST', path, { email: EMAIL, otp_type: 'password_reset', ...body })
    assert.equal(res.body.code, 'INVALID_OTP_TYPE')
  }
  assert.equal(db.otp_codes.length, 1)
})

test('signup codes have the same protection against simultaneous guesses', async () => {
  await addCode('0042')
  db.otp_codes[0].otp_type = 'signup'
  const results = await Promise.all(Array.from({ length: 30 }, (_, i) =>
    call('POST', '/otp/verify-otp', { email: EMAIL, otp_type: 'signup', otp: String(i + 100).padStart(4, '0') })))
  assert.equal(results.filter((r) => r.body.code === 'OTP_INVALID').length, 5)
})

// ── Saving runs ──────────────────────────────────────────────────────────────
const run = (id = 'run-1') => ({
  localSessionId: id,
  startedAt: '2026-12-01T06:00:00.000Z',
  endedAt: '2026-12-01T06:10:00.000Z',
  durationSeconds: 600,
  distanceMetres: 220,
  points: [{ lat: 12.97, lng: 79.15 }, { lat: 12.971, lng: 79.15 }, { lat: 12.97, lng: 79.15 }],
})
const complete = (body) => call('POST', '/tracking/complete', body)

test('retrying a run whose route failed to save saves and credits it', async () => {
  fail.route_points = 1
  assert.equal((await complete(run())).status, 500)
  const retry = await complete(run())
  assert.equal(retry.status, 201)
  assert.equal(retry.body.alreadySaved, false)
  assert.equal(db.route_points.length, 3)
  assert.equal(db.route_sessions.length, 1)
  assert.equal(credits.length, 1)
  assert.equal(retry.body.loopPointsAwarded, 72)
})

test('retrying a saved run changes nothing', async () => {
  await complete(run())
  const retry = await complete(run())
  assert.equal(retry.body.alreadySaved, true)
  assert.equal(db.route_points.length, 3)
  assert.equal(credits.length, 1)
})

test('a run sent several times at once is saved and credited once', async () => {
  const results = await Promise.all(Array.from({ length: 8 }, () => complete(run())))
  assert.ok(results.every((r) => r.status === 201))
  assert.equal(db.route_points.length, 3)
  assert.equal(credits.length, 1)
})

test('a run saved before this fix is not saved or credited again', async () => {
  db.route_sessions = [{ id: 'old', user_id: USER, local_session_id: 'run-1' }]
  db.route_points = [{ id: crypto.randomUUID(), session_id: 'old', sequence_index: 0 }]
  assert.equal((await complete(run())).body.alreadySaved, true)
  assert.equal(db.route_points.length, 1)
  assert.equal(credits.length, 0)
})

test('a brief database error does not lose territory or profile points', async () => {
  fail['rpc/record_room_loop'] = 1
  fail['rpc/add_tracking_stats'] = 1
  const res = await complete(run())
  assert.equal(res.status, 201)
  assert.equal(res.body.territory.outcome, 'first')
  assert.equal(scored.length, 1)
  assert.equal(credits.length, 1)
})

// ── Keeping users apart ──────────────────────────────────────────────────────
test("one user logging in does not change who other users' requests run as", async () => {
  const login = await call('POST', '/auth/login', { email: 'friend@example.com', password: 'password1' })
  assert.equal(login.status, 200)
  assert.ok(login.body.session.access_token)
  requests = []
  for (const path of ['/friends', `/profile/${USER}`, '/rooms/my-rooms', `/passport/${USER}`]) await call('GET', path)
  const used = requests.filter((r) => r.target.startsWith('/rest/'))
  assert.ok(used.length >= 4)
  assert.deepEqual([...new Set(used.map((r) => r.as))], ['service'])
})

test('unfriending removes only that friendship', async () => {
  const pair = (user_id, friend_id) => ({ id: crypto.randomUUID(), user_id, friend_id })
  db.friends = [pair(USER, FRIEND), pair(FRIEND, USER), pair(USER, 'x'), pair('x', FRIEND)]
  db.friend_requests = [
    { id: 'r1', sender_id: FRIEND, receiver_id: USER }, { id: 'r2', sender_id: 'x', receiver_id: USER },
  ]
  assert.equal((await call('DELETE', `/friends/${FRIEND}`)).status, 200)
  assert.deepEqual(db.friends.map((f) => [f.user_id, f.friend_id]), [[USER, 'x'], ['x', FRIEND]])
  assert.deepEqual(db.friend_requests.map((r) => r.id), ['r2'])
})

test('a crafted friend id is refused and nothing is deleted', async () => {
  const res = await call('DELETE', `/friends/${encodeURIComponent(`${FRIEND}),and(id.not.is.null`)}`)
  assert.equal(res.status, 400)
  assert.deepEqual(requests.filter((r) => r.method === 'DELETE'), [])
})

for (const path of ['', '/members', '/leaderboard', '/territories', '/territories/stats']) {
  test(`another room's data is refused even with your own room in the body: /rooms/:roomId${path}`, async () => {
    const res = await call('GET', `/rooms/${OTHER_ROOM}${path}`, { roomId: MY_ROOM })
    assert.equal(res.status, 403)
  })
}
