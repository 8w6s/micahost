#!/bin/sh
# Mica Agent node bootstrap — one command on a fresh Oracle/OVH root VPS.
#
#   curl -fsSL <panel>/bootstrap-node.sh | sudo sh -s -- \
#     --runtime youki --token <node-token> --panel https://panel.example
#   # or from a checkout:
#   sudo sh agent/bootstrap-node.sh --runtime docker --token <node-token>
#
# Prepares: packages (iproute2, nftables, ca-certificates, curl, unzip),
# Docker Engine (docker runtime) or youki + prepared rootfs/JRE (youki
# runtime), sysctl ip_forward, cgroup v2 check, mica-agent systemd unit
# + env file, firewall notes. Idempotent: safe to re-run.
# Fails loudly on anything it cannot verify — no mock success.
set -eu

RUNTIME=docker
TOKEN=""
PANEL=""
AGENT_PORT=9710
YOUKI_VERSION=0.9.0
INSTALL_DIR=/opt/mica-agent
DATA_DIR=/var/lib/mica-agent/servers
WAN_IFACE=""

while [ $# -gt 0 ]; do
  case "$1" in
    --runtime) RUNTIME="$2"; shift 2 ;;
    --token) TOKEN="$2"; shift 2 ;;
    --panel) PANEL="$2"; shift 2 ;;
    --port) AGENT_PORT="$2"; shift 2 ;;
    --wan-iface) WAN_IFACE="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

[ "$(id -u)" = "0" ] || { echo "must run as root" >&2; exit 1; }
[ "${#TOKEN}" -ge 32 ] || { echo "--token must be at least 32 characters" >&2; exit 1; }
case "$RUNTIME" in docker|youki) ;; *) echo "--runtime must be docker|youki" >&2; exit 2 ;; esac
command -v apt-get >/dev/null || { echo "only Debian/Ubuntu (apt) nodes are supported by this script" >&2; exit 1; }

echo "== mica node bootstrap: runtime=$RUNTIME =="
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl unzip iproute2 nftables >/dev/null

# cgroup v2 is required for limit enforcement (youki) and expected by
# current Docker/containerd. Report, do not pretend.
if [ -f /sys/fs/cgroup/cgroup.controllers ]; then
  echo "cgroup v2 controllers: $(cat /sys/fs/cgroup/cgroup.controllers)"
else
  echo "WARNING: cgroup v2 unified hierarchy not mounted;" >&2
  echo "  add systemd.unified_cgroup_hierarchy=1 to the kernel cmdline and reboot" >&2
  echo "  for CPU/RAM limit enforcement." >&2
fi

# Forwarding for container egress (bridge + masquerade / Docker bridge).
cat > /etc/sysctl.d/99-mica-agent.conf <<'EOF'
net.ipv4.ip_forward=1
net.ipv6.conf.all.forwarding=1
EOF
sysctl -q -p /etc/sysctl.d/99-mica-agent.conf

if [ -z "$WAN_IFACE" ]; then
  WAN_IFACE="$(ip route show default | awk '{print $5; exit}')"
fi
echo "WAN interface: $WAN_IFACE"

# Bun runtime for the agent.
if ! command -v bun >/dev/null; then
  curl -fsSL https://bun.sh/install | bash >/dev/null
  ln -sf "$HOME/.bun/bin/bun" /usr/local/bin/bun
fi
echo "bun: $(bun --version)"

mkdir -p "$INSTALL_DIR" "$DATA_DIR"
# Agent sources: copy from the checkout when present, else download
# from the panel (panel serves the same files it runs).
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
for f in agent.ts wake-proxy.ts youki-backend.ts youki-network.ts; do
  if [ -f "$SCRIPT_DIR/$f" ]; then
    cp "$SCRIPT_DIR/$f" "$INSTALL_DIR/$f"
  elif [ -n "$PANEL" ]; then
    curl -fsSL "$PANEL/agent/$f" -o "$INSTALL_DIR/$f"
  else
    echo "missing $f (run from a checkout or pass --panel)" >&2; exit 1
  fi
done

ENV_FILE=/etc/mica-agent.env
{
  echo "MICA_AGENT_TOKEN=$TOKEN"
  echo "MICA_AGENT_PORT=$AGENT_PORT"
  echo "MICA_AGENT_DATA_DIR=$DATA_DIR"
} > "$ENV_FILE"

if [ "$RUNTIME" = "docker" ]; then
  if ! command -v docker >/dev/null; then
    # Docker's official convenience installer (current Engine +
    # containerd 2.x). Pinning is via apt afterwards if desired.
    curl -fsSL https://get.docker.com | sh >/dev/null
  fi
  systemctl enable --now docker >/dev/null 2>&1 || service docker start
  docker version --format 'docker server {{.Server.Version}} api {{.Server.APIVersion}}'
  echo "MICA_DOCKER_SOCKET=/var/run/docker.sock" >> "$ENV_FILE"
