# 光鸭云盘 DAV —— 飞牛 FPK 应用安装说明

已按柠檬音乐同款方法（Python 复刻 fnpack 产物结构）打包成飞牛应用。自 **1.0.10 起改为单份通用包**（`platform=all`，x86 与 ARM 通用）：

```
dist/
├── guangya-dav-1.0.19-all.fpk        # x86 / ARM 通用
└── guangya-dav-1.0.19-all.fpk.sha256
```

> **这是通用包（x86 / ARM 均可），直接用 `guangya-dav-1.0.19-all.fpk` 即可，不再需要区分平台。**
>
> 通用包依据：飞牛官方 manifest 文档规定 `platform=all` 表示同时支持 x86 与 ARM，**仅当应用包不含特定架构二进制时使用**（https://developer.fnnas.com/docs/core-concepts/manifest/）。本应用包内只有 JS/HTML/CSS/PNG 与 shell 脚本，无任何 ELF 二进制；Node.js v22 由飞牛应用中心按设备架构独立安装。实测 1.0.9 的 x86 包与 arm 包逐文件对比只有 manifest 的 `platform` 一行不同，`app.tgz` 字节完全一致。
>
> 1.0.8 新增「手机号登录自动获取 Token」；1.0.9 修复 DAV 列目录 500（PROPFIND 失败）；1.0.10 把双平台包合并为通用包；1.0.11 修复「升级后配置/token 被重置」；1.0.12 修复「能看到文件夹但打不开文件」——下载直链接口返回字段 `signedURL` 未被识别，导致 GET 500；1.0.13 补齐上传链路字段白名单——OSS 凭证兼容顶层字段/creds、endpoint 补 https 回退、上传完成改以 `data.fileId` 判据、支持秒传 code=156，并让 refresh 识别 `error` 错误信封；**1.0.14 维护者/发布者链接指向 GitHub 仓库地址**；**1.0.16 修复 302 直连的两次性能/功能问题——响应 `Content-Length` 误用文件大小导致客户端空等 keep-alive 超时（每次 GET 白等 ~6 秒），以及把 Range 塞进 CDN 签名 URL 破坏签名导致拖动播放返回 0 字节；修复后 302 从 6 秒降到毫秒级、Range 正常返回 206**；**1.0.17 修复写入后新文件在缓存周期内不可见、DELETE 报 404（PUT/MKCOL 用父节点 fileId 显式清目录列表缓存），并对齐 OpenList 官方驱动的 token 更新方式——`refresh()` 加并发保护（并发 401 只刷新一次，避免踩踏轮换的 refresh_token）、token 临近过期时请求前主动刷新且过期时间持久化到配置（重启后仍生效），避免每次访问文件 token 失败**；**1.0.18 修复两处会把上述 token 优化悄悄抵消的持久化问题——飞牛配置回调全量重写 config 时保留 `tokenExpiresAt`（`guard.sh`），且 UI 保存无关配置不再把内存里已刷新的 token 回滚成磁盘旧值（`saveConfig` 改为仅提交新凭证时才覆盖）；**1.0.19 补齐最后两处——短信登录落盘补上 `tokenExpiresAt`（与 refresh 回写共用补丁），且 token 回写默认开启（`refreshWriteBack` 缺省 true，仅只读挂载需显式设 false），刷新后的新 token 默认落盘、重启后直接用最新凭证**。旧包仍保留在 `dist/` 供回退。

---

## 一、安装

1. 把 `.fpk` 传到飞牛任意目录（通用包，无需区分平台）。
2. 飞牛桌面 → **应用中心** → 右上角 **设置** → **手动安装应用** → 选择该 `.fpk`。
3. 安装向导：只有一页说明文字，**无任何输入项**，直接下一步完成即可（若提示安装 **Node.js v22**，系统会自动装，请勿单独卸载）。
4. 安装完成后点 **启用**。
5. **应用窗口登录（推荐）**：点桌面图标打开本应用窗口，在顶部「**手机号登录（自动获取 Token）**」区：
   - 填手机号 → 点「**发送验证码**」→ 收到短信后填验证码 → 点「**登录并自动保存 Token**」。
   - 成功后 `access_token` / `refresh_token` 自动写入 `/vol1/@appconf/app.guangyadav/config.json` 并即时生效，无需 F12 找 token。
   - 验证码 5 分钟内有效；中间态只存内存，不落盘。
6. **手动填写（备用）**：若短信登录失败，仍可在下方「应用配置」区填写并保存：
   - **Access Token（必需）**：登录 `www.guangyapan.com` → F12 → Network → 刷新 → 点任意 `api.guangyapan.com` 请求 → 请求头 `Authorization: Bearer xxx` 里的 `xxx`。
   - **Refresh Token（选填）**：用于自动续期。⚠️ 若提示 `invalid refresh token ... refreshed by other process`，留空 refresh_token 只填 access_token 即可。
   - **WebDAV 密码**：默认 `guangya123`，建议改掉。用户名固定 `guangya`。
   - **端口 / 下载模式 / 写入权限**：按需调整。保存后即时生效；改端口需停用再启用。
   - 配置以脱敏形式回显（尾 4 位），留空表示不修改；窗口右下角显示版本号。
