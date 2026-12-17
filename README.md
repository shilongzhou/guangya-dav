# 光鸭云盘 · 飞牛 DAV 挂载应用

本项目将光鸭云盘挂载为飞牛 NAS 上的 WebDAV 网络盘，重点解决 I/O 加载缓慢的问题。

- **当前版本**：1.0.19（通用 `all` 包，x86 / ARM 通用）
- **仓库**：https://github.com/shilongzhou/guangya-dav
- **主要交付形态**：飞牛 FPK 应用包（桌面窗口 UI，手机号登录自动获取 Token）；Docker 方式作为备选保留在本文第四节。

---

## 一、性能问题与解决思路

根据飞牛社区多篇实测记录（夸克/123 盘挂载）与光鸭官方开发文档，性能瓶颈与对应的解决思路如下：

| 环节 | 慢的原因 | 本应用的对策 |
|---|---|---|
| 列目录 / 扫片库 | 每次 PROPFIND 都实时请求网盘 API，目录一大就卡住 | **目录列表 + 路径节点 + 直链三层内存缓存**，PROPFIND 秒回 |
| 并发请求 | 飞牛/rclone 并发扫目录，同一路径被重复请求 | **singleflight 单飞**，同一 key 只打一次 API |
| 播放 / 拖动 | 字节流经过本机 FUSE/代理，多一次拷贝，从 MB/s 掉到 100~500 KB/s | **GET 返回 302 直链**，让飞牛直接连光鸭 CDN 拉流，本机只管元数据 |
| Range 拖动 | 代理层不支持 Range，拖动就重新下载 | 302 模式下 Range 由客户端直发 CDN，天然支持 |
| 条件请求 | 重复传输未变更文件 | 返回 ETag / Last-Modified，支持 304 |

> **核心机制是 302 直链**：可将吞吐从约 144 KB/s 提升至直连带宽。默认的 `redirect` 模式即采用此方案。

### 关于 OPEN-API 能力的说明

光鸭《开发者 API 接入文档》中的 **OPEN-API（dapi.guangyapan.com）是面向上传 / 转移的接口**：仅提供列目录、文件详情、重命名、预上传、TOKEN 上传等能力，**不包含任何下载或直链接口**。

因此：

- 只读挂载若需真正下载文件数据，必须使用 C 端 API 的 `get_res_download_url`（下载直链），这需要光鸭账号的 `access_token` / `refresh_token`。
- 本项目据此采用双鉴权设计：**列目录优先使用官方 OPEN-API（或 C 端），下载直链仅使用 C 端**。仅配置 OPEN-API 时可以浏览目录，但无法打开文件。

仅凭「接收方 TOKEN 上传」场景的开发者凭证，无法完成个人盘的只读挂载；官方文档的「开发者能力描述」中对此有明确说明。

---

## 二、获取凭证

### 方式 A：C 端 token（必需，用于下载）

1. 电脑浏览器登录 <https://www.guangyapan.com>
2. F12 打开开发者工具 → Network（网络）
3. 刷新页面，点任意 `api.guangyapan.com` 的请求
4. 在请求头里复制 `Authorization: Bearer xxxx` 后面的 `xxxx` → 填入 `accessToken`
5. `refresh_token` 位于登录接口的响应中（`account.guangyapan.com/v1/auth/signin`），填入 `refreshToken` 用于自动续期，建议填写

### 方式 B：官方 OPEN-API 凭证（可选，仅增强列目录）

在光鸭 Web 开放平台申请 `client_id` / `client_secret`，填入配置。签名算法已按文档实现：
`sign = hexLower( SHA512( MD5( srcStr ) ) )`，`srcStr = client_id=..&client_secret=..&nonce=..&timestamp=..`。

---

## 三、部署到飞牛（FPK 应用包，推荐）

这是本项目的主要交付形态：一个飞牛原生应用包，安装后从桌面图标打开窗口，在窗口里用手机号登录自动获取 Token，无需 F12 抓包或 SSH。

### 1. 下载安装包

取 `guangya-dav-1.0.19-all.fpk` 及其 `.sha256` 校验文件（仓库 Releases 若提供可直接下载；否则按文末「重新打包」用 `build_fpk.py` 自行生成）。**这是通用包**（`platform=all`），x86 与 ARM 通用，直接使用这一个即可，无需区分平台。

### 2. 安装

1. 把 `.fpk` 传到飞牛任意目录。
2. 飞牛桌面 → **应用中心** → 右上角 **设置** → **手动安装应用** → 选择该 `.fpk`。
3. 安装向导只有一页说明文字、**无任何输入项**，直接下一步完成（若提示安装 **Node.js v22**，由系统自动安装，无需单独卸载）。
4. 安装完成后点 **启用**。

### 3. 登录并自动获取 Token（推荐）

