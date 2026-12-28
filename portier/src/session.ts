import type { Context } from 'hono'
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie'

export const SESSION_DURATION_MS = 7 * 24 * 60 * 60 * 1000
export const COOKIE_NAME = 'session'

export async function getSession(c: Context): Promise<boolean> {
  const secret = process.env.SESSION_SECRET
  if (!secret) return false
  const raw = await getSignedCookie(c, secret, COOKIE_NAME)
  if (!raw) return false
  try {
    const { exp } = JSON.parse(raw) as { exp: number }
    return Date.now() < exp
  } catch {
    return false
  }
}

/** Pose le cookie de session signé sur la réponse. */
export async function createSession(c: Context): Promise<void> {
  const secret = process.env.SESSION_SECRET!
  const domain = process.env.COOKIE_DOMAIN || undefined
  const payload = JSON.stringify({ exp: Date.now() + SESSION_DURATION_MS })

  await setSignedCookie(c, COOKIE_NAME, payload, secret, {
    httpOnly: true,
    secure:   true,
    sameSite: 'Lax',
    maxAge:   SESSION_DURATION_MS / 1000,
    path:     '/',
    ...(domain ? { domain } : {}),
  })

  // Preuve de connexion récente, exigée pour accorder un accès OAuth
  const recent = JSON.stringify({ typ: RECENT_TYPE, exp: Date.now() + RECENT_LOGIN_MS })
  await setSignedCookie(c, RECENT_COOKIE, recent, secret, {
    prefix:   'host',
    httpOnly: true,
    secure:   true,
    sameSite: 'Lax',
    maxAge:   RECENT_LOGIN_MS / 1000,
    path:     '/',
  })
}

/**
 * Connexion de moins de 10 minutes, faite sur le portier lui-même.
 *
 * Le cookie `session` est envoyé à TOUS les sous-domaines : un site compromis pourrait le lire.
 * Celui-ci porte le préfixe `__Host-` : le navigateur ne l'envoie qu'à auth.wireredblue.xyz.
 * Le champ `typ` empêche de recopier la valeur du cookie `session` à la place.
 */
const RECENT_LOGIN_MS = 10 * 60 * 1000
const RECENT_COOKIE = 'recent'
const RECENT_TYPE = 'connexion-recente'

export async function hasRecentLogin(c: Context): Promise<boolean> {
  const secret = process.env.SESSION_SECRET
  if (!secret) return false
  const raw = await getSignedCookie(c, secret, RECENT_COOKIE, 'host')
  if (!raw) return false
  try {
    const { typ, exp } = JSON.parse(raw) as { typ?: string; exp: number }
    return typ === RECENT_TYPE && Date.now() < exp
  } catch {
    return false
  }
}

export function clearRecentLogin(c: Context): void {
  deleteCookie(c, RECENT_COOKIE, { prefix: 'host', path: '/', secure: true })
}
