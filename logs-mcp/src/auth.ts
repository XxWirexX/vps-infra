import type { NextFunction, Request, Response } from 'express'
import { createRemoteJWKSet, errors, jwtVerify } from 'jose'

export interface AuthConfig { issuer: string; resource: string; jwksUrl: string }

/** Où trouver les métadonnées : le chemin du serveur MCP s'ajoute après /.well-known/oauth-protected-resource. */
export function metadataPath(resource: string): string {
  return `/.well-known/oauth-protected-resource${new URL(resource).pathname}`
}

/**
 * Vérifie l'access token émis par le portier : signature, émetteur, expiration,
 * et surtout destinataire (`aud`), pour refuser un token prévu pour un autre serveur MCP.
 */
export function requireToken({ issuer, resource, jwksUrl }: AuthConfig) {
  const jwks = createRemoteJWKSet(new URL(jwksUrl))
  const metadataUrl = new URL(metadataPath(resource), resource).toString()

  return async (req: Request, res: Response, next: NextFunction) => {
    const token = /^Bearer ([\w.-]+)$/i.exec(req.header('authorization') ?? '')?.[1]
    // Ce 401 et son pointeur sont ce qui déclenche la connexion côté Claude
    const refuse = (error?: string) => {
      res.set('WWW-Authenticate', `Bearer ${error ? `error="${error}", ` : ''}resource_metadata="${metadataUrl}", scope="mcp"`)
      res.status(401).json({ error: error ?? 'unauthorized' })
    }
    if (!token) return refuse()
    try {
      const { payload } = await jwtVerify(token, jwks, { issuer, audience: resource, algorithms: ['EdDSA'], typ: 'at+jwt', requiredClaims: ['exp'] })
      if (payload.scope !== 'mcp') return refuse('invalid_token')
    } catch (e) {
      // Clé injoignable (portier arrêté) : ce n'est pas la faute du token, il ne faut pas forcer une reconnexion
      if (!(e instanceof errors.JOSEError) || e instanceof errors.JWKSTimeout) {
        console.error('[auth] portier injoignable :', e)
        res.status(503).json({ error: 'portier injoignable' })
        return
      }
      return refuse('invalid_token')
    }
    next()
  }
}