点桌面图标打开应用窗口，在顶部「**手机号登录（自动获取 Token）**」区：

- 填手机号 → 点「**发送验证码**」→ 收到短信后填验证码 → 点「**登录并自动保存 Token**」。
- 成功后 `access_token` / `refresh_token` 自动写入配置并即时生效，无需 F12 查找 token。
- 验证码 5 分钟内有效；中间态只存内存，不落盘。

### 4. 手动填写（备用）

若短信登录失败，可在窗口下方「应用配置」区填写并保存：

- **Access Token（必需）**：登录 `www.guangyapan.com` → F12 → Network → 刷新 → 点任意 `api.guangyapan.com` 请求 → 请求头 `Authorization: Bearer xxx` 里的 `xxx`。
- **Refresh Token（选填）**：用于自动续期。若提示 `invalid refresh token ... refreshed by other process`，留空只填 access_token 即可。
- **WebDAV 密码**：默认 `guangya123`，建议修改；用户名固定为 `guangya`。
- **端口 / 下载模式 / 写入权限**：按需调整。保存后即时生效；仅改端口需停用再启用。
- 配置以脱敏形式回显（尾 4 位），留空表示不修改；窗口右下角显示版本号。

### 5. 配置位置与升级不丢配置

- 配置写在 `/vol1/@appconf/app.guangyadav/config.json`，并自动备份到 `/vol1/@appdata/app.guangyadav/config.backup.json`。
- **1.0.11 起升级不丢配置**：飞牛「升级」本质是卸载后重装。卸载向导默认「保留配置」、安装回调幂等（有 token 绝不覆盖）、启动时从备份自动恢复。正常升级后 token 原样保留，无需重新登录。
- 若主要通过飞牛音乐播放光鸭云盘中的音频，配合 `rclone-audio/` 的 VFS cache 挂载方案（见该目录 README），否则扫 ID3 / 切歌会较慢。

### 6. 状态与日志

- 点桌面图标打开窗口查看鉴权 / 缓存 / 挂载状态；也可浏览器访问 `http://飞牛IP:5246`。
- 日志：`tail -n 80 /var/apps/app.guangyadav/var/log/app.log`
- 下载模式默认 `redirect`（302 直连 CDN，最快）；个别老播放器不跟随 302 时可改成 `proxy`（较慢但兼容）。

更完整的安装与排错见 [FPK_INSTALL.md](FPK_INSTALL.md) 和 [TROUBLESHOOTING.md](TROUBLESHOOTING.md)。

---

## 四、部署到飞牛（Docker，备选）

### 1. 上传项目

把整个 `guangya-dav` 文件夹拷到飞牛，例如 `/vol1/1000/docker/guangya-dav`。

### 2. 填配置

```bash
cd /vol1/1000/docker/guangya-dav
cp config.example.json config.json
vi config.json
```

填入 `accessToken` / `refreshToken`，并设置一个自定义的 WebDAV 密码。

### 3. 构建并启动（SSH 到飞牛执行）

```bash
cd /vol1/1000/docker/guangya-dav
docker compose up -d --build
```
> 飞牛 Docker 管理界面也可以：新建 Compose 项目，粘贴 `docker-compose.yml`，并把 `config.json` 放到同目录。

如果飞牛不能 `docker compose`，可单容器运行：
```bash
docker build -t guangya-dav:latest .
docker run -d --name guangya-dav --restart unless-stopped --network host \
  -v $(pwd)/config.json:/app/config.json:ro \
  -e ACCESS_TOKEN=YOUR_TOKEN -e REFRESH_TOKEN=YOUR_REFRESH_TOKEN \
  -e WEBDAV_PASSWORD=YOUR_PASSWORD \
  guangya-dav:latest
```

### 4. 验证服务

浏览器打开 `http://飞牛IP:5246`，应看到「正常运行」。
也可访问 `http://飞牛IP:5246/stats` 检查缓存与鉴权状态。

---

## 五、飞牛里挂载 DAV

飞牛路径：**设置 → 远程挂载 → 添加 → WebDAV**

| 项 | 值 |
|---|---|
| 协议 | WebDAV |
| 地址 | `http://127.0.0.1:5246`（同一台飞牛，用本机地址最快） |
| 端口 | `5246` |
| 路径 | `/dav` |
| 用户名 | `guangya`（可在配置中修改） |
| 密码 | 配置中设置的 WebDAV 密码 |

挂载后会多出一个远程文件夹，光鸭里的文件即在其中，飞牛影视 / 文件管理器均可访问。

### 针对影视播放的额外建议

