#!/bin/sh
# 飞牛 SSH 一键启动脚本（在 guangya-dav 目录内执行）
set -e
cd "$(dirname "$0")"

if [ ! -f config.json ]; then
  echo "首次运行：正在从 config.example.json 生成 config.json，请先填入 token 再启动。"
  cp config.example.json config.json
  echo "请编辑 config.json 填入 accessToken/refreshToken 后重新运行本脚本。"
  exit 0
fi

if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
  docker compose up -d --build
elif command -v docker-compose >/dev/null 2>&1; then
  docker-compose up -d --build
else
  echo "未找到 docker compose，尝试直接 node 启动（需本机 Node>=18）"
  node src/server.js
fi
