# 光鸭云盘音乐挂载（rclone VFS cache full）

给**飞牛音乐**用的音频挂载方案。解决飞牛自带远程挂载"卡成狗"的 I/O 慢问题。

## 为什么飞牛自带挂载慢

飞牛"远程挂载"底层是**阉割版 rclone** + `--vfs-cache-mode off`：
- 飞牛音乐扫库要读每首歌的 ID3 标签/封面 → 每次都穿透到云盘
- 切歌、拖动、重播 → 每次重新走网络 + FUSE 中转
- 社区实测：原生挂载 144 KB/s，WebDAV 挂载 521 KB/s，完全不够看

## 本方案怎么做

用**完整版 rclone**（飞牛已装 v3.67.8）+ `--vfs-cache-mode full`：
- 读过的音频**落本地缓存**，切歌/重播秒开，扫库只走一次网络
- WebDAV 桥（guangya-dav）的 GET 返回 302，rclone 直连光鸭 CDN 拉流
- 字节路径：`光鸭CDN →(302直连)→ rclone →本地缓存→ 飞牛音乐`
- 音频码率低（320kbps≈40KB/s），缓存命中后完全是本地 I/O，慢的问题在此层消除

## 前置确认（已在你飞牛核对）

- ✅ `/usr/bin/rclone` 完整版 v3.67.8
- ✅ `/dev/fuse` 可用，systemd 252
- ✅ 飞牛音乐 `trim.music` / `fnmusic_lemon` 都以 **root** 运行 → 挂载也用 root + `--allow-other`
- ✅ `/vol1` 剩 79G（缓存上限设 40G，留足余量）
- ⚠️ 光鸭 DAV 应用需在 `127.0.0.1:5246` 运行，且 **access_token 有效**（当前报 refresh token 失效，需更新）

## 部署步骤

### 1. 先修复 DAV 应用的 token（重要）

当前 DAV 应用列目录报 `invalid refresh token ... refreshed by other process`。
在飞牛应用中心打开「光鸭云盘 DAV」→ 配置 → 重新填入有效的 **access_token**（refresh_token 可留空）→ 保存 → 停用再启用。
验证：`curl -s -u 'guangya:<你的密码>' -X PROPFIND http://127.0.0.1:5246/dav/ -H 'Depth: 1'` 能返回 XML。

### 2. 上传部署包到飞牛

```bash
# 在本地执行，把三个文件上传到 NAS 对应路径（用你自己的 scp/ssh 方式）
scp rclone.conf        <NAS用户>@<NAS地址>:/vol1/1000/guangya-dav/rclone-audio/rclone.conf
scp mount-guagya-audio.sh <NAS用户>@<NAS地址>:/vol1/1000/guangya-dav/rclone-audio/mount-guagya-audio.sh
scp guangya-audio.service <NAS用户>@<NAS地址>:/etc/systemd/system/guangya-audio.service
```

### 3. 改配置（按实际情况）

SSH 到飞牛：
```bash
sudo vi /vol1/1000/guangya-dav/rclone-audio/rclone.conf
```
把 `pass = guangya123` 改成 DAV 应用里设的实际密码（当前是 `1988712+qQ`）。
`url` / `user` 一般不用改。

如果音乐不在云盘的 `/music` 目录，改 `mount-guagya-audio.sh` 里的 `REMOTE="guangya:/music"`。

### 4. 启动挂载

```bash
sudo chmod +x /vol1/1000/guangya-dav/rclone-audio/mount-guagya-audio.sh
sudo systemctl daemon-reload
sudo systemctl enable --now guangya-audio
sleep 3
systemctl status guangya-audio
df -h /vol1/1000/guangya_music     # 确认挂载成功
ls /vol1/1000/guangya_music | head  # 应看到 A B C ... 音乐目录
```

### 5. 飞牛音乐指向新挂载点

飞牛音乐 → 设置 → 媒体库目录 → 添加 `/vol1/1000/guangya_music` → 重新扫描。
第一次扫描会下载并建立缓存（较慢），之后切歌/重播就是本地速度。

## 缓存预热（可选，加速首次扫库）

```bash
sudo /usr/bin/rclone rc --config /vol1/1000/guangya-dav/rclone-audio/rclone.conf \
  vfs/refresh remote=guangya:/music recursive=true
```
（需要 rclone mount 时带 `--rc`，默认脚本未开启；如需预热可在 OPTS 里加 `--rc --rc-addr 127.0.0.1:5573`）

## 参数说明（音频针对性）

| 参数 | 值 | 原因 |
|---|---|---|
| vfs-cache-mode | full | 核心：音频落本地缓存，重复读秒开 |
| vfs-cache-max-size | 40G | 缓存上限，留余量给 /vol1 |
| vfs-read-chunk-size | 2M | 音频文件小、ID3 在文件头，块小首字节更快 |
| dir-cache-time | 72h | 扫库不重复打 API |
| attr-timeout | 1h | 减少 stat 风暴 |
| poll-interval | 0 | WebDAV 不支持 poll，关掉省请求 |
| allow-other | on | root 运行的飞牛音乐要能读挂载 |

## 常见问题

- **挂载后列目录空**：先查 token（步骤 1），再查日志 `/var/log/guangya-audio-rclone.log`。
- **飞牛音乐读不到**：确认挂载用了 `--allow-other` 且以 root 运行。
- **缓存涨太快**：调小 `vfs-cache-max-size` 或 `vfs-cache-max-age`。
- **改了光鸭文件不刷新**：`dir-cache-time 72h` 较长，手动 `sudo umount` 后重挂即可立即刷新。