- 飞牛远程挂载底层为 rclone FUSE，其 **VFS 写入缓存默认关闭**。如需写入，可通过 rclone RC 将 `CacheMode` 设为 `writes/full`（社区文档有详细步骤）；只读播放不受影响。
- 追求极致流畅（4K 原盘）时，社区实测 **STRM 直链**比 WebDAV 挂载更快，但需额外的文件直链生成器，属于另一种方案。本项目聚焦于优化 WebDAV 方案的 I/O 性能（302 直链已能显著改善吞吐）。

---

## 六、配置项速查

| 配置 | 默认 | 说明 |
|---|---|---|
| `mode` | `redirect` | `redirect`=302 直连 CDN（最快）；`proxy`=本地转发（客户端不跟随 302 时用，如部分老播放器） |
| `dirTtlMs` | 300000 | 目录缓存 5 分钟。扫片库建议保持或调大 |
| `urlTtlMs` | 180000 | 直链缓存 3 分钟（直链会过期，别调太大） |
| `prefetch` | 0 | 后台预取子目录数量，片库很大时可设 3~5 |
| `allowWrite` | false | 只读挂载保持 false |
| `authRequired` | true | 是否要 WebDAV 账号密码 |

环境变量优先级高于 `config.json`：`PORT` / `WEBDAV_USER` / `WEBDAV_PASSWORD` / `GY_MODE` / `ACCESS_TOKEN` / `REFRESH_TOKEN` / `CLIENT_ID` / `CLIENT_SECRET`。

---

## 七、常见问题

**Q：能列目录，但点文件打不开 / 500？**
A：多半是没配 C 端 token。官方 OPEN-API 没有下载接口，必须配 `accessToken`。看 `/stats` 里 `consumer` 是否为 true。

**Q：token 隔段时间失效？**
A：填上 `refreshToken` 会自动续期；刷新出的新 token 默认会回写到配置文件（`refreshWriteBack` 缺省为 true），重启后仍用最新 token。只有在把 config 只读挂载（`:ro`）时才需要在配置里显式设 `refreshWriteBack: false`，此时刷新仅存内存、重启后会再走一次 401 续期（不影响使用，仅多一次请求）。

**Q：播放器拖动卡顿？**
A：确认 `mode=redirect`。若播放器不跟随 302，改成 `proxy`（会牺牲速度换兼容）。

**Q：目录更新不及时？**
A：调小 `dirTtlMs`，或重启容器清缓存。

---

## 八、安全

WebDAV 密码请勿使用默认值；`redirect` 模式下 CDN 直链是临时签名 URL，不会长期暴露。Basic 认证在内网使用即可，如需外网访问请配合反向代理 + HTTPS。

## 九、版本管理与重新打包

版本号**只有一个来源**：项目根目录 `package.json` 的 `version` 字段（`x.y.z`）。

升级版本时**只需改这一处**，然后运行打包：

```bash
# 1. 只改 package.json 的 version（例如 1.0.16 → 1.0.17）
# 2. 打包：build_fpk/ build_fpk.py 会自动把版本同步到所有"当前版本"位置
python3 build_fpk.py
```

`build_fpk.py` 打包时自动同步以下位置，**无需手工修改**：

- `fpk/app.guangyadav/manifest` 的 `version`
- `fpk/app.guangyadav/app/package.json` 的 `version`（运行实例 UI 显示用）
- 本文件「当前版本」行与两处安装包文件名
- `FPK_INSTALL.md` 中的安装包文件名

历史记录类内容（`TROUBLESHOOTING.md` 的版本表、`FPK_INSTALL.md` 的变更说明、测速报告中的历史版本号）是事实存档，**不会**被自动改写——新版本只在其末尾追加新条目。

打包产物为 `dist/guangya-dav-<版本>-all.fpk` 及 `.sha256`，`platform=all` 通用包。

## 十、文件结构

```
guangya-dav/
├── src/                       # 源码（与 fpk/app.guangyadav/app/src 同步）
│   ├── guangya.js            # 双鉴权 API 客户端（consumer + OPEN-API 签名）+ 短信登录
│   ├── cache.js              # 三层缓存 + singleflight（I/O 优化核心）
│   ├── webdav.js             # WebDAV 协议 + 302 直链
│   └── server.js             # 服务入口 + health/stats + 配置/登录 API
├── ui/                        # 应用窗口界面（手机号登录 + 应用配置 + 版本号）
├── fpk/app.guangyadav/        # 飞牛 FPK 应用包源目录（manifest/cmd/wizard/图标）
├── test/smoke.mjs            # 冒烟测试（WebDAV + 短信登录 + 字段回归）
├── build_fpk.py              # FPK 打包脚本（通用 all 包 + 图标完整性校验）
├── dist/                     # 打包产物 guangya-dav-<版本>-all.fpk（未入库）
├── FPK_INSTALL.md            # FPK 安装与维护详版
├── TROUBLESHOOTING.md        # 问题排查与版本演进
├── Dockerfile
├── docker-compose.yml
├── config.example.json
└── README.md
```
