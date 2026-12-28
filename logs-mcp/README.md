# logs-mcp

Serveur MCP qui laisse Claude lire les logs Docker du VPS. Lecture seule.

```
Claude ──token OAuth──▶ Traefik ──▶ logs-mcp ──▶ docker-proxy ──▶ socket Docker
  │                                    │         (2 lectures autorisées)
  └──connexion (TOTP/passkey)──▶ portier ◀──clé publique
```

## Outils

| Outil | Sert à |
| --- | --- |
| `list_containers` | noms, état, durée depuis le démarrage ou l'arrêt |
| `get_logs` | derniers logs d'un conteneur |
| `search_logs` | chercher un texte, dans un conteneur ou partout |
| `summarize_errors` | erreurs récentes regroupées et comptées |

## Mise en place

1. **Portier** : dans `portier/.env`, ajouter
   `OAUTH_RESOURCES=https://logs-mcp.wireredblue.xyz/mcp`, puis `docker compose up -d --build` dans `portier/`.
2. **logs-mcp** :
   ```
   cd logs-mcp
   echo "DOCKER_GID=$(getent group docker | cut -d: -f3)" > .env
   docker compose up -d --build
   ```
3. **Vérifier** :
   ```
   curl https://auth.wireredblue.xyz/.well-known/oauth-authorization-server   # du JSON
   curl -i -X POST https://logs-mcp.wireredblue.xyz/mcp                       # 401 avec WWW-Authenticate
   ```
4. **Claude** : ajouter un connecteur personnalisé avec l'URL `https://logs-mcp.wireredblue.xyz/mcp`, sans rien
   d'autre. Se connecter au portier, puis « Autoriser ».

Accès accordés et révocation : https://auth.wireredblue.xyz/oauth/acces

## Sécurité

- **Socket Docker** : y accéder revient presque à être root, même monté en `:ro`. Seul `docker-proxy` le touche, et il
  ne laisse passer que la liste des conteneurs et leurs logs. `inspect` est bloqué, car il affiche les variables des `.env`.
- **OAuth** : le token dure 15 minutes et ne vaut que pour cette URL. logs-mcp ne connaît que la clé publique du portier.
- **Masquage** (`src/redact.ts`) : secrets, e-mails et IP publiques sont remplacés avant l'envoi. C'est un filet, pas une
  garantie : un secret écrit dans un format inhabituel peut passer. Une même IP garde le même alias jusqu'au redémarrage.
- **Texte non fiable** : n'importe qui peut écrire dans les logs via une URL ou un user-agent. C'est la raison pour laquelle
  il n'y a aucun outil d'action (redémarrer, supprimer…).

## Limites

- Les logs d'un conteneur disparaissent quand il est recréé, donc à chaque redéploiement.
- Une recherche relit au plus 20 000 lignes et 10 Mo par conteneur. La réponse dit quand la lecture est partielle.
- Avant d'activer les access logs de Traefik : genshin-mcp a encore son secret dans l'URL. Il est masqué ici, mais il serait
  écrit en clair sur le serveur.

## Développement

```
npm install
AUTH=off npm run dev    # sans connexion, écoute seulement sur 127.0.0.1
npm test
npx @modelcontextprotocol/inspector    # URL : http://localhost:3000/mcp
```