7. **桌面窗口**：应用以窗口模式（微应用）打开，运行状态（鉴权/缓存/挂载信息）与配置都在同一个窗口里，无需再开浏览器输 IP。

安装后配置写在 `/vol1/@appconf/app.guangyadav/config.json`，并**自动备份一份到 `/vol1/@appdata/app.guangyadav/config.backup.json`**。

> **关于升级不丢配置（1.0.11 修复）**：飞牛的「升级」本质是卸载→重装，会触发安装回调。旧版本每次都用空 token 重建配置，导致升级后必须重新设置。1.0.11 起：
> - 卸载向导默认「**保留配置**」；只有明确选删除才清除。
> - 安装回调改为幂等：检测到已有配置（含 token）就保留，绝不覆盖；只有全新安装才生成默认配置。
> - 配置双写备份；万一 `@appconf` 被系统重建，`cmd/main` 启动时会从 `@appdata` 备份自动恢复。
> 正常升级后 token 原样保留，无需重新登录；若仍丢失，检查 `/var/apps/app.guangyadav/var/log/app.log` 里的 `restore_config` 日志。

> **音频播放优化**：若主要用飞牛音乐听光鸭云盘的歌，务必配合 `rclone-audio/` 里的 VFS cache 挂载方案（见该目录 README.md），否则飞牛自带远程挂载（`--vfs-cache-mode off`）扫 ID3/切歌会很慢。

---

## 二、飞牛里挂载 WebDAV

**设置 → 远程挂载 → 添加 → WebDAV**

| 项 | 值 |
|---|---|
| 地址 | `http://127.0.0.1` |
| 端口 | `5246` |
| 路径 | `/dav` |
| 用户名 | `guangya` |
| 密码 | 你在应用窗口「应用配置」里填的 WebDAV 密码 |

挂载后飞牛文件管理器/影视里会出现这个远程文件夹。

---

## 三、日常维护

- **token 失效/换号**：重新走「手机号登录」即可自动覆盖保存；也可在「应用配置」手动填写。
- **改端口 / 下载模式 / 读写开关**：桌面打开应用窗口 →「应用配置」区，保存后即时生效；**仅修改端口**需停用再启用。字段留空/脱敏显示表示保留原值。
- **状态面板**：直接点飞牛桌面的「光鸭云盘 DAV 挂载」图标打开窗口看鉴权/缓存状态；也可浏览器访问 `http://飞牛IP:5246`。
- **日志**：`SSH: tail -n 80 /var/apps/app.guangyadav/var/log/app.log`
- **下载模式**：默认 `redirect`（302 直连 CDN，最快）。个别老播放器不跟随 302 时，到应用设置改成 `proxy`（慢但兼容）。

## 四、为什么这样打包

- **形态**：native 应用，依赖应用中心的 `nodejs_v22`（你的飞牛已装 v22.23.5）；源码零第三方依赖，纯 Node 内置模块，无需 npm install，安装快。
- **I/O 优化**：GET 返回 302 直链，字节流由飞牛直连光鸭 CDN，不经过应用进程；目录/节点/直链三层缓存 + singleflight，PROPFIND 秒回。
- **打包方法**：`build_fpk.py` 复刻 fnpack 产物结构（外层 gzip tar 含 `app.tgz`/`cmd`/`config`/`wizard`/图标/`manifest`，`manifest.checksum = MD5(app.tgz)`），与柠檬音乐已在飞牛验证成功的结构一致。

## 五、重新打包

```bash
cd guangya-dav
python3 build_fpk.py        # 重新生成 dist/ 下 x86+arm 两个包并校验
```

改了 `src/*.js` 后重跑即可。`test/smoke.mjs` 包含 WebDAV 行为、手机号规范化与短信登录四步流程（mock 接口）的冒烟测试（`node test/smoke.mjs`）。

---

## 六、已验证项

- ✅ FPK 结构校验：platform / version / checksum / 关键文件全部通过
- ✅ 所有 shell / JS / JSON 语法校验通过
- ✅ 配置生成与"留空保留旧值"合并逻辑本地实测通过
- ✅ 短信登录四步流程（captcha/init → verification → verify → signin）mock 测试通过；真机短信已在飞牛实测成功
- ✅ 飞牛端 `PROPFIND /dav/` 返回 207（修复 listAll 返回结构后），OPTIONS 200、端口 5246 正常
- ✅ arm 包已传飞牛，sha256 与本地一致，manifest 在飞牛可正确解压读取
- ⚠️ 未做真机安装（appcenter-cli 需 root，普通用户无权调用）；请在应用中心手动安装验证
- ⚠️ 无真实光鸭账号，线上直链未实测；若点文件报错，多为直链字段名差异，见 `src/guangya.js` 的 `downloadUrl()`
