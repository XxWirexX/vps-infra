import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { exportJWK, generateKeyPair, type JWK } from 'jose'

/**
 * Données OAuth gardées sur le disque (volume Docker du portier) :
 *   - la clé qui signe les access tokens ;
 *   - les accès accordés, avec le HASH de leur refresh token (jamais le token lui-même).
 */
const DATA_FILE = resolve(process.env.OAUTH_DATA_FILE ?? 'data/oauth.json')

const GRANT_DURATION_MS = 30 * 24 * 60 * 60 * 1000
/** Si la réponse d'un refresh se perd en route, le client peut rejouer l'ancien token pendant ce délai. */
const ROTATION_GRACE_MS = 60 * 1000

export interface Grant {
  id: string
  resource: string
  redirectHost: string
  createdAt: number
  lastUsedAt: number
  expiresAt: number
  refreshHash: string
  previousHash?: string
}

interface State { privateKey: JWK; grants: Grant[] }

let state: State | null = null

export const randomToken = (): string => randomBytes(32).toString('base64url')
export const sha256 = (s: string): string => createHash('sha256').update(s).digest('base64url')

/** Écriture atomique : un crash au mauvais moment ne laisse pas un fichier à moitié écrit. */
function save(s: State): void {
  mkdirSync(dirname(DATA_FILE), { recursive: true })
  const tmp = `${DATA_FILE}.tmp`
  writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 })
  renameSync(tmp, DATA_FILE)
}

/** À appeler une fois au démarrage : charge le fichier, ou crée la clé la première fois. */
export async function initOAuthStore(): Promise<void> {
  try {
    state = JSON.parse(readFileSync(DATA_FILE, 'utf8')) as State
    return
  } catch (e) {
    // Fichier absent : premier démarrage. Toute autre erreur doit se voir, pas écraser les données.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const { privateKey } = await generateKeyPair('EdDSA', { extractable: true })
  const jwk = await exportJWK(privateKey)
  state = { privateKey: { ...jwk, kid: randomToken().slice(0, 12), alg: 'EdDSA', use: 'sig' }, grants: [] }
  save(state)
}

function get(): State {
  if (!state) throw new Error('initOAuthStore() n\'a pas été appelé')
  return state
}

export const signingKey = (): JWK => get().privateKey

/** Partie publique seulement : `d` est la clé privée, elle ne sort jamais d'ici. */
export function publicKey(): JWK {
  const { d: _privee, ...pub } = get().privateKey
  return pub
}

export function listGrants(): Grant[] {
  return get().grants.filter(g => g.expiresAt > Date.now())
}

export function createGrant(resource: string, redirectHost: string): { grant: Grant; refreshToken: string } {
  const s = get()
  const now = Date.now()
  const refreshToken = randomToken()
  const grant: Grant = {
    id: randomToken().slice(0, 16),
    resource,
    redirectHost,
    createdAt: now,
    lastUsedAt: now,
    expiresAt: now + GRANT_DURATION_MS,
    refreshHash: sha256(refreshToken),
  }
  s.grants = [...listGrants(), grant]
  save(s)
  return { grant, refreshToken }
}

export function revokeGrant(id: string): void {
  const s = get()
  s.grants = s.grants.filter(g => g.id !== id)
  save(s)
}

/**
 * Échange un refresh token contre un nouveau (rotation).
 * On garde le hash du token précédent : s'il est rejoué trop tard, ça ressemble à un vol,
 * donc on coupe tout l'accès et il faut se reconnecter.
 */
export function rotateGrant(token: string): { grant: Grant; refreshToken: string } | null {
  const hash = sha256(token)
  const grant = listGrants().find(g => g.refreshHash === hash || g.previousHash === hash)
  if (!grant) return null

  const now = Date.now()
  if (grant.previousHash === hash && now - grant.lastUsedAt > ROTATION_GRACE_MS) {
    console.warn(`[oauth] ancien refresh token rejoué : accès ${grant.id} révoqué`)
    revokeGrant(grant.id)
    return null
  }

  const refreshToken = randomToken()
  grant.previousHash = grant.refreshHash
  grant.refreshHash = sha256(refreshToken)
  grant.lastUsedAt = now
  grant.expiresAt = now + GRANT_DURATION_MS
  save(get())
  return { grant, refreshToken }
}
