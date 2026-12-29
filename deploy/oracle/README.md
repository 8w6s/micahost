# Triển khai Micahost Production trên Oracle Cloud VPS (`micahost.space`)

Runbook đầy đủ (env checklist, node OVH, firewall, backup/restore, sự cố): `docs/deploy.md`. File này là bản tóm tắt riêng cho panel host Oracle.

Hỗ trợ cả **Ubuntu 22.04/24.04 ARM64 (Ampere A1 Free Tier)** và **x86_64 (AMD)**.

## 1. Mở cổng Oracle Cloud & Firewall Ubuntu
- Trên **OCI Console → Networking → VCN → Security Lists → Ingress Rules**: mở TCP `80`, `443` (chỉ giới hạn dải IP Cloudflare càng tốt).
- Trên VPS Ubuntu (Oracle mặc định chặn cổng bằng `iptables`):
  ```bash
  sudo apt-get update && sudo apt-get install -y caddy curl unzip ufw
  sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 80 -j ACCEPT
  sudo iptables -I INPUT 6 -m state --state NEW -p tcp --dport 443 -j ACCEPT
  sudo netfilter-persistent save
  ```

## 2. Cấu hình Cloudflare DNS & SSL
- Bản ghi `A` `@` → IP Public Oracle VPS (**Proxied / đám mây cam**).
- Bản ghi `CNAME` `www` → `micahost.space` (**Proxied**).
- **SSL/TLS → Overview**: **Full (strict)**.
- **SSL/TLS → Edge Certificates**: bật **Always Use HTTPS**.

## 3. Triển khai app, systemd & Caddy
```bash
# Trên máy local: build & tạo gói release (không kèm node_modules, .env, data)
bun run build
tar -czf micahost-release.tar.gz package.json bun.lock bunfig.toml astro.config.mjs tsconfig.json dist server src public scripts eggs deploy

# Upload lên Oracle VPS rồi cài đặt
scp micahost-release.tar.gz ubuntu@<VPS_IP>:/tmp/
ssh ubuntu@<VPS_IP> "mkdir -p /tmp/micahost-bootstrap && tar -xzf /tmp/micahost-release.tar.gz -C /tmp/micahost-bootstrap && sudo bash /tmp/micahost-bootstrap/deploy/oracle/deploy.sh /tmp/micahost-release.tar.gz; sudo cp /opt/micahost/app/deploy/oracle/.env.production.example /opt/micahost/app/.env"
```
Lần chạy deploy đầu dừng ở `env:check` vì chưa có `.env` (dự kiến; deploy.sh tự validate + extract tarball, không extract bằng root). Điền đủ biến trong `/opt/micahost/app/.env` (đặc biệt `MICAHOST_CONFIG_ENCRYPTION_KEY`, `MICAHOST_SESSION_SECRET`, `SEPAY_*`, `TURNSTILE_*`, `GOOGLE_*`, `DISCORD_*`; checklist: `docs/deploy.md` mục 1), sau đó:
```bash
sudo bash /opt/micahost/app/deploy/oracle/deploy.sh /tmp/micahost-release.tar.gz
sudo cp /opt/micahost/app/deploy/oracle/Caddyfile /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

## 4. Sao lưu SQLite tự động hằng ngày
```bash
(sudo crontab -l 2>/dev/null; echo "15 3 * * * /opt/micahost/app/deploy/oracle/backup.sh >> /var/log/micahost-backup.log 2>&1") | sudo crontab -
```

## 5. Kiểm tra & Webhook sau khi lên live
- `curl https://micahost.space/health` → deep health API: `{"status":"ok","checks":{"db":...,"disk":...,"schedulers":[...],"nodes":{...}}}`
- `curl https://micahost.space/api/health` → health web process (DB + đĩa)
- `bun run smoke -- https://micahost.space` → smoke test toàn diện (health/catalog/login/trang chủ)
- **SePay**: `https://micahost.space/api/payments/sepay/webhook` (`Authorization: Apikey <SEPAY_WEBHOOK_TOKEN>`)
- **Google OAuth**: `https://micahost.space/api/auth/oauth/google/callback`
- **Discord OAuth**: `https://micahost.space/api/auth/oauth/discord/callback`
- **Tạo admin production** (nếu tạo DB mới tinh):
  ```bash
  sudo -u micahost bash -c "cd /opt/micahost/app && set -a && source .env && set +a && MICAHOST_ADMIN_PASSWORD='mat-khau-manh-16-ky-tu+' /usr/local/bin/bun run admin:create admin@micahost.space"
  ```
