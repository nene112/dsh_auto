#!/bin/bash
pkill -f "http.server" 2>/dev/null
for p in 443 8443 8080; do
  nohup python3 -m http.server "$p" --bind 0.0.0.0 >"/tmp/http$p.log" 2>&1 &
done
sleep 3
ss -lntp | grep -E ':(443|8443|8080) '
