#!/bin/bash
# mount-guagya-audio.sh — 把光鸭云盘音乐目录挂成本地盘（VFS cache full 优化音频播放）
#
# 背景：飞牛自带远程挂载走阉割版 rclone + --vfs-cache-mode off，
#       飞牛音乐扫 ID3/封面时每次都穿透到云盘，卡成狗。
# 本方案：用完整版 rclone + --vfs-cache-mode full，把读过的音频缓存到本地盘，
#       切歌/重播秒开，扫库只走一次网络。I/O 慢问题在此层解决。
#
# 前置条件：
#   - /usr/bin/rclone 完整版（v3.67.8）
#   - /dev/fuse 存在
#   - 以 root 运行（飞牛音乐 trim.music/fnmusic_lemon 都是 root，需 allow_other）
#   - 光鸭 DAV 应用在 127.0.0.1:5246 运行

set -euo pipefail

RCLONE=/usr/bin/rclone
CONF="$(dirname "$0")/rclone.conf"
REMOTE="guangya:/music"          # 云盘里的音乐根目录（按实际改）
MOUNT="/vol1/1000/guangya_music" # 本地挂载点（飞牛音乐媒体库指向这里）
CACHE="/vol1/.guangya-rclone-cache"  # VFS 缓存目录（放数据盘；有 SSD 可改到 SSD 路径）

# 音频场景调优参数（关键）
OPTS=(
  --config "$CONF"
  --vfs-cache-mode full          # 核心：完整本地缓存，读过的音频落盘，重复读秒开
  --vfs-cache-max-size 40G       # 缓存上限（/vol1 有 79G 空闲，留余量）
  --vfs-cache-max-age 720h       # 缓存保留 30 天
  --vfs-read-chunk-size 2M       # 音频文件小，块调小加快首字节（ID3 在文件头）
  --vfs-read-chunk-size-limit 16M
  --buffer-size 4M
  --dir-cache-time 72h           # 目录列表缓存 72h，扫库不重复打 API
  --poll-interval 0              # WebDAV 不支持 poll，关闭省请求
  --attr-timeout 1h              # 文件属性缓存，减少 stat 风暴
  --transfers 4
  --checkers 8
  --timeout 30s
  --no-check-certificate
  --allow-other                  # 让 root 运行的飞牛音乐能读（root 挂载不需要 fuse.conf 改动）
  --umask 000
  --uid 1000 --gid 1000
  --log-level INFO
  --log-file /var/log/guangya-audio-rclone.log
)

mkdir -p "$MOUNT" "$CACHE"

# 已挂载则跳过
if mountpoint -q "$MOUNT" 2>/dev/null; then
  echo "[skip] $MOUNT 已挂载"
  exit 0
fi

echo "[mount] $REMOTE -> $MOUNT (VFS cache full)"
exec "$RCLONE" mount "$REMOTE" "$MOUNT" "${OPTS[@]}"
