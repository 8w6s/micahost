# Runtime / library choices (verified 2026-12-27)

Research snapshot for the provisioning stack. Rule: prefer maintained
libraries and current standards over hand-rolled logic; no deprecated
APIs. Versions below were checked against live docs/endpoints on
2026-12-27, not from memory.

| Layer | Choice | Current version / API | Why / notes |
|---|---|---|---|
| OCI runtime spec | Bundle `config.json` + rootfs | spec 1.2/1.3 era; bundles emit `ociVersion: 1.0.2-dev` (youki-generated shape, accepted by youki 0.9) | Portable contract shared by runc/crun/youki; `linux.resources` maps to cgroup v2, `linux.namespaces[].path` joins a pre-created netns |
| Low-level runtime (opt-in) | youki (Rust, libcontainer) | **0.9.0** (current release; VM binary reports 0.9.0) | Memory-safe runc alternative; cgroup v1+v2 + systemd managers in libcgroups; CLI is the integration surface from Bun (libcontainer is Rust-only, embedding would need a Rust sidecar — rejected for now) |
| Low-level runtime (default) | runc via Docker/containerd | Docker 29.x, containerd 2.x (runtime v2 shim only; v1 shims removed), runc 1.5+ | Production default stays Docker-core; containerd 2.x removed legacy shims/CRI v1alpha2/AUFS — nothing in Micahost depends on those |
| Docker Engine API | Versioned REST over unix socket | Docs current **v1.57**; Docker 29 ships API 1.56 (min 1.40) | Agent negotiates from `/_ping` `Api-Version` header, clamps 1.44–1.57, prefixes every path — unversioned (=latest) paths are not relied on |
| Resource limits | cgroup **v2** unified hierarchy | `cpu.max`, `memory.max`/`memory.swap.max`, `pids.max`, devices BPF via OCI `linux.resources.devices` | v1 hierarchies are legacy; controllers must exist in `cgroup.controllers` and be delegated — the agent probes and reports degradation instead of faking enforcement |
| Networking | iproute2 netns/veth/bridge + **nftables** `inet` table | nftables is the current netfilter frontend; iptables is a compat shim | Per-server netns, bridge `mica0`, DNAT published ports, masquerade egress, bridge-to-bridge drop for customer isolation, optional per-IP egress `limit rate` |
| Paper/Folia downloads | Fill API **v3** | `fill.papermc.io/v3`, `builds?channel=STABLE&limit=1`, `downloads."server:default"` + `checksums.sha256` | `api.papermc.io/v2` is sunset (410); `/builds/latest` can be ALPHA — never used. Descriptive User-Agent required |
| Purpur downloads | Purpur downloads API v2 | `api.purpurmc.org/v2/purpur`, `metadata.current`, `builds.latest`, build `result` + **`md5`** | Purpur publishes MD5 only (no SHA-256); `versions[]` tail can be an alpha newer than `metadata.current` — latest resolves via `metadata.current`, pinned versions stay pinned |
| Plugins/mods | Modrinth API **v2** | `api.modrinth.com/v2`, files carry sha1/sha512 hashes, 300 req/min/IP, identifying User-Agent mandatory | Panel verifies hashes on install; v1 field names (`mod` → `project`) are not used |
| Agent language/runtime | Bun + TypeScript, zero npm deps in agent | — | Node only needs `agent.ts` + `wake-proxy.ts` + `youki-backend.ts` + `youki-network.ts` + Bun; host commands are argv arrays via `execFile` (ip/nft/youki CLIs are the maintained interfaces, not hand-rolled netlink) |

## Degradation contract (no mock success)

The youki backend probes the node (`probeCapabilities`): root,
CAP_NET_ADMIN/CAP_SYS_ADMIN, `ip`/`nft` binaries, cgroup v2
controllers + writability, systemd presence. Health reports the
probe verbatim. Modes:

- `MICA_AGENT_YOUKI_NETWORK=host` (default): host network namespace.
  This is the Muse VM mode — no CAP_NET_ADMIN/RAW, netns loopback
  stays down, no veth/ping. Ports are host ports, no isolation.
- `MICA_AGENT_YOUKI_NETWORK=isolated`: real root node only. Fails
  closed at create/start when the probe says isolation is impossible.
- `MICA_AGENT_YOUKI_CGROUP=auto` (default): enforce CPU/RAM/pids/
  devices when the probe proves cgroup v2 enforcement, otherwise
  report `limitsEnforced:false` with reasons. `required` fails
  closed; `off` never enforces.

Known VM limits (measured, not assumed): no CAP_NET_ADMIN/RAW,
cgroup `cpu` controller missing, devices-BPF EPERM, sysfs mount
EPERM, musl `wget` DNS broken in-container (glibc wget + prepared
rootfs required), egress only via the VM proxy.

## Real-node path

`agent/bootstrap-node.sh` prepares an Oracle/OVH root VPS in one
command (packages, sysctl, nft skeleton, systemd unit, env file);
`agent/acceptance-test.ts` then proves provisioning, isolation,
limits, plugin install, .micasnap, sleep/wake (stop/start), backup
and delete against the live agent — and fails honestly on a node
that cannot enforce what it claims.
