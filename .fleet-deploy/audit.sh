#!/bin/bash
echo "--- sshd ---"
sshd -T 2>/dev/null | grep -Ei 'passwordauthentication|permitrootlogin|pubkeyauthentication'
echo "--- funnel ---"
tailscale funnel status
echo "--- cloudflared ---"
ls -l /opt/cloudflared 2>/dev/null || echo none
echo "--- caddy request log count ---"
journalctl -u caddy-fleet --no-pager -n 500 2>/dev/null | grep -c 'handled request' || true
echo "--- listening ---"
ss -lntp
