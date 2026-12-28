import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { before, test } from 'node:test'
import { Hono } from 'hono'
import { createLocalJWKSet, jwtVerify } from 'jose'

const DATA = join(mkdtempSync(join(tmpdir(), 'portier-')), 'oauth.json')
process.env.OAUTH_DATA_FILE = DATA
process.env.SESSION_SECRET = 'secret-de-test'
process.env.COOKIE_DOMAIN = '.wireredblue.xyz'

const { createOAuthApp } = await import('../src/oauth.js')
const { initOAuthStore, sha256 } = await import('../src/oauth-store.js')
const { createSession } = await import('../src/session.js')

const ISSUER = 'https://auth.wireredblue.xyz'
const RESOURCE = 'https://logs-mcp.wireredblue.xyz/mcp'
const CALLBACK = 'https://claude.ai/api/mcp/auth_callback'
const VERIFIER = 'v'.repeat(50)

const app = new Hono()
app.route('/', createOAuthApp({ issuer: ISSUER, resources: [RESOURCE], loginPage: (rd) => `LOGIN ${rd}` }))
app.get('/test-login', async (c) => { await createSession(c); return c.body(null) })

let recent = ''
let session = ''
before(async () => {
  await initOAuthStore()
  const cookies = (await app.request('/test-login')).headers.getSetCookie()
  session = cookies.find(x => x.startsWith('session='))!
  recent = cookies.find(x => x.startsWith('__Host-recent='))!
})

const params = (over: Record<string, string> = {}) => new URLSearchParams({
  response_type: 'code', client_id: 'claude', redirect_uri: CALLBACK, code_challenge: sha256(VERIFIER),
  code_challenge_method: 'S256', resource: RESOURCE, state: 'etat', ...over,
})
const form = (path: string, body: URLSearchParams, headers: Record<string, string> = {}) =>
  app.request(path, { method: 'POST', body: body.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers } })
const cookie = () => recent.split(';')[0]

async function getCode(over: Record<string, string> = {}) {
  const res = await form('/oauth/authorize', params({ decision: 'autoriser', ...over }), { cookie: cookie(), origin: ISSUER })
  assert.equal(res.status, 303)
  return new URL(res.headers.get('location')!)
}
const exchange = (code: string, over: Record<string, string> = {}) => form('/oauth/token', new URLSearchParams({
  grant_type: 'authorization_code', client_id: 'claude', code, redirect_uri: CALLBACK, code_verifier: VERIFIER, resource: RESOURCE, ...over,
}))
const refresh = (token: string) => form('/oauth/token', new URLSearchParams({ grant_type: 'refresh_token', client_id: 'claude', refresh_token: token }))

test('le cookie de connexion récente reste sur le portier', () => {
  assert.doesNotMatch(recent, /domain=/i)
  assert.match(session, /domain=/i)
})

test('enregistrement : adresse de Claude acceptée, autres refusées', async () => {
  const reg = (uri: string) => app.request('/oauth/register', { method: 'POST', body: JSON.stringify({ redirect_uris: [uri] }) })
  assert.equal((await reg(CALLBACK)).status, 201)
  assert.equal((await reg('http://localhost:3118/callback')).status, 201)
  for (const bad of ['https://evil.com/cb', `${CALLBACK}/x`, 'https://claude.ai.evil.com/api/mcp/auth_callback', 'http://localhost.evil.com/callback', 'http://localhost:1@evil.com/callback']) {
    assert.equal((await reg(bad)).status, 400, bad)
  }
})

test('sans connexion récente : page de connexion, puis retour à la demande', async () => {
  const res = await app.request(`/oauth/authorize?${params()}`)
  assert.match(await res.text(), /^LOGIN https:\/\/auth\.wireredblue\.xyz\/oauth\/authorize\?response_type=code/)
})

test('la valeur du cookie session ne peut pas servir de connexion récente', async () => {
  const value = session.split(';')[0]!.slice('session='.length)
  const res = await app.request(`/oauth/authorize?${params()}`, { headers: { cookie: `__Host-recent=${value}` } })
  assert.match(await res.text(), /^LOGIN/)
})

