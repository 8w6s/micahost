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
# Supply-chain pins: exact version + sha256 per arch, taken from the
# upstream release metadata (GitHub release asset digests for
# Bun/youki, Adoptium API checksums for Temurin). Every download is
# verified and the bootstrap fails on mismatch — never pipe-to-shell
# a floating "latest" installer. Bump version+hashes together.
BUN_VERSION=1.4.5
BUN_SHA256_X64=94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb
BUN_SHA256_X64_BASELINE=dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463
BUN_SHA256_AARCH64=18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84
YOUKI_SHA256_X86_64=d099337039c38fc1031fcc1a42bbc2b8a6f40de3e718e99860c3bce4226f2782
YOUKI_SHA256_AARCH64=419ae17df0ee2139846ccc7fda9f3a84748c1277bc7ebb95d7e07e9a2c3535ac
JRE_VERSION=25.0.5.1+2
JRE_SHA256_X64=2edef9e4f81ec5ee426d023336d4cfbd7b4644e99884e7a73a6a867b70b17acf
JRE_SHA256_AARCH64=c6161dcfb365024fbfbcda265343d562d6f821c78dd8e7aeaeaf294893f6ff8b
DOCKER_GPG_FINGERPRINT="9DC8 5822 9FC7 DD38 854A  E2D8 8D81 803C 0EBF CD88"

verify_sha256() {
  # $1 = file, $2 = expected hex, $3 = label
  echo "$2  $1" | sha256sum -c - >/dev/null 2>&1 || {
    echo "sha256 mismatch for $3 (expected $2); refusing to install" >&2; exit 1; }
  echo "sha256 ok: $3"
}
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
# Bughunt19: validate everything that lands in the env file / systemd
# unit / nft rules - a newline or metacharacter here is injection.
case "$AGENT_PORT" in *[!0-9]*|'') echo "--port must be numeric" >&2; exit 2 ;; esac
[ "$AGENT_PORT" -ge 1024 ] && [ "$AGENT_PORT" -le 65535 ] || { echo "--port must be 1024-65535" >&2; exit 2; }
case "$TOKEN" in *[!A-Za-z0-9._~+/=-]*) echo "--token has invalid characters" >&2; exit 2 ;; esac
case "$WAN_IFACE" in *[!A-Za-z0-9_.-]*) echo "--wan-iface has invalid characters" >&2; exit 2 ;; esac
# Round7: --panel is an origin, not an arbitrary URL: userinfo, path,
# query or fragment here would redirect the root agent-code download
# (https://panel@evil, https://panel/agent/../../…) or smuggle
# curl options. Host[:port] with optional trailing slash only.
if [ -n "$PANEL" ]; then
  printf '%s' "$PANEL" | grep -Eq '^https://[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?/?$' || {
    echo "--panel must be an https origin like https://panel.example (agent code is downloaded from it and run as root)" >&2; exit 2; }
  PANEL="${PANEL%/}"
fi
[ "${#TOKEN}" -ge 32 ] || { echo "--token must be at least 32 characters" >&2; exit 1; }
case "$RUNTIME" in docker|youki) ;; *) echo "--runtime must be docker|youki" >&2; exit 2 ;; esac
command -v apt-get >/dev/null || { echo "only Debian/Ubuntu (apt) nodes are supported by this script" >&2; exit 1; }

echo "== mica node bootstrap: runtime=$RUNTIME =="
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq ca-certificates curl unzip iproute2 nftables gnupg >/dev/null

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
# Derived value lands in the env file too: same validation as the arg.
case "$WAN_IFACE" in ''|*[!A-Za-z0-9_.-]*) echo "could not determine a valid WAN interface" >&2; exit 1 ;; esac
echo "WAN interface: $WAN_IFACE"

# Bun runtime for the agent: pinned release zip, sha256-verified.
if [ "$(bun --version 2>/dev/null || true)" != "$BUN_VERSION" ]; then
  case "$(uname -m)" in
    x86_64)
      if grep -qw avx2 /proc/cpuinfo 2>/dev/null; then
        BUN_ASSET=bun-linux-x64.zip; BUN_SHA256=$BUN_SHA256_X64
      else
        BUN_ASSET=bun-linux-x64-baseline.zip; BUN_SHA256=$BUN_SHA256_X64_BASELINE
      fi ;;
    aarch64) BUN_ASSET=bun-linux-aarch64.zip; BUN_SHA256=$BUN_SHA256_AARCH64 ;;
    *) echo "unsupported arch for Bun: $(uname -m)" >&2; exit 1 ;;
  esac
  TMP="$(mktemp -d)"
  curl -fsSL -o "$TMP/$BUN_ASSET" \
    "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/$BUN_ASSET"
  verify_sha256 "$TMP/$BUN_ASSET" "$BUN_SHA256" "Bun $BUN_VERSION $BUN_ASSET"
  unzip -q "$TMP/$BUN_ASSET" -d "$TMP"
  install -m 0755 "$TMP"/bun-linux-*/bun /usr/local/bin/bun
  rm -rf "$TMP"
