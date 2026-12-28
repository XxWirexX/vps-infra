import { createApp } from './app.js'
import type { AuthConfig } from './auth.js'

const PORT = Number(process.env.PORT ?? 3000)

let auth: AuthConfig | null = null
if (process.env.AUTH !== 'off') {
  const { OAUTH_ISSUER, OAUTH_RESOURCE, OAUTH_JWKS_URL } = process.env
  if (!OAUTH_ISSUER || !OAUTH_RESOURCE || !OAUTH_JWKS_URL) {
    console.error('OAUTH_ISSUER, OAUTH_RESOURCE et OAUTH_JWKS_URL sont obligatoires (ou AUTH=off pour tester en local).')
    process.exit(1)
  }
  auth = { issuer: OAUTH_ISSUER, resource: OAUTH_RESOURCE, jwksUrl: OAUTH_JWKS_URL }
}

// Sans auth, on n'écoute que sur la machine elle-même : impossible d'exposer les logs par erreur
const host = auth ? '0.0.0.0' : '127.0.0.1'
createApp(auth).listen(PORT, host, () => {
  console.log(`[logs-mcp] écoute sur http://${host}:${PORT}${auth ? '' : ' (SANS AUTH, local uniquement)'}`)
})
