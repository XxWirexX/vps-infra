import { Hono, type Context } from 'hono'
import { bodyLimit } from 'hono/body-limit'
import { SignJWT, importJWK } from 'jose'
import { consentPage, errorPage, grantsPage } from './oauth-pages.js'
import {
  createGrant, listGrants, publicKey, randomToken, revokeGrant, rotateGrant, sha256, signingKey, type Grant,
} from './oauth-store.js'
import { hasRecentLogin } from './session.js'

/**
 * Serveur d'autorisation OAuth 2.1, réduit au strict nécessaire pour les serveurs MCP.
 *
 *   1. Claude lit /.well-known/oauth-authorization-server et s'enregistre (/oauth/register).
 *   2. Il ouvre /oauth/authorize dans le navigateur : connexion au portier, puis accord.
 *   3. Le portier renvoie un code à usage unique, échangé sur /oauth/token.
 *   4. Claude reçoit un access token (JWT, 15 min) et un refresh token (30 jours, renouvelé à chaque usage).
 *
 * Le serveur MCP vérifie le JWT avec la clé publique (/oauth/jwks) : il ne détient aucun secret.
 */

const CLIENT_ID = 'claude'
const SCOPE = 'mcp'
const ACCESS_TOKEN_S = 15 * 60
const CODE_DURATION_MS = 60 * 1000
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback'

interface Options {
  issuer: string
  /** URL exactes des serveurs MCP autorisés, telles qu'on les colle dans Claude. */
  resources: string[]
  loginPage: (rd: string) => string
}

interface PendingCode {
  redirectUri: string
  challenge: string
  resource: string
  expiresAt: number
  /** Rempli une fois le code échangé : un second échange révoque cet accès. */
  grantId?: string
}

/** Claude Code écoute sur un port local différent à chaque connexion : on ignore donc le port. */
function isLoopback(uri: string): boolean {
  return /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d{1,5})?\/callback$/.test(uri)
}

const isAllowedRedirect = (uri: string): boolean => uri === CLAUDE_CALLBACK || isLoopback(uri)

