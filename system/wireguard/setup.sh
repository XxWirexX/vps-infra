#!/usr/bin/env bash
# Installe WireGuard sur le serveur (Debian) et démarre l'interface wg0.
# À lancer une fois, en root :  sudo ./setup.sh
# Relançable sans risque : ne touche pas à une config qui existe déjà.
set -euo pipefail

if [[ $EUID -ne 0 ]]; then
  echo "À lancer en root : sudo $0" >&2
  exit 1
fi

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF=/etc/wireguard/wg0.conf

echo "▶ Installation des paquets"
apt-get update -qq
apt-get install -y -qq wireguard-tools qrencode iptables

# Interface par laquelle le serveur sort sur Internet (eth0, ens3...). Les règles du pare-feu en ont besoin.
PUBLIC_IFACE="$(ip -4 route show default | awk '{for (i=1;i<NF;i++) if ($i=="dev") {print $(i+1); exit}}')"
if [[ -z "$PUBLIC_IFACE" ]]; then
  echo "Interface publique introuvable (ip route show default est vide)." >&2
  exit 1
fi
echo "▶ Interface publique : $PUBLIC_IFACE"

if [[ -f "$CONF" ]]; then
  echo "▶ $CONF existe déjà : je n'y touche pas."
else
  echo "▶ Création de $CONF"
  umask 077
  mkdir -p /etc/wireguard
  SERVER_KEY="$(wg genkey)"
  sed -e "s|__SERVER_PRIVATE_KEY__|$SERVER_KEY|" \
      -e "s|__PUBLIC_IFACE__|$PUBLIC_IFACE|g" \
      "$HERE/wg0.conf.example" > "$CONF"
  chmod 600 "$CONF"
fi

echo "▶ Routage IPv4 activé"
echo "net.ipv4.ip_forward=1" > /etc/sysctl.d/99-wireguard.conf
sysctl -q --system

# Pare-feu : seulement si ufw est actif. Sinon, voir le README (pare-feu OVH éventuel).
if command -v ufw >/dev/null && ufw status | grep -q "Status: active"; then
  echo "▶ ufw actif : ouverture de 51820/udp"
  ufw allow 51820/udp
fi

echo "▶ Démarrage de wg0"
systemctl enable --now wg-quick@wg0
wg show wg0

echo
echo "✔ WireGuard est prêt. Ajoute un appareil avec : sudo ./add-peer.sh <nom>"
echo "  N'oublie pas d'ouvrir 51820/udp côté OVH si tu y as un pare-feu."