fi
echo "bun: $(bun --version)"

mkdir -p "$INSTALL_DIR" "$DATA_DIR"
# Agent sources: copy from the checkout when present, else download
# from the panel (panel serves the same files it runs).
# Round7: only a real checkout counts as a local source. When piped
# (curl … | sudo sh) $0 is "sh" and dirname is ".", so the caller's
# CWD must never supply root agent code instead of the panel copy.
SCRIPT_DIR=""
case "$0" in
  */bootstrap-node.sh|bootstrap-node.sh)
    SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)" ;;
esac
if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/agent.ts" ] && [ ! -L "$SCRIPT_DIR/agent.ts" ]; then
  for f in agent.ts wake-proxy.ts youki-backend.ts youki-network.ts; do
    cp "$SCRIPT_DIR/$f" "$INSTALL_DIR/$f"
  done
elif [ -n "$PANEL" ]; then
  # Panel serves the same files + a generated sha256 manifest
  # (src/pages/agent/[file].ts); verify before anything runs as root.
  TMP="$(mktemp -d)"
  curl -fsSL "$PANEL/agent/manifest.sha256" -o "$TMP/manifest.sha256"
  for f in agent.ts wake-proxy.ts youki-backend.ts youki-network.ts; do
    curl -fsSL "$PANEL/agent/$f" -o "$TMP/$f"
  done
  (cd "$TMP" && grep -E '  (agent|wake-proxy|youki-backend|youki-network)\.ts$' manifest.sha256 | sha256sum -c -) || {
    echo "agent file sha256 verification failed against panel manifest" >&2; exit 1; }
  for f in agent.ts wake-proxy.ts youki-backend.ts youki-network.ts; do
    cp "$TMP/$f" "$INSTALL_DIR/$f"
  done
  rm -rf "$TMP"
else
  echo "missing agent files (run from a checkout or pass --panel)" >&2; exit 1
fi

ENV_FILE=/etc/mica-agent.env
# Bughunt19: create the token file 600 from the first byte (it used to
# be world-readable until a chmod many minutes later; a failed install
# left it 644 forever). Agent binds loopback only: put an HTTPS reverse
# proxy (Caddy) in front, per docs/deploy.md.
( umask 077; : > "$ENV_FILE" )
chmod 600 "$ENV_FILE"
{
echo "MICA_AGENT_HOST=127.0.0.1"
  echo "MICA_AGENT_TOKEN=$TOKEN"
  echo "MICA_AGENT_PORT=$AGENT_PORT"
  echo "MICA_AGENT_DATA_DIR=$DATA_DIR"
echo "MICA_AGENT_SOLD_SERVICES=1"
} > "$ENV_FILE"

if [ "$RUNTIME" = "docker" ]; then
  if ! command -v docker >/dev/null; then
    # Docker Engine from the official signed apt repository (no
    # pipe-to-shell convenience installer): keyring + fingerprint
    # check, then apt verifies package signatures itself.
    . /etc/os-release
    case "$ID" in debian|ubuntu) ;; *) echo "unsupported distro for Docker apt repo: $ID" >&2; exit 1 ;; esac
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    FPR="$(gpg --show-keys --with-fingerprint --with-colons /etc/apt/keyrings/docker.asc | awk -F: '/^fpr:/{print $10; exit}')"
    [ "$FPR" = "$(echo "$DOCKER_GPG_FINGERPRINT" | tr -d ' ')" ] || {
      echo "Docker apt key fingerprint mismatch: $FPR" >&2; exit 1; }
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" \
      > /etc/apt/sources.list.d/docker.list
    apt-get update -qq
    apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin >/dev/null
  fi
  systemctl enable --now docker >/dev/null 2>&1 || service docker start
  # F4/Bughunt19: customer containers must not reach host/LAN/metadata.
  # DOCKER-USER sees forwarded container traffic (NEW only, so replies
  # to published ports still pass); INPUT from docker bridges is host
  # access. Persisted as script + systemd oneshot (iptables state does
  # not survive reboot) and applied immediately; failure is loud.
  cat > /usr/local/sbin/mica-firewall.sh <<'FW'
