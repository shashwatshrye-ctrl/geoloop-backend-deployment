// Tests that players can't award themselves points, through the real Express
// app over HTTP: no endpoint sets stats or scores, and runs are checked for
// plausible speed and distance before they earn anything.
//
//   npm run test:fair-play
//
// Needs no network, .env or database. Supabase is a small in-memory fake that
// records what the backend tries to write.
import test, { before, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import http from 'node:http'

const USER = '11111111-1111-4111-8111-111111111111'
const ROOM = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

let writes
function fakeSupabase(method, url, body, wantsObject) {
  if (url.pathname === '/auth/v1/user') return { id: USER, email: 'riya@example.com', aud: 'authenticated' }
  const target = url.pathname.replace('/rest/v1/', '')
  if (method !== 'GET') writes.push({ method, target, body })
  if (target === 'rpc/record_room_loop') return { alreadySaved: false, outcome: 'first', isLoop: true, pointsEarned: 10 }
  if (target === 'route_sessions') return { id: 'route-1' }
  const row = target === 'room_members'
    ? { id: 'm1', room_id: ROOM, score: 5 }
    : { id: USER, user_id: USER, xp: 0, level: 1, energy: 0, loop_points: 0 }
  return wantsObject ? row : [row]
}

let base
before(async () => {
  const supabase = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk }).on('end', () => {
      const wantsObject = (req.headers.accept || '').includes('pgrst.object')
      const reply = fakeSupabase(req.method, new URL(req.url, 'http://fake'), raw ? JSON.parse(raw) : undefined, wantsObject)
      res.setHeader('content-type', 'application/json')
      res.end(JSON.stringify(reply))
    })
  })
  await new Promise((resolve) => supabase.listen(0, '127.0.0.1', resolve))

  const free = http.createServer()
  await new Promise((resolve) => free.listen(0, '127.0.0.1', resolve))
  const { port } = free.address()
  await new Promise((resolve) => free.close(resolve))

  const { privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  })
  Object.assign(process.env, {
    PORT: String(port),
    SUPABASE_URL: `http://127.0.0.1:${supabase.address().port}`,
    SUPABASE_ANON_KEY: 'anon',
    SUPABASE_SERVICE_ROLE_KEY: 'service',
    FIREBASE_PROJECT_ID: 'test',
    FIREBASE_CLIENT_EMAIL: 'test@example.com',
    FIREBASE_PRIVATE_KEY: privateKey,
    TRACKING_ROOMLESS_MODE: 'all_rooms',
    TRACKING_MAX_SPEED_KMH: '',
    TRACKING_MAX_RUN_HOURS: '',
    TRACKING_DISTANCE_TOLERANCE: '',
    LOOP_POINTS_PER_METRE: '',
    LOOP_BONUS_POINTS: '',
  })
  base = `http://127.0.0.1:${port}`
  await import('../src/server.js')
  for (let i = 0; i < 50; i++) {
    if (await fetch(`${base}/health`).then((r) => r.ok, () => false)) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error('server did not start')
})
beforeEach(() => { writes = [] })

async function call(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', authorization: 'Bearer token' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json() }
}

// A closed square loop, `side` metres a side, walked in `seconds`
function run({ side = 100, seconds = 300, ...overrides } = {}) {
  const lat = 12.97
  const lng = 79.15
  const dLat = side / 111195
  const dLng = dLat / Math.cos(lat * Math.PI / 180)
  const startedAt = '2026-12-01T06:00:00.000Z'
  return {
    localSessionId: crypto.randomUUID(),
    startedAt,
    endedAt: new Date(Date.parse(startedAt) + seconds * 1000).toISOString(),
    durationSeconds: seconds,
    distanceMetres: side * 4,
    points: [
      { lat, lng }, { lat, lng: lng + dLng }, { lat: lat + dLat, lng: lng + dLng },
      { lat: lat + dLat, lng }, { lat, lng },
    ],
    ...overrides,
  }
}
const write = (target) => writes.find((w) => w.target === target)?.body

