# Infra wireredblue.xyz

VPS OVH, Debian 13, Docker.

## Règles
- Seul Traefik publie des ports web (80/443). Seule exception : WireGuard, directement sur l'hôte (51820/udp), voir `system/wireguard/`.
- Tous les services passent par le réseau Docker `proxy`.
- Les secrets vont dans des `.env` (jamais commités), avec un `.env.example` à côté.