export function createOAuthApp({ issuer, resources, loginPage }: Options): Hono {
  const app = new Hono()
  const codes = new Map<string, PendingCode>()

  app.use('/oauth/*', bodyLimit({ maxSize: 16 * 1024 }))
  app.use('/oauth/*', async (c, next) => {
    await next()
    c.header('Cache-Control', 'no-store')
    // Pas d'affichage dans une iframe : évite qu'un autre site fasse cliquer sur « Autoriser »
    c.header('X-Frame-Options', 'DENY')
    // Surtout pas "no-referrer" : le navigateur enverrait alors « Origin: null » sur nos formulaires
    c.header('Referrer-Policy', 'same-origin')
  })

  const strictHtml = (c: Context, html: string, status: 200 | 400 | 403 = 200) => {
    c.header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'")
    return c.html(html, status)
  }

  /** Les autres sous-domaines comptent comme « même site » : SameSite ne suffit pas contre un CSRF. */
  const fromPortier = (c: Context) => c.req.header('origin') === issuer

  // ── Découverte ──────────────────────────────────────────────────────────────

  app.get('/.well-known/oauth-authorization-server', (c) => c.json({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint:         `${issuer}/oauth/token`,
    registration_endpoint:  `${issuer}/oauth/register`,
    jwks_uri:               `${issuer}/oauth/jwks`,
    scopes_supported: [SCOPE],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
  }))

  app.get('/oauth/jwks', (c) => c.json({ keys: [publicKey()] }))

  /**
   * Enregistrement dynamique. Ouvert à tous, mais sans effet : on ne stocke rien et tout le monde
   * reçoit le même client public. La vraie protection, c'est la liste fermée d'adresses de retour.
   */
  app.post('/oauth/register', async (c) => {
    const body = await c.req.json().catch(() => null) as { redirect_uris?: unknown; client_name?: unknown } | null
    const uris = body?.redirect_uris
    if (!Array.isArray(uris) || uris.length === 0 || !uris.every(u => typeof u === 'string' && isAllowedRedirect(u))) {
      return c.json({ error: 'invalid_redirect_uri', error_description: 'Adresse de retour non autorisée' }, 400)
    }
    return c.json({
      client_id: CLIENT_ID,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      ...(typeof body?.client_name === 'string' ? { client_name: body.client_name.slice(0, 100) } : {}),
      redirect_uris: uris,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      scope: SCOPE,
    }, 201)
  })

  // ── Autorisation ────────────────────────────────────────────────────────────

  interface AuthRequest { redirectUri: string; challenge: string; resource: string; state?: string }

  /** Renvoie une erreur sous forme de texte : on ne redirige jamais vers une adresse non vérifiée. */
  function parseAuthRequest(get: (k: string) => string | undefined): AuthRequest | string {
    const redirectUri = get('redirect_uri') ?? ''
    const challenge = get('code_challenge') ?? ''
    const resource = get('resource') ?? ''
    if (get('client_id') !== CLIENT_ID) return 'Client inconnu.'
    if (!isAllowedRedirect(redirectUri)) return 'Adresse de retour non autorisée.'
    if (get('response_type') !== 'code') return 'response_type doit valoir « code ».'
    if (get('code_challenge_method') !== 'S256' || !/^[\w-]{43}$/.test(challenge)) return 'PKCE S256 obligatoire.'
    if (!resources.includes(resource)) return 'Serveur MCP inconnu du portier (voir OAUTH_RESOURCES).'
    return { redirectUri, challenge, resource, state: get('state') }
  }

  app.get('/oauth/authorize', async (c) => {
    const req = parseAuthRequest(k => c.req.query(k))
    if (typeof req === 'string') return strictHtml(c, errorPage(req), 400)

    // Après la connexion, le portier ramène ici, avec les mêmes paramètres
    if (!await hasRecentLogin(c)) return c.html(loginPage(`${issuer}/oauth/authorize${new URL(c.req.url).search}`))

    return strictHtml(c, consentPage({
      resource: req.resource,
      redirectUri: req.redirectUri,
      loopback: isLoopback(req.redirectUri),
      fields: {
        response_type: 'code',
        client_id: CLIENT_ID,
        redirect_uri: req.redirectUri,
        code_challenge: req.challenge,
        code_challenge_method: 'S256',
        resource: req.resource,
        ...(req.state !== undefined ? { state: req.state } : {}),
      },
    }))
  })

  app.post('/oauth/authorize', async (c) => {
    if (!fromPortier(c)) return strictHtml(c, errorPage('Origine de la demande invalide.'), 403)
    if (!await hasRecentLogin(c)) return strictHtml(c, errorPage('Connexion trop ancienne : relance la connexion depuis Claude.'), 403)

    const body = await c.req.parseBody()
    const field = (k: string) => typeof body[k] === 'string' ? body[k] : undefined
    const req = parseAuthRequest(field)
    if (typeof req === 'string') return strictHtml(c, errorPage(req), 400)

    const target = new URL(req.redirectUri)
    if (field('decision') === 'autoriser') {
      const now = Date.now()
      for (const [k, v] of codes) if (v.expiresAt < now) codes.delete(k)
      const code = randomToken()
      codes.set(sha256(code), {
        redirectUri: req.redirectUri, challenge: req.challenge, resource: req.resource, expiresAt: now + CODE_DURATION_MS,
      })
      target.searchParams.set('code', code)
    } else {
      target.searchParams.set('error', 'access_denied')
    }
    if (req.state !== undefined) target.searchParams.set('state', req.state)
    target.searchParams.set('iss', issuer)
    return c.redirect(target.toString(), 303)
  })

  // ── Tokens ──────────────────────────────────────────────────────────────────

  async function tokenResponse(c: Context, grant: Grant, refreshToken: string) {
    const jwk = signingKey()
    const accessToken = await new SignJWT({ scope: SCOPE, client_id: CLIENT_ID })
      .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: jwk.kid })
      .setIssuer(issuer)
      .setAudience(grant.resource) // valable pour CE serveur MCP, pas pour les autres
      .setSubject('proprietaire')
      .setIssuedAt()
      .setExpirationTime(`${ACCESS_TOKEN_S}s`)
      .setJti(randomToken())
      .sign(await importJWK(jwk, 'EdDSA'))
    return c.json({
      access_token: accessToken, token_type: 'Bearer', expires_in: ACCESS_TOKEN_S, refresh_token: refreshToken, scope: SCOPE,
    })
  }

  app.post('/oauth/token', async (c) => {
    const body = await c.req.parseBody()
    const field = (k: string) => typeof body[k] === 'string' ? body[k] : ''
    const fail = (error: string, status: 400 | 401 = 400) => c.json({ error }, status)

    if (field('client_id') !== CLIENT_ID) return fail('invalid_client', 401)

    if (field('grant_type') === 'authorization_code') {
      const pending = codes.get(sha256(field('code')))
      if (!pending || pending.expiresAt < Date.now()) return fail('invalid_grant')
      if (pending.grantId) {
        // Code déjà utilisé : quelqu'un l'a peut-être intercepté, on coupe l'accès qui en est sorti
        revokeGrant(pending.grantId)
        return fail('invalid_grant')
      }
      if (field('redirect_uri') !== pending.redirectUri) return fail('invalid_grant')
      if (sha256(field('code_verifier')) !== pending.challenge) return fail('invalid_grant')
      if (field('resource') && field('resource') !== pending.resource) return fail('invalid_target')

      const { grant, refreshToken } = createGrant(pending.resource, new URL(pending.redirectUri).host)
      pending.grantId = grant.id
      return tokenResponse(c, grant, refreshToken)
    }

    if (field('grant_type') === 'refresh_token') {
      const rotated = rotateGrant(field('refresh_token'))
      if (!rotated) return fail('invalid_grant')
      // Serveur retiré de OAUTH_RESOURCES depuis : son accès n'est plus renouvelé
      if (!resources.includes(rotated.grant.resource)) {
        revokeGrant(rotated.grant.id)
        return fail('invalid_grant')
      }
      return tokenResponse(c, rotated.grant, rotated.refreshToken)
    }

    return fail('unsupported_grant_type')
  })

  // ── Accès accordés ──────────────────────────────────────────────────────────

  app.get('/oauth/acces', async (c) => {
    if (!await hasRecentLogin(c)) return c.html(loginPage(`${issuer}/oauth/acces`))
    return strictHtml(c, grantsPage(listGrants()))
  })

  app.post('/oauth/acces', async (c) => {
    if (!fromPortier(c) || !await hasRecentLogin(c)) return strictHtml(c, errorPage('Demande invalide ou connexion trop ancienne.'), 403)
    const { id } = await c.req.parseBody()
    if (typeof id === 'string') revokeGrant(id)
    return c.redirect('/oauth/acces', 303)
  })

  return app
}