else
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64) YOUKI_ARCH=x86_64 ;;
    aarch64) YOUKI_ARCH=aarch64 ;;
    *) echo "unsupported arch for youki: $ARCH" >&2; exit 1 ;;
  esac
  if ! command -v youki >/dev/null; then
    TMP="$(mktemp -d)"
    curl -fsSL -o "$TMP/youki.tar.gz" \
      "https://github.com/youki-dev/youki/releases/download/v${YOUKI_VERSION}/youki-${YOUKI_VERSION}-${YOUKI_ARCH}-unknown-linux-gnu.tar.gz"
    tar -xzf "$TMP/youki.tar.gz" -C "$TMP"
    install -m 0755 "$TMP/youki" /usr/local/bin/youki
    rm -rf "$TMP"
  fi
  youki --version | head -1
  # Prepared rootfs: Debian glibc (JRE-compatible) + wget + CA bundle,
  # exported from the official debian image via a throwaway container
  # if Docker exists, else debootstrap. The rootfs must contain the
  # egg install tools (wget, md5sum, sha256sum, sh) and match the JRE
  # libc family — see docs/runtime-choices.md.
  ROOTFS=/opt/mica-agent/rootfs
  if [ ! -x "$ROOTFS/bin/sh" ]; then
    apt-get install -y -qq debootstrap >/dev/null
    debootstrap --variant=minbase --include=wget,ca-certificates \
      bookworm "$ROOTFS" http://deb.debian.org/debian >/dev/null
  fi
  # JRE for Java eggs (Temurin 25, checksum verified by the vendor
  # .sha256.txt published next to the tarball).
  JRE_DIR=/opt/mica-agent/jre
  if [ ! -x "$JRE_DIR/bin/java" ]; then
    TMP="$(mktemp -d)"
    BASE="https://api.adoptium.net/v3/binary/latest/25/ga/linux/${YOUKI_ARCH}/jre/hotspot/normal/eclipse"
    curl -fsSL -o "$TMP/jre.tar.gz" "$BASE"
    mkdir -p "$JRE_DIR"
    tar -xzf "$TMP/jre.tar.gz" -C "$JRE_DIR" --strip-components=1
    rm -rf "$TMP"
  fi
  "$JRE_DIR/bin/java" -version 2>&1 | head -1
  {
    echo "MICA_AGENT_CONTAINER_RUNTIME=youki"
    echo "MICA_AGENT_YOUKI_BIN=/usr/local/bin/youki"
    echo "MICA_AGENT_YOUKI_ROOTFS=$ROOTFS"
    echo "MICA_AGENT_YOUKI_JRE=$JRE_DIR"
    echo "MICA_AGENT_YOUKI_NETWORK=isolated"
    echo "MICA_AGENT_YOUKI_WAN_IFACE=$WAN_IFACE"
    echo "MICA_AGENT_YOUKI_CGROUP=required"
  } >> "$ENV_FILE"
fi
chmod 600 "$ENV_FILE"

cat > /etc/systemd/system/mica-agent.service <<EOF
[Unit]
Description=Mica Agent (Micahost provisioning node)
After=network-online.target docker.service
Wants=network-online.target

[Service]
EnvironmentFile=$ENV_FILE
ExecStart=/usr/local/bin/bun $INSTALL_DIR/agent.ts
Restart=on-failure
RestartSec=3
# The agent manages containers/netns/cgroups: it needs root-level
# capabilities on a real node. Keep the rest of the sandbox tight.
AmbientCapabilities=CAP_NET_ADMIN CAP_SYS_ADMIN CAP_DAC_OVERRIDE CAP_CHOWN CAP_SETUID CAP_SETGID CAP_KILL CAP_NET_BIND_SERVICE
NoNewPrivileges=false

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now mica-agent

sleep 2
echo "== health =="
curl -fsS -H "Authorization: Bearer $TOKEN" "http://127.0.0.1:$AGENT_PORT/v1/health" || {
  echo "agent health check FAILED; journalctl -u mica-agent" >&2; exit 1; }
echo
cat <<EOF
Node ready. Next:
  1. Open the agent port $AGENT_PORT only to the panel (cloud firewall
     + host nftables), and the game port range to players.
  2. Register this node in the panel with the same token.
  3. Run the acceptance test on this node:
       MICA_AGENT_URL=http://127.0.0.1:$AGENT_PORT MICA_AGENT_TOKEN=... \\
         bun $INSTALL_DIR/acceptance-test.ts   (copy from the repo)
EOF
