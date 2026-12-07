#!/bin/bash
whoami
hostname
echo "HOME=$HOME"
echo "--- dsh home ---"
ls -la /root/.dsh 2>/dev/null | head -20
echo "--- dsh procs ---"
ps -ef | grep -i "dsh" | grep -v grep | head -10
echo "--- listening ---"
ss -lntp 2>/dev/null | grep -E ':3080|:3081|:3082|:8787' || true
echo "--- plugin dir ---"
ls -la /root/.dsh/plugins/dsh-fleet 2>/dev/null | head -20
echo "--- profile ---"
cat /root/.dsh/profiles/*/package.json 2>/dev/null | head -40
