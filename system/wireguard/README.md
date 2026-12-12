# WireGuard

VPN sur le serveur, pour faire passer le trafic d'un appareil (le téléphone) par le VPS. Premier usage :
capturer le trafic de Genshin sur mobile (projet `genshin-mcp`, `docs/extraction-donnees.md`, étapes 5 à 7).
Utile aussi pour accéder depuis le téléphone à ce qui n'est pas public.

## Exception à la règle des ports

Le README de la racine dit que seul Traefik publie des ports. WireGuard en a besoin d'un : **51820/udp**, ouvert sur
l'hôte. C'est la seule exception. WireGuard tourne directement sur l'hôte (paquet Debian + `wg-quick@wg0`), pas dans
Docker : ça évite un conteneur privilégié, et on peut lancer `tcpdump -i wg0` sur le serveur.

## Installation (une fois)

Sur le serveur :

```
cd ~/infra/system/wireguard
sudo ./setup.sh
```

Il installe les paquets, génère la clé du serveur dans `/etc/wireguard/wg0.conf` (jamais dans le repo), active le
routage IPv4 et démarre `wg0`. Relançable sans risque.

À faire à la main, hors du serveur :
- **OVH** : si le VPS a un pare-feu côté OVH, ouvrir 51820/udp. `setup.sh` s'en charge pour `ufw` seulement.
- **Adresse** : un nom DNS pointant vers le serveur **sans proxy** (nuage gris sur Cloudflare), ou l'IP du serveur.

## Ajouter un appareil

```
sudo WG_ENDPOINT=<ip-ou-nom>:51820 ./add-peer.sh telephone-kylian
```

Il affiche la config et un QR code : dans l'appli WireGuard du téléphone, « Ajouter un tunnel » puis « Scanner un QR
code ». La clé privée de l'appareil n'est affichée qu'une fois et n'est pas gardée sur le serveur.

Retirer un appareil : supprimer son bloc `# peer: <nom>` de `/etc/wireguard/wg0.conf`, puis
`sudo wg syncconf wg0 <(wg-quick strip wg0)`.

## Ce que le VPN autorise

- Les appareils sortent sur Internet **par le serveur** (NAT), et seulement ça : pas d'accès aux réseaux Docker ni aux
  autres appareils du VPN, parce que le routage n'est ouvert que vers l'interface publique.
- Tout le trafic de l'appareil passe par le serveur (`AllowedIPs = 0.0.0.0/0, ::/0`). L'IPv6 est envoyée au serveur, qui
  ne la route pas : le jeu retombe en IPv4 au lieu de contourner le VPN.
- Latence en plus en jeu (détour par le VPS) et batterie : à mesurer. Le VPN se coupe depuis l'appli.

## Vérifier que ça marche

```
sudo wg show                     # "latest handshake" récent pour l'appareil
sudo tcpdump -ni wg0 -c 20       # du trafic quand le téléphone navigue
```

Depuis le téléphone, une page « quelle est mon IP » doit afficher celle du serveur.

## Capture de Genshin

Le script de capture et le décodeur vivent dans `genshin-mcp` (propres au jeu). Ici, seulement le tunnel. Sur `wg0`, les
paquets sont de l'IP brute sans en-tête Ethernet : le décodeur `pcap-to-good` sait les lire.
