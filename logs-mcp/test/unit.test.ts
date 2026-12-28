import assert from 'node:assert/strict'
import { test } from 'node:test'
import { demux } from '../src/docker.js'
import { redact } from '../src/redact.js'
import { isError, parseMoment, signature } from '../src/tools.js'

test('les secrets sont masqués', () => {
  const hex = 'a1b2c3d4'.repeat(6)
  const cases: [string, string][] = [
    [`GET /mcp/${hex} 200`, hex],
    ['DATABASE_URL=postgres://dle:hunter2@db:5432/dle', 'hunter2'],
    ['Authorization: Bearer abcdefghijkl', 'abcdefghijkl'],
    ['{"headers":{"cookie":"session=xyz; a=b"},"n":1}', 'xyz'],
    ['set-cookie: session=xyz; Path=/', 'xyz'],
    ['{"password":"hunter2","user":"k"}', 'hunter2'],
    ['TOTP_SECRET=hunter2', 'hunter2'],
    ['DISCORD_TOKEN: hunter2', 'hunter2'],
    ['POST https://discord.com/api/webhooks/123/AbC-d', 'AbC-d'],
    ['jwt eyJhbGciOiJI.eyJzdWIiOiIx.abc-def', 'eyJzdWIiOiIx'],
    ['GET /cb?code=abc123&state=zzz', 'abc123'],
    ['inscrit : jean.dupont+x@mail.example.com', 'dupont'],
    ['visite de 203.0.113.7', '203.0.113.7'],
    ['visite de 2001:db8::1234', '2001:db8::1234'],
    ['clé Zm9vYmFyQmF6MTIzNDU2Nzg5MA', 'Zm9vYmFy'],
  ]
  for (const [line, secret] of cases) assert.ok(!redact(line).includes(secret), `${line} -> ${redact(line)}`)
})

test('le reste est conservé', () => {
  for (const line of [
    'GET /api/games/42 200 in 12ms', 'connect ECONNREFUSED 172.18.0.4:5432', 'Error: Cannot find module /app/dist/index.js',
    '12:30:45 démarrage de security-camera-stack-frontend-v2', '{"level":"info","msg":"prêt","port":3000}',
  ]) assert.equal(redact(line), line)
})

test('une même IP garde le même alias', () => {
  assert.equal(redact('203.0.113.7'), redact('203.0.113.7'))
  assert.notEqual(redact('203.0.113.7'), redact('203.0.113.8'))
})

test('codes de couleur et caractères de contrôle retirés', () => {
  assert.equal(redact('\x1b[31mErreur\x1b[0m\x07'), 'Erreur')
})

test('une ligne hostile ne bloque pas le masquage', () => {
  const start = performance.now()
  for (const s of ['a', 'token', 'a@', '1.', ':', 'cookie:"', '\x1b[', 'eyJ', '://a:']) redact(s.repeat(5000))
  assert.ok(performance.now() - start < 500)
})

test('périodes : relatives ou ISO avec fuseau', () => {
  assert.equal(parseMoment('2h', 7_200_000)!.getTime(), 0)
  assert.equal(parseMoment('2026-12-28T02:00:00+01:00')!.toISOString(), '2026-12-28T01:00:00.000Z')
  for (const bad of ['hier', '2026-12-28T02:00:00', '2w', '']) assert.equal(parseMoment(bad), null)
})

test('trames Docker, dont une coupée à la fin', () => {
  const frame = (type: number, s: string) => { const h = Buffer.alloc(8); h[0] = type; h.writeUInt32BE(s.length, 4); return Buffer.concat([h, Buffer.from(s)]) }
  const out = demux(Buffer.concat([frame(1, 'a\n'), frame(2, 'b\n'), frame(1, 'coupée').subarray(0, 10)]))
  assert.deepEqual(out.map(f => [f.stream, f.chunk.toString()]), [['out', 'a\n'], ['err', 'b\n'], ['out', 'co']])
})

test('repérage et regroupement des erreurs', () => {
  assert.ok(isError('TypeError: x is undefined'))
  assert.ok(isError('connect ECONNREFUSED 172.18.0.4:5432'))
  assert.ok(!isError('build terminé, 0 errors'))
  assert.ok(!isError('{"error":null}'))
  assert.equal(signature('échec 12 pour 0a1b2c3d4e'), signature('échec 7 pour ffffffff00'))
})
