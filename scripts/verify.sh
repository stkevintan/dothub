#!/usr/bin/env bash
# Validate rendered configs with the real clients: scripts/verify.sh DIR
# Downloads pinned sing-box and mihomo (Linux amd64) into .cache/ on first use.
set -euo pipefail
dir="${1:?usage: verify.sh DIR}"
SING_BOX_VERSION="${SING_BOX_VERSION:-1.14.6}"
MIHOMO_VERSION="${MIHOMO_VERSION:-1.19.34}"
cache=".cache/bin"
mkdir -p "$cache"

if [ ! -x "$cache/sing-box" ]; then
  curl -fsSL "https://github.com/SagerNet/sing-box/releases/download/v${SING_BOX_VERSION}/sing-box-${SING_BOX_VERSION}-linux-amd64.tar.gz" \
    | tar -xz -C "$cache" --strip-components=1 "sing-box-${SING_BOX_VERSION}-linux-amd64/sing-box"
fi
if [ ! -x "$cache/mihomo" ]; then
  curl -fsSL "https://github.com/MetaCubeX/mihomo/releases/download/v${MIHOMO_VERSION}/mihomo-linux-amd64-v${MIHOMO_VERSION}.gz" \
    | gunzip > "$cache/mihomo"
  chmod +x "$cache/mihomo"
fi

"$cache/sing-box" check -c "$dir/singbox.json"
echo "sing-box: ok"
home="$(mktemp -d)"
"$cache/mihomo" -t -d "$home" -f "$dir/mihomo.yaml" >"$home/log" 2>&1 || { grep -v 'level=info' "$home/log"; exit 1; }
rm -rf "$home"
echo "mihomo: ok"
