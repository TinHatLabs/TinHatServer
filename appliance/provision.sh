#!/bin/bash
# provision.sh — turn a fresh Debian 13 cloud VM into the Tin Hat Server appliance.
# Runs as root inside the build VM, with internet. Input: /root/payload/{rootfs/, web/, VERSION}.
# Safe to run again (the dev loop re-runs it after changes).
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
P=/root/payload
step() { echo; echo "== $*"; }

step "packages"
apt-get update -q
apt-get -y -q -o Dpkg::Options::=--force-confold full-upgrade
apt-get -y -q -o Dpkg::Options::=--force-confold install --no-install-recommends \
  docker.io docker-cli docker-compose python3 python3-aiohttp avahi-daemon systemd-resolved qemu-guest-agent \
  avahi-utils unattended-upgrades cloud-guest-utils ca-certificates curl jq iproute2 less e2fsprogs minisign \
  restic cifs-utils exfatprogs nftables wireguard-tools
# nftables only for the `nft` command (command-line access's firewall table); its own service stays off: its
# default ruleset starts with `flush ruleset`, which would wipe Docker's rules. wireguard-tools: the Tin Hat relay's
# tunnel (relay.py) uses `wg show` for its health; systemd-networkd does the rest.
docker compose version

step "files"
cp -a "$P/rootfs/." /
chmod 0755 /usr/local/sbin/tinhat /usr/local/sbin/tinhat-growroot /usr/local/sbin/tinhat-avahi-ifaces
# Replace the contents, never the directory: Caddy's bind mount holds on to the directory itself.
install -d -m 0755 /opt/tinhat/web
find /opt/tinhat/web -mindepth 1 -delete
cp -a "$P/web/." /opt/tinhat/web/
install -m 0644 "$P/VERSION" /opt/tinhat/VERSION
install -d -m 0700 /var/lib/tinhat
find /opt/tinhat -name __pycache__ -prune -exec rm -rf {} +

step "the pinned aiohttp (manager/wheels → /opt/tinhat/venv)"
# Debian's python3-aiohttp (above) stays as the fallback (tinhat/pyenv.py). The image's own venv must pass its whole
# check here, compiled parts included, or there is no image.
(cd /opt/tinhat/manager && python3 -m tinhat pyenv build --strict)

step "container images (baked in, so first boot needs no internet)"
# Restart, not just start: apt already started Docker, before rootfs brought /etc/docker/daemon.json (its networks
# move to 198.18.0.0/15, away from home networks, and LiveKit leaves that range out of its call addresses).
systemctl enable docker
systemctl restart docker
# build.sh REUSE_IMAGES_FROM: an earlier release's exact image instead of a new build (same id: servers on that release
# already have it). Prints the loaded reference, or nothing when there's no tarball for NAME.
load_reused() {
  [ -f "$P/reuse/tinhat-$1.tar.gz" ] || return 0
  local ref id arch got
  ref=$(docker load -q -i "$P/reuse/tinhat-$1.tar.gz" | sed -n 's/^Loaded image: //p' | head -1)
  id=$(cat "$P/reuse/tinhat-$1.id") arch=$(dpkg --print-architecture)
  got=$(docker image inspect -f '{{.Id}} {{.Architecture}}' "$ref" 2>/dev/null) || got=""
  # the very image that release shipped, for this processor (its id begins with what the file's name says)
  case "$id" in [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
    *) echo "reused tinhat-$1: no image id in its name" >&2; exit 1 ;; esac
  case "$got" in
    "sha256:$id"*" $arch") echo "$ref" ;;
    *) echo "reused tinhat-$1: loaded '$ref' = '$got', expected sha256:$id… $arch" >&2; exit 1 ;;
  esac
}
# Our own Caddy (stock + DNS modules) is built here; everything else is pulled at its pinned tag.
CADDY_REF=$(load_reused caddy)
if [ -n "$CADDY_REF" ]; then
  [ "$CADDY_REF" = tinhat/caddy:2.10.2-dns ] || docker tag "$CADDY_REF" tinhat/caddy:2.10.2-dns
  echo "caddy: reused $CADDY_REF ($(docker image inspect -f '{{.Id}}' tinhat/caddy:2.10.2-dns))"
else
  docker build -q -t tinhat/caddy:2.10.2-dns /opt/tinhat/build/caddy
fi
# the module list read whole first: `docker run … | grep -q` under pipefail failed at random (grep stops at the first
# match, docker's next write gets a broken pipe, the pipeline counts as failed: "caddy is missing" for a module it has)
CADDY_MODULES=$(docker run --rm tinhat/caddy:2.10.2-dns caddy list-modules)
for m in acmedns cloudflare porkbun desec duckdns; do
  grep -q "^dns.providers.$m\$" <<<"$CADDY_MODULES" || { echo "caddy is missing dns.providers.$m" >&2; exit 1; }
done
docker image rm -f caddy:2.10.2-builder >/dev/null 2>&1 || true
# Synapse: the stock image + upstream security fixes (build/synapse/: the to-device sender check, backports/, the
# Pillow / msgpack pins), built here like Caddy.
SYNAPSE_REF=$(load_reused synapse)
if [ -n "$SYNAPSE_REF" ]; then
  [ "$SYNAPSE_REF" = tinhat/synapse:v1.145.0-th5 ] || docker tag "$SYNAPSE_REF" tinhat/synapse:v1.145.0-th5
  echo "synapse: reused $SYNAPSE_REF ($(docker image inspect -f '{{.Id}}' tinhat/synapse:v1.145.0-th5))"
