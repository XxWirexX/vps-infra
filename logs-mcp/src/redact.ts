import { createHmac, randomBytes } from 'node:crypto'
import { isIP } from 'node:net'

/**
 * Masque ce qui ne doit pas quitter le serveur : secrets, e-mails, IP publiques.
 * C'est un filet, pas une garantie : la vraie règle reste de ne pas logger de secrets.
 */

const MAX_INPUT = 4000
const MAX_OUTPUT = 1000

// Nouveau à chaque démarrage : une même IP garde le même alias, sans qu'on puisse la retrouver
const salt = randomBytes(16)
const alias = (ip: string) => `[ip:${createHmac('sha256', salt).update(ip).digest('hex').slice(0, 6)}]`

const isPrivate = (ip: string) => /^(?:10\.|127\.|0\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(ip)

/** Un long mot mélangeant minuscules, majuscules et chiffres ressemble à un token généré. */
const looksRandom = (s: string) => /[a-z]/.test(s) && /[A-Z]/.test(s) && /\d/.test(s)

const SECRET_KEY = 'pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|private[_-]?key|access[_-]?key|credentials?|session(?:_?id)?|code_verifier|otp|totp'

export function redact(input: string): string {
  let s = input.slice(0, MAX_INPUT)
    // Couleurs du terminal, puis autres caractères de contrôle
    .replace(/\x1b\[[0-9;?]{0,20}[ -/]?[@-~]/g, '')
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')

  s = s
    // https://user:motdepasse@hote
    .replace(/(:\/\/[^\s:/@]{0,100}:)[^\s@/]{1,300}@/g, '$1[masqué]@')
    // En-têtes : toute la valeur saute
    .replace(/((?:set-)?cookie|(?:proxy-)?authorization)(["']?\s{0,3}[:=]\s{0,3})("[^"]*"|'[^']*'|.+)/gi, '$1$2[masqué]')
    .replace(/\b(bearer|basic)\s+[\w.~+/=-]{8,}/gi, '$1 [masqué]')
    .replace(/\beyJ[\w-]{5,}\.[\w-]{5,}(?:\.[\w-]*)?/g, '[jwt masqué]')
    // Secrets placés dans une URL
    .replace(/(\/mcp\/)[\w-]{16,}/g, '$1[masqué]')
    .replace(/(\/api\/(?:v\d+\/)?webhooks\/)[\w/-]+/g, '$1[masqué]')
    .replace(/(ntfy\.sh\/)[\w-]+/g, '$1[masqué]')
    .replace(/([?&](?:code|state|key|sig|signature)=)[^&\s"']+/gi, '$1[masqué]')
    // mot_de_passe=..., "apiKey": "..."
    .replace(new RegExp(`((?:${SECRET_KEY})[\\w-]{0,30}["']?\\s{0,3}[:=]\\s{0,3})("[^"]*"|'[^']*'|[^\\s,;&}]+)`, 'gi'), '$1[masqué]')
    .replace(/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+/g, '[e-mail]')
    // Chaînes longues : hexadécimal, clés PEM, tokens aléatoires
    .replace(/\b[0-9a-f]{32,}\b/gi, '[hex masqué]')
    .replace(/^[A-Za-z0-9+/]{60,}={0,2}$/, '[clé masquée]')
    .replace(/[\w-]{24,}/g, m => (looksRandom(m) ? '[token masqué]' : m))
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, ip => (isIP(ip) && !isPrivate(ip) ? alias(ip) : ip))
    .replace(/[0-9a-f:]{6,45}/gi, m => (isIP(m) === 6 ? alias(m) : m))

  return s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}… [coupé]` : s
}
