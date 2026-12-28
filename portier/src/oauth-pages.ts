import type { Grant } from './oauth-store.js'
import { escapeHtml } from './utils.js'

const page = (title: string, body: string) => `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(title)} – Portier</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      min-height: 100dvh; display: flex; align-items: center; justify-content: center; padding: 1rem;
      background: #0f0f0f; font-family: 'Segoe UI', system-ui, sans-serif; color: #e0e0e0;
    }
    .card {
      background: #1a1a1a; border: 1px solid #2a2a2a; border-radius: 12px;
      padding: 2.5rem 2rem; width: 100%; max-width: 440px;
      display: flex; flex-direction: column; gap: 1.25rem;
    }
    h1 { font-size: 1.25rem; font-weight: 600; color: #fff; text-align: center; }
    p, dd { font-size: 0.9rem; line-height: 1.5; color: #bbb; }
    dt { font-size: 0.8rem; color: #888; }
    dd { color: #fff; overflow-wrap: anywhere; margin-bottom: 0.75rem; }
    .warn { background: #2d2415; border: 1px solid #5c4720; color: #f5c56b; border-radius: 8px; padding: 0.65rem 0.85rem; }
    .actions { display: flex; gap: 0.75rem; }
    button {
      flex: 1; padding: 0.75rem; border-radius: 8px; font-size: 0.95rem; font-weight: 600; cursor: pointer;
      background: #222; border: 1px solid #333; color: #ddd;
    }
    button.primary { background: #4f8ef7; border-color: #4f8ef7; color: #fff; }
    button:focus-visible { outline: 2px solid #fff; outline-offset: 2px; }
  </style>
</head>
<body><main class="card">${body}</main></body>
</html>`

export const errorPage = (message: string) =>
  page('Demande refusée', `<h1>Demande refusée</h1><p>${escapeHtml(message)}</p>`)

export function consentPage(opts: { resource: string; redirectUri: string; loopback: boolean; fields: Record<string, string> }): string {
  const hidden = Object.entries(opts.fields)
    .map(([k, v]) => `<input type="hidden" name="${escapeHtml(k)}" value="${escapeHtml(v)}" />`)
    .join('')
  return page('Autoriser un accès', `
    <h1>Autoriser cet accès ?</h1>
    <dl>
      <dt>Serveur MCP</dt><dd>${escapeHtml(opts.resource)}</dd>
      <dt>L'accès sera envoyé à</dt><dd>${escapeHtml(new URL(opts.redirectUri).host)}</dd>
    </dl>
    ${opts.loopback ? '<p class="warn">Cette adresse est ton propre ordinateur : n\'importe quel programme qui y tourne peut faire cette demande.</p>' : ''}
    <p>N'accepte que si tu viens toi-même de lancer cette connexion. Sinon, quelqu'un essaie peut-être d'obtenir ton accès.</p>
    <form method="POST" action="/oauth/authorize">
      ${hidden}
      <div class="actions">
        <button type="submit" name="decision" value="refuser">Refuser</button>
        <button type="submit" name="decision" value="autoriser" class="primary">Autoriser</button>
      </div>
    </form>`)
}

export function grantsPage(grants: Grant[]): string {
  const date = (t: number) => new Date(t).toLocaleString('fr-FR', { timeZone: 'Europe/Paris', dateStyle: 'short', timeStyle: 'short' })
  const items = grants.map(g => `
    <form method="POST" action="/oauth/acces">
      <dl>
        <dt>Serveur MCP</dt><dd>${escapeHtml(g.resource)}</dd>
        <dt>Accordé à</dt><dd>${escapeHtml(g.redirectHost)}, le ${date(g.createdAt)}</dd>
        <dt>Dernier renouvellement</dt><dd>${date(g.lastUsedAt)}</dd>
      </dl>
      <input type="hidden" name="id" value="${escapeHtml(g.id)}" />
      <div class="actions"><button type="submit">Révoquer</button></div>
    </form>`).join('')
  return page('Accès MCP', `<h1>Accès MCP</h1>${items || '<p>Aucun accès accordé.</p>'}
    <p>Un accès révoqué cesse de marcher au bout de 15 minutes maximum.</p>`)
}