// ── No endpoint sets points ──────────────────────────────────────────────────
for (const [method, path, body] of [
  ['PUT', `/stats/${USER}`, { loop_points: 999999 }],
  ['PATCH', `/stats/${USER}/increment`, { loop_points: 999999, xp: 999999 }],
  ['POST', `/rooms/${ROOM}/score`, { scoreIncrement: 999999 }],
]) {
  test(`${method} ${path.replace(USER, ':id').replace(ROOM, ':roomId')} no longer exists`, async () => {
    assert.equal((await call(method, path, body)).status, 404)
    assert.deepEqual(writes, [])
  })
}

test('players can still read their own stats', async () => {
  const res = await fetch(`${base}/stats/${USER}`, { headers: { authorization: 'Bearer token' } })
  assert.equal(res.status, 200)
})

// ── Run checks ───────────────────────────────────────────────────────────────
test('a normal walk is saved, scored and credited in full', async () => {
  const res = await call('POST', '/tracking/complete', run())
  assert.equal(res.status, 201)
  assert.equal(write('route_sessions')[0].distance_metres, 400)
  assert.equal(write('rpc/record_room_loop').p_distance_metres, 400)
  assert.equal(write('rpc/add_tracking_stats').p_distance, 400)
  assert.equal(res.body.loopPointsAwarded, 90)
})

test('a fast 20 km/h run is accepted', async () => {
  const res = await call('POST', '/tracking/complete', run({ side: 1000, seconds: 720 }))
  assert.equal(res.status, 201)
})

test('a run faster than the speed limit is refused and nothing is written', async () => {
  const res = await call('POST', '/tracking/complete', run({ side: 5000, seconds: 600 }))
  assert.equal(res.status, 422)
  assert.equal(res.body.code, 'RUN_TOO_FAST')
  assert.deepEqual(writes, [])
})

test('the speed check uses the timestamps, not the claimed duration', async () => {
  const res = await call('POST', '/tracking/complete', run({ side: 5000, seconds: 600, durationSeconds: 86400 }))
  assert.equal(res.body.code, 'RUN_TOO_FAST')
})

test('a run longer than the time limit is refused', async () => {
  const res = await call('POST', '/tracking/complete', run({ seconds: 25 * 3600 }))
  assert.equal(res.status, 422)
  assert.equal(res.body.code, 'RUN_TOO_LONG')
})

test('claimed distance is limited to what the route supports', async () => {
  const res = await call('POST', '/tracking/complete', run({ distanceMetres: 1_000_000 }))
  assert.equal(res.status, 201)
  for (const distance of [
    write('route_sessions')[0].distance_metres,
    write('rpc/record_room_loop').p_distance_metres,
    write('rpc/add_tracking_stats').p_distance,
  ]) assert.ok(Math.abs(distance - 550) < 2, `credited ${distance} m`) // 400 m x 1.25 + 50 m
})

test('claimed duration is limited to the time between start and end', async () => {
  await call('POST', '/tracking/complete', run({ durationSeconds: 86400 }))
  assert.equal(write('route_sessions')[0].duration_seconds, 300)
})

const good = run()
for (const [name, overrides] of [
  ['end before start', { endedAt: '2026-12-01T05:00:00.000Z' }],
  ['unparseable date', { startedAt: 'yesterday' }],
  ['latitude out of range', { points: [{ lat: 95, lng: 79 }, ...good.points] }],
  ['non-numeric coordinate', { points: [{ lat: '12.97', lng: 79 }, ...good.points] }],
  ['null point', { points: [null, ...good.points] }],
  ['negative distance', { distanceMetres: -5 }],
  ['non-numeric distance', { distanceMetres: '400' }],
  ['negative duration', { durationSeconds: -1 }],
]) {
  test(`malformed run is refused: ${name}`, async () => {
    const res = await call('POST', '/tracking/complete', run(overrides))
    assert.equal(res.status, 400)
    assert.equal(res.body.code, 'VALIDATION_ERROR')
    assert.deepEqual(writes, [])
  })
}
