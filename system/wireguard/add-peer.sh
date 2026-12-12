#!/usr/bin/env bash
# Ajoute un appareil (téléphone, PC...) au VPN et affiche sa config, avec un QR code à scanner
# dans l'appli WireGuard.
#
#   sudo WG_ENDPOINT=vpn.exemple.xyz:51820 ./add-peer.sh telephone-kylian
#
# WG_ENDPOINT : adresse publique du serveur, avec le port. Une IP, ou un nom DNS qui ne passe PAS
# par le proxy de Cloudflare (WireGuard est de l'UDP, un proxy HTTP ne le transporte pas).
#
# La clé privée de l'appareil n'est affichée qu'une fois et n'est pas gardée sur le serveur.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "À lancer en root : sudo WG_ENDPOINT=... $0 <nom>" >&2
  exit 1
fi

NAME="${1:-}"
if [[ ! "$NAME" =~ ^[a-z0-9]([a-z0-9-]{0,30}[a-z0-9])?$ ]]; then
  echo "Nom invalide : '$NAME' (minuscules, chiffres et tirets)." >&2
  exit 2
fi
if [[ -z "${WG_ENDPOINT:-}" ]]; then
  echo "WG_ENDPOINT manquant (ex. WG_ENDPOINT=1.2.3.4:51820)." >&2
  exit 2
fi

CONF=/etc/wireguard/wg0.conf
if [[ ! -f "$CONF" ]]; then
  echo "$CONF introuvable : lance d'abord setup.sh." >&2
  exit 1
fi
if grep -q "^# peer: $NAME\$" "$CONF"; then
  echo "L'appareil '$NAME' existe déjà dans $CONF." >&2
  exit 1
fi

# Première adresse libre de 10.8.0.2 à 10.8.0.254
USED="$(grep -oE '10\.8\.0\.[0-9]+/32' "$CONF" | cut -d/ -f1 || true)"
IP=""
for n in $(seq 2 254); do
  if ! grep -qx "10.8.0.$n" <<<"$USED"; then IP="10.8.0.$n"; break; fi
done
if [[ -z "$IP" ]]; then
  echo "Plus d'adresse libre dans 10.8.0.0/24." >&2
  exit 1
fi

umask 077
PEER_PRIVATE="$(wg genkey)"
PEER_PUBLIC="$(wg pubkey <<<"$PEER_PRIVATE")"
PRESHARED="$(wg genpsk)"
SERVER_PUBLIC="$(wg pubkey < <(awk '/^PrivateKey/ {print $3}' "$CONF"))"

# 1. Dans le fichier, pour que l'appareil survive à un redémarrage
cat >> "$CONF" <<EOF

# peer: $NAME
[Peer]
PublicKey = $PEER_PUBLIC
PresharedKey = $PRESHARED
AllowedIPs = $IP/32
EOF

# 2. Sur l'interface qui tourne, sans la couper
if ip link show wg0 >/dev/null 2>&1; then
  wg set wg0 peer "$PEER_PUBLIC" preshared-key <(echo "$PRESHARED") allowed-ips "$IP/32"
fi

CLIENT_CONF="[Interface]
PrivateKey = $PEER_PRIVATE
Address = $IP/32
DNS = 1.1.1.1

[Peer]
PublicKey = $SERVER_PUBLIC
PresharedKey = $PRESHARED
Endpoint = $WG_ENDPOINT
# Tout le trafic passe par le serveur. ::/0 : l'IPv6 est envoyée au serveur, qui ne la route pas, donc le jeu
# retombe en IPv4 au lieu de contourner le VPN (et la capture) par l'IPv6 du téléphone.
AllowedIPs = 0.0.0.0/0, ::/0
PersistentKeepalive = 25"

echo "✔ Appareil '$NAME' ajouté ($IP)."
echo
echo "----- Config à importer dans l'appli WireGuard (clé privée : à ne montrer à personne) -----"
echo "$CLIENT_CONF"
echo "-------------------------------------------------------------------------------------------"
if command -v qrencode >/dev/null; then
  echo
  qrencode -t ansiutf8 <<<"$CLIENT_CONF"
fi