#!/bin/sh
set -eu
for net in 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 127.0.0.0/8; do
  if ! iptables -C DOCKER-USER -m conntrack --ctstate NEW -d "$net" -j DROP 2>/dev/null; then
    iptables -I DOCKER-USER -m conntrack --ctstate NEW -d "$net" -j DROP
  fi
done
for iface in 'br-+' docker0; do
  if ! iptables -C INPUT -i "$iface" -j DROP 2>/dev/null; then
    iptables -I INPUT -i "$iface" -j DROP
  fi
done
if command -v ip6tables >/dev/null 2>&1 && ip6tables -L DOCKER-USER -n >/dev/null 2>&1; then
  for net in fc00::/7 fe80::/10 ::1/128; do
    if ! ip6tables -C DOCKER-USER -m conntrack --ctstate NEW -d "$net" -j DROP 2>/dev/null; then
      ip6tables -I DOCKER-USER -m conntrack --ctstate NEW -d "$net" -j DROP
    fi
  done
fi
FW
  chmod 750 /usr/local/sbin/mica-firewall.sh
  cat > /etc/systemd/system/mica-firewall.service <<'FWUNIT'
[Unit]
Description=Mica container egress firewall (DOCKER-USER private/metadata drop)
After=docker.service network-online.target
Requires=docker.service
[Service]
Type=oneshot
ExecStart=/usr/local/sbin/mica-firewall.sh
RemainAfterExit=yes
[Install]
WantedBy=multi-user.target
FWUNIT
  systemctl daemon-reload
  systemctl enable mica-firewall.service >/dev/null 2>&1 || systemctl enable mica-firewall.service
  systemctl restart mica-firewall.service
  docker version --format 'docker server {{.Server.Version}} api {{.Server.APIVersion}}'
  echo "MICA_DOCKER_SOCKET=/var/run/docker.sock" >> "$ENV_FILE"
else
  ARCH="$(uname -m)"
  case "$ARCH" in
    x86_64) YOUKI_ARCH=x86_64 ;;
    aarch64) YOUKI_ARCH=aarch64 ;;
    *) echo "unsupported arch for youki: $ARCH" >&2; exit 1 ;;
  esac
  case "$YOUKI_ARCH" in
    x86_64) YOUKI_SHA256=$YOUKI_SHA256_X86_64 ;;
    aarch64) YOUKI_SHA256=$YOUKI_SHA256_AARCH64 ;;
  esac
  if [ "$(youki --version 2>/dev/null | awk '{print $2}')" != "$YOUKI_VERSION" ]; then
    TMP="$(mktemp -d)"
    curl -fsSL -o "$TMP/youki.tar.gz" \
      "https://github.com/youki-dev/youki/releases/download/v${YOUKI_VERSION}/youki-${YOUKI_VERSION}-${YOUKI_ARCH}-gnu.tar.gz"
    verify_sha256 "$TMP/youki.tar.gz" "$YOUKI_SHA256" "youki $YOUKI_VERSION $YOUKI_ARCH"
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
      bookworm "$ROOTFS" https://deb.debian.org/debian >/dev/null
  fi
  # JRE for Java eggs: pinned Temurin release, Adoptium checksum.
  JRE_DIR=/opt/mica-agent/jre
  if [ ! -x "$JRE_DIR/bin/java" ]; then
    case "$YOUKI_ARCH" in
      x86_64) JRE_ARCH=x64; JRE_SHA256=$JRE_SHA256_X64 ;;
      aarch64) JRE_ARCH=aarch64; JRE_SHA256=$JRE_SHA256_AARCH64 ;;
    esac
    TMP="$(mktemp -d)"
    curl -fsSL -o "$TMP/jre.tar.gz" \
      "https://github.com/adoptium/temurin25-binaries/releases/download/jdk-25.0.5.1%2B2/OpenJDK25U-jre_${JRE_ARCH}_linux_hotspot_25.0.5.1_2.tar.gz"
    verify_sha256 "$TMP/jre.tar.gz" "$JRE_SHA256" "Temurin JRE $JRE_VERSION $JRE_ARCH"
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
After=network-online.target docker.service mica-firewall.service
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
  1. The agent listens on 127.0.0.1:$AGENT_PORT only. Put an HTTPS
     reverse proxy (Caddy) in front of it, open 443 only to the panel
     IP, and the game port range to players. Do NOT expose the raw
     agent port: it is bearer-token HTTP with full node control.
  2. Register this node in the panel with the same token and the
     https proxy URL.
  3. Run the acceptance test on this node (copy acceptance-test.ts
     from the repo, token from /etc/mica-agent.env).
EOF