else
  docker build -q -t tinhat/synapse:v1.145.0-th5 /opt/tinhat/build/synapse
  docker image rm -f matrixdotorg/synapse@sha256:9e33e40f6e69ac7dbac331a5fa29f39b7a4f8b7765476c76fe22055014dcccb1 >/dev/null 2>&1 || true  # only the build's base: servers never run it
fi
# the fixes must be in the image's own Synapse (a reused image too)
docker run --rm -i --entrypoint python tinhat/synapse:v1.145.0-th5 - < /opt/tinhat/build/synapse/check_todevice_fix.py
docker run --rm -i --entrypoint python tinhat/synapse:v1.145.0-th5 - < /opt/tinhat/build/synapse/check_backports.py
# The Tin Hat API (api/ in the repository: the soundboard, GIFs, presence, push, game servers, the games catalogue).
API_TAG="tinhat/api:$(cat "$P/VERSION")"
API_REF=$(load_reused api)
if [ -n "$API_REF" ]; then
  docker tag "$API_REF" "$API_TAG"
  [ "$API_REF" = "$API_TAG" ] || docker image rm "$API_REF" >/dev/null  # the old tag only: the image stays as $API_TAG
  echo "api: reused $API_REF as $API_TAG ($(docker image inspect -f '{{.Id}}' "$API_TAG"))"
else
  docker build -q -t "$API_TAG" /opt/tinhat/build/api
fi
docker run --rm "$API_TAG" node -e 'import("express").then(() => console.log("api image: express ok"))'
docker run --rm "$API_TAG" python3 -c 'import urllib.request; print("api image: python ok")'
docker run --rm "$API_TAG" ffmpeg -version | head -1
docker image rm -f node:22-bookworm-slim >/dev/null 2>&1 || true  # only the build's base: servers never run it
docker builder prune -af >/dev/null 2>&1 || true
# Every other image by its pinned digest (image-pins.txt), never by what its tag points at today; no pin = no build.
pin() { awk -v r="$1" '$1 == r {print $2}' "$P/image-pins.txt"; }
for img in $(awk '$1 == "image:" {print $2}' /opt/tinhat/compose.yaml); do
  case "$img" in tinhat/*) continue ;; esac
  d=$(pin "$img"); case "$d" in sha256:????????????????????????????????????????????????????????????????) ;;
    *) echo "image-pins.txt has no digest for $img: refusing to pull it by its tag" >&2; exit 1 ;; esac
  docker pull -q "${img%:*}@$d" || { echo "couldn't pull ${img%:*}@$d" >&2; exit 1; }
  docker tag "${img%:*}@$d" "$img" || { echo "couldn't tag $img" >&2; exit 1; }
done
docker image rm -f caddy:2.10.2 >/dev/null 2>&1 || true  # only the build's base: servers never run it
docker image prune -f >/dev/null
# The lock lists exactly what compose.yaml runs (servers on their own machines download every line of it).
{ for img in $(awk '$1 == "image:" {print $2}' /opt/tinhat/compose.yaml); do
    case "$img" in tinhat/*) continue ;; esac
    d=$(pin "$img"); docker image inspect -f '{{join .RepoDigests " "}}' "$img" | tr ' ' '\n' | grep -qxF "${img%:*}@$d" ||
      { echo "$img isn't the pinned $d" >&2; exit 1; }
    echo "$img $d"
  done
  echo "tinhat/caddy:2.10.2-dns $(docker image inspect -f '{{.Id}}' tinhat/caddy:2.10.2-dns) ($(docker run --rm tinhat/caddy:2.10.2-dns caddy version | cut -d' ' -f1), caddy-dns: acmedns v0.7.0 cloudflare v0.2.4 porkbun v0.3.1 desec v1.1.0 duckdns v0.5.0)"
  echo "$API_TAG $(docker image inspect -f '{{.Id}}' "$API_TAG") (the Tin Hat API, node 22)"
  echo "tinhat/synapse:v1.145.0-th5 $(docker image inspect -f '{{.Id}}' tinhat/synapse:v1.145.0-th5) (matrixdotorg/synapse:v1.145.0 + upstream security fixes from 1.152.1 and 1.157.2, size and rate limits on push rules, frozen m.mentions, frozen power levels, /sync's stable state_after name, pillow 13.0.0, msgpack 1.2.4)"; } \
  | sort > /opt/tinhat/images.lock
cat /opt/tinhat/images.lock

step "services"
# The console shows the setup code; keep systemd's SSH-over-vsock generator from printing warnings on it.
mkdir -p /etc/systemd/system-generators
ln -sfn /dev/null /etc/systemd/system-generators/systemd-ssh-generator
sysctl -q -p /etc/sysctl.d/90-tinhat.conf || true
systemctl daemon-reload
systemctl enable tinhat-manager tinhat-growroot avahi-daemon qemu-guest-agent unattended-upgrades
systemctl disable --now nftables.service >/dev/null 2>&1 || true  # never: its config flushes Docker's rules
# The agent normally starts at boot (when its virtio port appears); start it now so build.sh can seal through it.
systemctl start qemu-guest-agent || true
hostnamectl set-hostname tinhat
if grep -q '^127\.0\.1\.1' /etc/hosts; then sed -i -E 's/^127\.0\.1\.1.*/127.0.1.1\ttinhat/' /etc/hosts; else sed -i '1a 127.0.1.1\ttinhat' /etc/hosts; fi
systemctl restart avahi-daemon
systemctl restart tinhat-manager
sleep 3
systemctl --no-pager --lines=5 status tinhat-manager | head -12
echo "provisioned: Tin Hat Server $(cat /opt/tinhat/VERSION)"
