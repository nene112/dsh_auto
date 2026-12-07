#!/bin/bash
set -e
mkdir -p /etc/caddy
cat > /etc/caddy/Caddyfile <<'EOF'
{
	admin off
}

39-107-32-117.sslip.io {
	bind 172.25.19.148
	tls {
		issuer acme {
			disable_tlsalpn_challenge
		}
	}
	reverse_proxy 127.0.0.1:8787
}
EOF
cat > /etc/systemd/system/caddy-fleet.service <<'EOF'
[Unit]
Description=Caddy TLS front for DSH Fleet
After=network-online.target

[Service]
ExecStart=/opt/caddy/caddy run --config /etc/caddy/Caddyfile --adapter caddyfile
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable --now caddy-fleet
sleep 10
systemctl is-active caddy-fleet
ss -lntp | grep 172.25.19.148
