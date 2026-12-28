import assert from 'node:assert/strict'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { SignJWT, exportJWK, generateKeyPair } from 'jose'

const ISSUER = 'https://auth.test'
const RESOURCE = 'https://logs.test/mcp'
const servers: Server[] = []
const listen = async (s: Server) => {
  servers.push(s)
  await new Promise<void>(r => s.listen(0, '127.0.0.1', r))
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`
}

const { privateKey, publicKey } = await generateKeyPair('EdDSA')
const other = await generateKeyPair('EdDSA')
const token = (o: { aud?: string; iss?: string; exp?: string; key?: CryptoKey } = {}) =>
  new SignJWT({ scope: 'mcp' }).setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: 'k' })
    .setIssuer(o.iss ?? ISSUER).setAudience(o.aud ?? RESOURCE).setIssuedAt().setExpirationTime(o.exp ?? '5m').sign(o.key ?? privateKey)

const paths: string[] = []
let url = ''
before(async () => {
  const frame = (type: number, s: string) => { const b = Buffer.from(s); const h = Buffer.alloc(8); h[0] = type; h.writeUInt32BE(b.length, 4); return Buffer.concat([h, b]) }
  process.env.DOCKER_URL = await listen(createServer((req, res) => {
    paths.push(req.url!)
    if (req.url!.startsWith('/containers/json')) {
      return res.end(JSON.stringify(['dle', 'zeste'].map((n, i) => ({ Id: String(i).repeat(64), Names: [`/${n}`], Image: n, State: 'running', Status: 'Up 2 hours', Labels: { secret: 'label-prive' } }))))
    }
    res.end(Buffer.concat([
      frame(1, '2026-12-28T01:00:00.1Z prêt\n'),
      frame(2, '2026-12-28T01:00:02.1Z Error: échec 12 password=hunter2\n'),
      frame(1, '2026-12-28T01:00:01.1Z GET /\n2026-12-28T01:00:03.1Z Error: échec 13 password=hunter2\n'),
    ]))
  }))
  const jwk = { ...await exportJWK(publicKey), kid: 'k', alg: 'EdDSA' }
  const jwksUrl = await listen(createServer((_q, res) => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ keys: [jwk] })) }))
  const { createApp } = await import('../src/app.js')
  url = await listen(createServer(createApp({ issuer: ISSUER, resource: RESOURCE, jwksUrl })))
})
after(() => { for (const s of servers) { s.close(); s.closeAllConnections() } })

const post = (auth?: string) => fetch(`${url}/mcp`, {
  method: 'POST', body: '{}', headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
})

test('sans token : 401 qui pointe vers les métadonnées', async () => {
  const res = await post()
  assert.equal(res.status, 401)
  assert.match(res.headers.get('www-authenticate')!, /resource_metadata="https:\/\/logs\.test\/\.well-known\/oauth-protected-resource\/mcp"/)
  const meta = await (await fetch(`${url}/.well-known/oauth-protected-resource/mcp`)).json() as Record<string, unknown>
  assert.equal(meta.resource, RESOURCE)
  assert.deepEqual(meta.authorization_servers, [ISSUER])
})

test('tokens invalides refusés', async () => {
  for (const t of ['nimporte.quoi.ici', await token({ aud: 'https://autre.test/mcp' }), await token({ iss: 'https://evil.test' }), await token({ exp: '-1m' }), await token({ key: other.privateKey })]) {
    assert.equal((await post(t)).status, 401)
  }
})

test('outils appelés par un vrai client MCP', async () => {
  const client = new Client({ name: 'test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { authorization: `Bearer ${await token()}` } } }))
  const call = async (name: string, args = {}) => {
    const r = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: { text: string }[] }
    return { error: r.isError ?? false, text: r.content[0]!.text }
  }

  assert.equal((await client.listTools()).tools.length, 4)
  const list = await call('list_containers')
  assert.match(list.text, /"dle"/)
  assert.doesNotMatch(list.text, /label-prive/)

  const logs = await call('get_logs', { container: 'dle' })
  assert.match(logs.text, /02:00:00 prêt\n.*GET \/\n.*\[err\] Error/, 'heure de Paris, flux remis dans l\'ordre')
  assert.doesNotMatch(logs.text, /hunter2/)

  assert.match((await call('search_logs', { texts: ['échec 13'], context: 1 })).text, /2 résultats/)
  assert.match((await call('search_logs', { texts: ['hunter2'] })).text, /0 résultats/, 'un secret ne se devine pas par la recherche')
  assert.match((await call('summarize_errors')).text, /2× .*dle/)

  const before = paths.length
  const bad = await call('get_logs', { container: '../../images/json?' })
  assert.ok(bad.error)
  assert.deepEqual(paths.slice(before), ['/containers/json?all=1'], 'un nom inconnu n\'est jamais mis dans une URL Docker')
  assert.ok((await call('get_logs', { container: 'dle', since: 'hier' })).error)
  await client.close()
})