test('demandes invalides refusées sans redirection', async () => {
  for (const over of [{ redirect_uri: 'https://evil.com' }, { resource: 'https://autre.xyz/mcp' }, { code_challenge_method: 'plain' }, { client_id: 'x' }]) {
    const res = await app.request(`/oauth/authorize?${params(over)}`, { headers: { cookie: cookie() } })
    assert.equal(res.status, 400)
  }
})

test('accord refusé si la demande vient d\'un autre sous-domaine', async () => {
  const res = await form('/oauth/authorize', params({ decision: 'autoriser' }), { cookie: cookie(), origin: 'https://sae.wireredblue.xyz' })
  assert.equal(res.status, 403)
})

test('la page d\'accord échappe le HTML', async () => {
  const res = await app.request(`/oauth/authorize?${params({ state: '"><script>x</script>' })}`, { headers: { cookie: cookie() } })
  const html = await res.text()
  assert.match(html, /Autoriser cet accès/)
  assert.doesNotMatch(html, /<script>/)
})

test('refus : access_denied et pas de code', async () => {
  const url = await getCode({ decision: 'refuser' })
  assert.equal(url.searchParams.get('error'), 'access_denied')
  assert.equal(url.searchParams.get('code'), null)
})

test('parcours complet : code, JWT valide, refresh avec rotation', async () => {
  const url = await getCode()
  assert.equal(url.searchParams.get('state'), 'etat')
  const res = await exchange(url.searchParams.get('code')!)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  const t1 = await res.json() as { access_token: string; refresh_token: string }

  const jwks = await (await app.request('/oauth/jwks')).json() as { keys: Record<string, string>[] }
  assert.equal(jwks.keys[0]!.d, undefined, 'la clé privée ne doit pas être publiée')
  const { payload } = await jwtVerify(t1.access_token, createLocalJWKSet(jwks as never), { issuer: ISSUER, audience: RESOURCE, typ: 'at+jwt' })
  assert.equal(payload.scope, 'mcp')

  const t2 = await (await refresh(t1.refresh_token)).json() as { refresh_token: string }
  assert.notEqual(t2.refresh_token, t1.refresh_token)
  assert.equal((await refresh(t1.refresh_token)).status, 200, 'rejoué dans la minute : toléré')
  assert.equal((await refresh(t1.refresh_token)).status, 400, 'deux rotations plus tard : refusé')
  assert.doesNotMatch(readFileSync(DATA, 'utf8'), new RegExp(t2.refresh_token), 'refresh token jamais écrit en clair')
})

test('ancien refresh token rejoué trop tard : accès révoqué', async (t) => {
  const t1 = await (await exchange((await getCode()).searchParams.get('code')!)).json() as { refresh_token: string }
  const t2 = await (await refresh(t1.refresh_token)).json() as { refresh_token: string }
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 120_000 })
  assert.equal((await refresh(t1.refresh_token)).status, 400)
  assert.equal((await refresh(t2.refresh_token)).status, 400, 'le token récent est coupé aussi')
})

test('PKCE faux, code périmé et code réutilisé', async (t) => {
  const c1 = (await getCode()).searchParams.get('code')!
  assert.equal((await exchange(c1, { code_verifier: 'faux' })).status, 400)
  const ok = await (await exchange(c1)).json() as { refresh_token: string }
  assert.equal((await exchange(c1)).status, 400)
  assert.equal((await refresh(ok.refresh_token)).status, 400, 'code rejoué : accès révoqué')

  const c2 = (await getCode()).searchParams.get('code')!
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 61_000 })
  assert.equal((await exchange(c2)).status, 400)
})

test('révocation depuis la page des accès', async () => {
  const tok = await (await exchange((await getCode()).searchParams.get('code')!)).json() as { refresh_token: string }
  const html = await (await app.request('/oauth/acces', { headers: { cookie: cookie() } })).text()
  for (const [, id] of html.matchAll(/name="id" value="([^"]+)"/g)) {
    await form('/oauth/acces', new URLSearchParams({ id: id! }), { cookie: cookie(), origin: ISSUER })
  }
  assert.equal((await refresh(tok.refresh_token)).status, 400)
})
