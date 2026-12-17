# 光鸭云盘 DAV —— 飞牛 FPK 排障记录

> 记录 1.0.0 → 1.0.16 版本演进过程中遇到的安装、鉴权、图标、DAV 连接、配置持久化、文件下载/上传、302 直连性能、token 刷新重试问题及修复方案。
> 供后续维护参考，避免重复踩坑。**每次更新打包必须递增版本号**（用户约定）。
> 排障前请先阅读官方文档：https://developer.fnnas.com/docs/guide/

---

## 一、问题速览

| # | 问题 | 现象 | 状态 | 修复版本 |
|---|---|---|---|---|
| 1 | 应用中心安装失败 | 包能解压、checksum 正确，但装不上（@appmeta 空目录） | ✅ 已修（根因未最终证实） | 1.0.2 |
| 2 | Token 过期/刷新失效 | 列目录报 `invalid_grant`，打开无文件 | ⚠️ 需用户重填 token | — |
| 3 | 窗口标题栏图标破损 | 窗口标题栏显示破损图片图标 | ✅ 已修 | 1.0.3 |
| 4 | OPEN-API 无法在界面配置 | 鉴权面板显示 OPEN-API 未配置，UI 无输入框 | ✅ 已修 | 1.0.3 |
| 5 | 打开应用弹出登录框 | 从桌面打开应用弹 HTTP Basic 登录框 | ✅ 已修 | 1.0.4 |
| 6 | 保存配置误报"需停用再启用" | 每次 UI 保存都提示要重启，实际是热更新 | ✅ 已修 | 1.0.5 |
| 7 | 飞牛桌面应用图标消失 | 覆盖安装后整个应用图标变默认方块 | ✅ 已修（图标缺 sRGB chunk） | 1.0.6 |
| 8 | WebDAV 无法连接（PROPFIND 500） | 服务在跑、OPTIONS 200，但飞牛远程挂载报连接失败 | ✅ 已修（listAll 返回结构不匹配） | 1.0.9 |
| 9 | 升级/重装后配置被重置 | 每次升级 token 被清空，要重新登录设置 | ✅ 已修（卸载默认保留 + 安装幂等 + 双写备份恢复） | 1.0.11 |
| 10 | 只看到文件夹，打不开文件 | 目录能列出，但点开任何文件播放/下载失败（GET 500） | ✅ 已修（下载直链字段 `signedURL` 未识别） | 1.0.12 |
| 11 | 上传链路字段白名单遗漏 | 只读挂载正常，但 WebDAV 写/上传在官方凭证形态下失败 | ✅ 已修（顶层凭证 + endpoint 回退 + fileId 判据 + 秒传） | 1.0.13 |
| 12 | 302 直连每次 GET 白等 6 秒 / 拖动播放 0 字节 | 列目录快但 GET 恒定慢 6s；视频拖动 CDN 返回 0 字节 | ✅ 已修（302 Content-Length=0 + 不改写签名直链） | 1.0.15 |

---

## 二、逐项详情

### 问题 1：应用中心安装失败（已修，1.0.2）

- **现象**：飞牛应用中心手动安装失败。FPK 能解压到 `appcenter-downloads`（多次上传记录）、`checksum` 与实测 MD5 一致、`install_callback` 退出码 0、包格式本身无误，但 `/var/apps/app.guangyadav` 始终不存在、5246 服务未运行、`@appmeta` 是空目录——失败卡在应用中心的**注册阶段**。token 无关（token 是装完后才在向导里填的）。
- ⚠️ **更正**：早期推测"向导用了 `password`/`select`/`required` 导致解析失败"是**错误的**。查官方文档（https://developer.fnnas.com/docs/core-concepts/wizard/）确认这些都是**合法字段类型**，`required` 也是合法校验规则。安装失败的真实根因**未最终证实**；改为纯说明向导 + 递增版本号 + 补 `distributor_url` 后安装成功，但具体是哪一项起作用未做变量隔离验证。
- **已采取的修复**（组合拳，均未违反官方规范）：
  - `wizard/install`、`wizard/config` 改为**纯 tips 说明页**，token 等配置全部移到应用窗口 UI 填写。
  - manifest 补上 `distributor_url = https://www.workbuddy.cn`。
  - 版本号递增（1.0.0 → 1.0.2），排除降级安装的可能。
- **验证**：包可正常安装并启用。

### 问题 2：Token 过期 / 刷新失效（需用户重填）

- **现象**：`/stats` 显示 `consumer=true`，但实际列目录报 `500 invalid_grant invalid refresh token ... refreshed by other process`。
- **根因**：refresh_token 被其他进程（网页登录 / 其他设备）刷新后失效；access_token 本身有效期仅 2 小时（JWT `exp`）。
- **处理**：在应用窗口「应用配置」里重填有效的 `access_token`（`refresh_token` 可留空），保存即时生效（热更新，无需重启）。
- **提醒**：token 是短期凭证，抓包获取后尽快使用；过期需重新抓取。

### 问题 3：窗口标题栏图标破损（已修，1.0.3）

- **现象**：飞牛桌面微应用窗口标题栏显示破损图片图标。图标文件 `ICON.PNG` / `ICON_256.PNG` 本身有效（有效橙色鸭子图，RGBA 64×64 / 256×256）。
- **根因**：窗口图标走的是另一套机制——`ui/config` 声明 `"icon": "images/icon_{0}.png"`，飞牛桌面按 `{0}` 替换为 16/32/64/128/256 多种尺寸去加载。之前 `ui/images/` 只有 `icon_64.png` 和 `icon_256.png`，**缺 16/32/128**，小尺寸图标加载失败 → 破损图。
- **修复**：用 256 原图经 PIL 生成全套 5 个尺寸（16/32/64/128/256）；内容区头像从「鸭」字 CSS 占位改为 `<img src="images/icon_64.png">` 真图，并加 `<link rel="icon">`。
- **验证**：包内 `ui/images/` 五尺寸齐全。

### 问题 4：OPEN-API 无法在界面配置（已修，1.0.3）

- **现象**：鉴权面板 OPEN-API 显示未配置，但 UI 配置表单没有对应输入框。
- **背景**：OPEN-API（`dapi.guangyapan.com`）是**可选增强**，只有列目录/详情/重命名/预上传接口，**没有下载接口**；下载直链必须靠 C 端 token。不配不影响使用。
- **修复**：
  - 后端 `server.js`：`currentConfig()` 回显 `clientId`（明文）+ `clientSecret`（脱敏尾 4 位）+ `hasClientId`/`hasClientSecret`；`EDITABLE` 白名单加入 `clientId`/`clientSecret`；掩码占位符 `••••••` 防呆列表加入 `clientSecret`。
  - UI 表单新增两个可选字段，app.js 读写；保存后热更新 `client.clientId/clientSecret`（原已支持）。
- **验证**：端到端测试脱敏、落盘、掩码防呆全部通过。
- **注意**：client_id/client_secret 属敏感凭证，建议直接在应用界面填写，不要明文发到聊天。

### 问题 5：打开应用弹出登录框（已修，1.0.4）

- **现象**：从桌面打开光鸭云盘应用后，弹出 HTTP Basic 登录框（`http://192.168.0.20:5246`，提示"连接不是私密连接"）。
- **根因**：1.0.3 给 UI 加了 `images/icon_64.png` 引用（头像 + favicon），但 `server.js` 静态资源白名单只精确放行 `/`、`index.html`、`app.js`、`style.css`。`/images/*` 请求落到 WebDAV handler，因 `authRequired=true` 返回 `401 + WWW-Authenticate: Basic`，浏览器据此弹出登录框。飞牛实机确认 `/images/icon_64.png` 返回 401。
- **修复**：静态白名单增加 `urlPath.startsWith('/images/')`，允许图标资源匿名访问。
- **验证**：
  - `/images/*`、`/app.js`、`/style.css`、`/` 全部 200（含网关前缀 `/app/app.guangyadav/images/...`）
  - 真正受保护的 `/dav/` 仍返回 401，安全边界未放宽。

### 问题 6：保存配置误报"需停用再启用"（已修，1.0.5）

- **现象**：在应用窗口「应用配置」里每次点保存，即使只改 token，也提示"改端口需停用再启用应用"。
- **根因**：UI 的保存 payload **总是带上 `port` 字段**（`port: Number($('cfg_port').value) || 5246`），而后端 `saveConfig` 用 `Object.prototype.hasOwnProperty.call(changed, 'port')` 判断是否需要重启——只要字段存在就判 true，哪怕端口值根本没变。实测：只改 token、带上未变的 port=5246 → `needRestart=true`。
- **事实**：token / 密码 / 模式 / 写开关 / clientId / clientSecret 全是热更新（`client.*` / `dav.*` 普通属性 + `cache.clearAll()`），**根本不需要重启**；只有端口值真正改变才需要。
- **修复**：后端在合并配置前捕获 `const portChanged = changed.port !== undefined && changed.port !== cfg.port;`，`needRestart` 改用该值。实测：端口未变 → false，真改端口 → true。
- **附带修复**：`cmd/config_callback`（飞牛应用中心「配置」入口的回调）原本 kill 进程后不拉起，且提示"请停用后再启用"；改为不重启服务，只提示去应用窗口配置。

### 问题 7：飞牛桌面应用图标消失（✅ 真正根因：图标缺 sRGB chunk，1.0.6 修复）

- **现象**：反复覆盖安装后，「光鸭云盘 DAV 挂载」整个应用图标变默认方块（桌面图标 + 应用中心入口图标）。
- **排查证据（飞牛 nginx access.log）**：
  - 包图标 `/app-center-static/icon/app.guangyadav/icon_256.png` → **200**（正常）
  - 入口图标 `serviceicon/app.guangyadav/ui/images/icon_%7B0%7D.png?size=256` → **404**（异常）
  - 对照正常应用 `fnmusic_lemon` 的同款请求 → 200/304
- **走过的弯路（均已实测推翻，勿再重复）**：ui 软链缺失、APP_ID 反复变化导致索引丢失、app_shortcut.service_id 异常、应用中心缓存未刷新、数据库登记缺失、权限问题——逐项验证全部排除。数据库 `app`/`app_service`/`app_shortcut` 记录与正常应用一致；文件路径、权限、五尺寸图标全部正常；重启 app center 服务无效。
- **✅ 真正根因**：用 `strace` 跟踪 `trim_app_center` 后端进程发现，它对正常应用会 `openat("/var/apps/{app}/target/ui/images/icon_256.png")`，而图标文件 PNG 的 **chunk 结构差异**是决定性的：
  - 光鸭图标：只有 `IHDR / IDAT / IEND`，**缺少 `sRGB` 和 `gAMA` chunk**。
  - 正常应用（柠檬等）：`IHDR / sRGB / gAMA / IDAT / IEND`，**带明确色彩空间标记**。
  - 官方文档 icon 页硬性要求「**色彩空间：sRGB**」。飞牛 serviceicon 后端用 Go 图像库处理图标时，遇到无 sRGB/gAMA 标记的 PNG 会解码/缩放失败 → 返回 **404**。这就是从 1.0.3 补齐尺寸后图标仍 404 的真正原因（尺寸对但色彩空间标记缺）。
- **修复（1.0.6）**：生成图标后强制注入 `sRGB`(rendering intent 0) + `gAMA`(45455) chunk（在 IHDR 之后、IDAT 之前）。所有 7 个图标（ui/images 五尺寸 + 根目录 ICON.PNG/ICON_256.PNG）都已补齐。**注意：以后重新生成/缩放图标，PIL 的 `save()` 默认不会写 sRGB chunk，必须手动注入，否则图标必然 404！**
- **验证**：修复后的 icon_256.png 覆盖到飞牛已装目录后，浏览器实测 serviceicon 从 404 → **200（橙色鸭子图标正常显示）**，桌面图标同步恢复。
- **追加修复（1.0.7）**：`build_fpk.py` 的 `normalize()` 曾对所有文件做 `CRLF → LF`，把 PNG 数据里的 `0x0D 0x0A` 也改掉，导致**包内 5 个窗口图标二进制损坏**（源文件正常、包里坏）。现在只对白名单文本后缀做换行处理，二进制逐字节保留；并在打包校验中加入 PNG 签名 + `sRGB`/`gAMA` chunk 检查。已实测 1.0.7 两个包内 7 个 PNG 与源文件逐字节一致。

---

## 二·补、短信登录自动获取 Token（1.0.8）

- **背景**：用户反馈从网页 F12 找 `access_token` 太麻烦，要求「登录光鸭账号自动获取 token」。
- **方案**：使用 C 端官方登录接口（非 OPEN-API），四步短信登录，浏览器 Network 里可见的同一套流程：
  1. `POST /v1/shield/captcha/init` → `captcha_token`
  2. `POST /v1/auth/verification` → `verification_id`（短信已发送）
  3. `POST /v1/auth/verification/verify` → `verification_token`
  4. `POST /v1/auth/signin` → `access_token` + `refresh_token`
- **依据**：`doc.oplist.org/guide/drivers/guangyapan` 的「两步短信登录」说明 + OpenList 官方驱动 `drivers/guangyapan/{driver.go,types.go}` 的请求/响应字段；C 端 `client_id = aMe-8VSlkrbQXpUR`（网页端公共 ID，非 OPEN-API 的 client_secret）。飞牛侧仍遵循 `developer.fnnas.com/docs/guide/` 的 FPK 与微应用规范。
- **实现**：
  - `guangya.js`：新增 `normalizePhone()`、`GuangyaClient.authData()`、`loginSmsStart()`、`loginSmsFinish()`；修正 captcha init 的 `meta` 三个字段；登录接口禁用自动 refresh（避免旧 token 干扰）与网络重试（避免重复发短信）。
  - `server.js`：新增 `POST /api/login/sms/send`、`POST /api/login/sms/confirm`；中间态（verificationId/captchaToken）只存内存、5 分钟过期；成功后写回 `config.json` 并热更新运行实例 + 清缓存，无需重启。
  - `ui/`：新增登录卡片，手机号 + 验证码 + 60 秒重发倒计时；原「应用配置」手动填写保留为备用。
  - `test/smoke.mjs`：新增手机号规范化与四步登录 mock 测试（不联网、不依赖真实账号）。
- **安全**：不收集密码，只发官方短信验证码；token 仅在回显时脱敏（尾 4 位）；中间态不落盘。
- **未实测**：真机短信下发需要真实手机号，本环境无法验证；若官方调整验证码风控字段，按上述四步抓包对照修正。

---

### 问题 8：WebDAV 无法连接（PROPFIND 500，1.0.9 修复）

- **现象**：1.0.8 安装并短信登录成功后，飞牛「远程挂载」仍连不上。实机排查：`/health` 正常、`OPTIONS /dav/` 返回 200、端口 5246 监听正常、config 中 consumer=true，但 `PROPFIND /dav/` 返回 **500**，正文只有 `Cannot read properties of undefined (reading 'map')`。
- **根因**：`GuangyaClient.listAll()` 实际返回**数组** `out`，而 `MetaCache.children()` 写的是 `const { list } = await this.client.listAll(key)`，数组解构后 `list === undefined` → `list.map(...)` 抛错。冒烟测试的 mock 恰好返回 `{list,total}`，所以之前没暴露。
- **修复**：`listAll()` 统一返回 `{ list: out, total: out.length }`，与 `MetaCache` 和 mock 一致；新增回归测试，用 mock fetch 校验真实 `listAll` 返回值能直接喂给 `MetaCache.children()`。
- **实机验证**：用修复后的 `guangya.js` 在飞牛端以真实 token 调 `listAll()`，拿到 3 个根目录条目；对运行中的 1.0.8 做同源代码热修复并重启后，`PROPFIND /dav/` 从 **500 → 207**，XML 正常返回目录列表。
- **教训**：mock 的返回结构必须和真实客户端一致，否则会掩盖生产 bug；以后修改 `listAll`/`listFiles` 必须同步检查 `cache.js` 的调用点。

### 问题 9：升级/重装后配置被重置（1.0.11 修复）

- **现象**：每次在应用中心升级或重新安装，token 全被清空（`accessToken` 长度为 0、密码回到默认），必须重新走一遍短信登录。实机看 `config.json` 的 mtime 正好等于安装时刻。
- **根因**（飞牛机制 + 本应用缺陷叠加）：
  - 飞牛 fnOS 的「升级」本质是**卸载→重装**，`install_callback` 与 `uninstall_callback` 都会执行（与官方生命周期文档及社区多个 FPK 项目的踩坑记录一致）。
  - `wizard/uninstall` 与 `uninstall_callback` 的默认策略是 `delete` → 卸载阶段直接删除 `@appconf/config.json`。
  - `install_callback` 无条件调用 `write_config()` → 用空向导值重建一份默认配置（token 为空）。
- **修复（三层保险，遵循官方生命周期规范）**：
  1. **卸载默认保留**：`wizard/uninstall` 的 `initValue` 与 `uninstall_callback` 默认策略都改为 `keep`；只有用户在卸载向导里明确选「删除」才清除配置。
  2. **安装幂等**：`install_callback` 先调 `restore_config`，检测到主配置已有 token 就只同步 `app.env`、绝不重写 `config.json`；只有全新安装（无任何配置）才生成默认配置。
  3. **双写备份 + 启动恢复**：
     - `guard.sh` 新增 `CONFIG_BACKUP = ${TRIM_PKGVAR}/config.backup.json`（@appdata 目录，fnOS 升级保留）。`server.js` 的 `persistConfig()` 在三处写配置点（保存配置 / token 回写 / 短信登录）同时写主配置与备份。
     - `cmd/main` 启动前调 `restore_config`：主配置缺失或 token 为空时，自动从备份恢复。
- **验证**（均通过）：
  - 本地 bash 语法检查（8 个脚本）+ 4 个场景模拟。
  - 飞牛实机 guard.sh 验证 6/6：空环境返回失败、主配置有 token 生成备份、仅备份时恢复、空 token 被备份覆盖。
  - 飞牛实机端到端模拟升级 6/6：卸载默认 keep 保留 token、重装不重置、极端删除主配置后从备份恢复、显式 delete 才清除。
  - 飞牛实机 API 双写验证：保存 token 后主配置与 `@appdata` 备份同步更新。
  - 已把修复脚本 + server.js 热部署到当前安装目录并重启，`/health` 正常、`PROPFIND` 207。当前安装已具备修复（显示版本仍 1.0.10，装 1.0.11 包后版本与代码一致）。
- **教训**：fnOS 升级会重跑所有安装生命周期脚本，**任何用默认值写配置的 `install_callback` 都必须做「已有则保留」的幂等处理**；敏感配置应双写到升级保留的 `@appdata`。

### 问题 10：只看到文件夹，打不开文件（1.0.12 修复）

- **现象**：WebDAV 挂载后能正常列出文件夹和文件名，但点开任何文件播放/下载都失败——`GET` 返回 **500**，`HEAD` 正常（有 size/type）。用户描述为"网盘只能看到文件夹，无法看到实际文件"。
- **根因**：光鸭 C 端下载接口 `POST /nd.bizuserres.s/v1/get_res_download_url` 实际返回的字段是 **`data.signedURL`**（另有 `urlDuration`/`speedupSignature`/`requestId`），而 `GuangyaClient.downloadUrl()` 的字段白名单只有 `downloadUrl/url/download_url/href/location/resUrl/playUrl`，**没有 `signedURL`**，导致拼不出直链、抛「下载直链响应里找不到 URL 字段」→ WebDAV GET 500。对照 OpenList 官方驱动 `drivers/guangyapan/driver.go` 的 `Link()`，读的正是 `resp.Data.SignedURL`（回退 `DownloadURL`）。
- **关键区分**：这不是 token 问题、不是目录层级问题、不是字段映射问题——PROPFIND 逐级都能正确返回文件（含 size、resType=1），只是拿不到下载直链。
- **修复**：`downloadUrl()` 白名单补上 `signedURL`/`signedUrl`/`downloadURL`，兼容其他历史形态。
- **验证**：
  - 飞牛实机 dump 直链接口确认字段为 `data.signedURL`（CDN 直链 705 字符，6 小时有效）；直接 Range 请求该 signedURL 返回 **206（audio/flac, 1024 bytes）**，无需额外鉴权头。
  - 补冒烟测试 `downloadUrl 识别 data.signedURL`，共 13 项全过。
  - 热部署新 `guangya.js` 到飞牛并重启服务，实测 GET 从 **500 → 302 跳转 CDN 直链**（携带 Range）。
- **教训**：对接第三方 API 时，**字段白名单必须以真实响应/OpenList 等权威实现为准**，不能凭猜测罗列；GET 500 而 HEAD 200 是「直链解析失败」的典型信号（HEAD 不取直链）。

### 问题 11：上传链路字段白名单遗漏（1.0.13 修复）

- **背景**：用户要求"顺便查查其他接口有没有漏的白名单"。对照 OpenList 官方驱动 `drivers/guangyapan/{driver.go,types.go,util.go}` 逐个接口核对响应字段解析。只读链路（列目录 `fileId/fileName/fileSize/resType/ctime/utime`、下载 `signedURL`、刷新 `access_token`、短信登录四步）均完整；**写/上传链路发现 4 处遗漏**。因 `allowWrite` 默认关闭，不影响日常只读挂载，但属真实缺陷。
- **遗漏项与修复**（均对照官方实现）：
  1. **OSS 凭证字段路径**：官方 `getUploadToken` 从「顶层」读 `accessKeyID/secretAccessKey/sessionToken`，为空才回退 `creds.*`；原代码只认 `creds.*`，官方形态返回时直接抛"上传凭证缺少 creds"→上传不可用。新增 `#normalizeUploadToken()` 归一化，顶层优先 + creds 回退。
  2. **OSS endpoint**：官方 `endPoint` 为空回退 `fullEndPoint` 并补 `https://`；原代码只用 `fullEndPoint` 原样拼接，`fullEndPoint` 缺失会拼出 `undefined/...`。归一化时补回退与协议头。
  3. **上传完成判据**：官方 `waitUploadTaskInfo` 以 `data.fileId` 非空为完成（code 145/146/147/155/163/0 为进行中）；原代码靠 `msg` 正则匹配"上传中/uploading"，文案变化或空 msg 会误判。改为 fileId 判据 + code 集合。
  4. **秒传**：官方 `code===156` 或 msg 命中"上传已完成"时后端已入库、无 OSS 凭证属正常；原代码无凭证直接报错。新增秒传分支（须在 `ok()` 校验之前处理，因 156 不在 0/200 之列），跳过 OSS 直等任务。
  - 附带：`refresh()` 补上 `error/error_description` 错误信封检查（auth 接口用 error 而非 code，之前会静默吞掉刷新失败）。
- **依据**：`https://github.com/OpenListTeam/OpenList/tree/main/drivers/guangyapan`，逐字核对 `uploadTokenData` 结构体字段（顶层与 `creds` 双份）、`getUploadToken` 回退逻辑、`waitUploadTaskInfo` 状态机。
- **验证**：冒烟测试从 13 项扩到 17 项，新增顶层凭证 + endpoint 回退、creds 兼容、秒传跳过 OSS、refresh error 信封四组回归，全部通过；两处 `guangya.js`（`src/` 与 `fpk/.../app/src/`）hash 一致。

---

## 三、版本演进

| 版本 | 主要变更 |
|---|---|
| 1.0.0 | 初始版本 |
| 0.1.2 | 按用户要求改版本号（后因低于 1.0.0 作废） |
| 1.0.2 | 版本号递增；修安装失败（向导纯说明 + distributor_url，根因未最终证实） |
| 1.0.3 | 修窗口图标（补全 5 尺寸）；OPEN-API 配置移入 UI；头像用真图 |
| 1.0.4 | 修打开应用弹登录框（静态白名单放行 /images/） |
| 1.0.5 | 修"保存配置误报需重启"（portChanged 精确判定）；config_callback 不再杀服务 |
| 1.0.6 | 修桌面图标消失（图标 PNG 注入 sRGB/gAMA chunk，符合官方色彩空间要求） |
| 1.0.7 | 按用户约定递增版本号重新打包；修复 `build_fpk.py` 把 PNG 当文本做换行归一化、导致包内 5 个窗口图标损坏的问题（构建时新增 PNG 字节校验） |
| 1.0.8 | 新增「手机号短信登录自动获取 Token」：UI 一键发码/登录，token 自动持久化；保留手动填写作备用 |
| 1.0.9 | 修复 WebDAV 无法连接：`GuangyaClient.listAll()` 返回数组而 `MetaCache.children()` 按 `{list}` 解构，导致 PROPFIND 500；统一返回 `{list,total}` |
| 1.0.10 | 双平台包合并为单份通用包 `platform=all`；逐文件对比确认 1.0.9 的 x86/arm 包仅 manifest 的 platform 一行不同、app.tgz 字节一致，包内无架构二进制，符合官方 manifest 规范 |
| 1.0.11 | 修复升级后配置重置：`uninstall_callback` 默认 keep、`install_callback` 幂等、配置双写到 @appdata 并在启动时恢复 |
| 1.0.12 | 修复"只看到文件夹打不开文件"：下载直链接口返回 `data.signedURL`，原字段白名单未覆盖导致 GET 500；补齐 signedURL 等字段，GET 恢复 302 |
| 1.0.13 | 补齐上传链路字段白名单（对照 OpenList 官方驱动）：OSS 凭证顶层字段优先 + creds 回退、endpoint 回退补 https、上传完成改以 `data.fileId` 判据、支持秒传 code=156；refresh 识别 error 错误信封 |
| 1.0.14 | manifest 的 `maintainer_url` / `distributor_url` 指向 GitHub 仓库地址 `https://github.com/shilongzhou/guangya-dav`（功能无变化，重新打包对齐版本号） |
| 1.0.15 | 修复 302 直连：`Content-Length` 从文件大小改为 0（消除每次 GET 空等 keep-alive ~6s）；不再把 Range 塞进 CDN 签名 URL（恢复拖动播放 206）；实测 302 响应 6s→毫秒级、Range 200+0字节→206 |
| 1.0.16 | 修复清缓存/token 过期后首次请求稳定 500：`#post()` 遇 401 刷新 token 后重建 `authorization` 头再重试（原来沿用旧 token 再次 401）；`MetaCache.resolve()` 补空值保护，避免父节点为 null 时读 `.isDir` 抛错 |
| 1.0.17 | 修复写入后新文件在缓存周期内不可见/DELETE 404：`MetaCache.invalidateAfterWrite()` 用已解析的父节点 fileId 显式清目录列表缓存（PUT/MKCOL 调用），不再因先删父节点导致清缓存失效；token 更新对齐 OpenList 官方驱动：`refresh()` 加 singleflight 并发保护（并发 401 只刷一次，避免踩踏轮换的 refresh_token）、启用 `tokenExpiresAt` 请求前主动刷新（临近过期提前刷，不再只靠 401 兜底）并把过期时间持久化到 config、重启后仍生效 |
| 1.0.18 | 修复两处持久化的 token 踩雷（1.0.17 的提前刷新会被悄悄抵消）：① `guard.sh` 的 `write_config` 全量重写 config.json 时补上 `tokenExpiresAt` 字段，飞牛配置回调（`config_callback`）不再抹掉过期时间；② `server.js` 的 `saveConfig` 改为仅在确实提交新凭证时才覆盖内存 token，只改 mode/allowWrite 等无关配置不再把 `refresh()` 刚刷出的新 token 回滚成磁盘旧值、也不再清空 `tokenExpiresAt`（热更新逻辑抽成纯函数 `src/credential.js`，含回归测试） |
| 1.0.19 | 补齐剩余两处 token 踩雷：③ 短信登录 `persistSmsTokens` 改用统一的 `credentialPatch(client)` 落盘补丁，补上此前漏写的 `tokenExpiresAt`（与 refresh 回写共用，避免重启后退回 401 兜底），refresh 回写同时同步内存 cfg；④ `refreshWriteBack` 缺省由 false 改为 true（`server.js` loadConfig + `guard.sh` write_config + config.example + 文档同步），刷新的新 token 默认回写磁盘，仅只读挂载时显式设 false 才关闭 |

## 问题 13：清缓存后首次请求 500 `无效token` / `Cannot read properties of null (reading 'isDir')`（1.0.16 修复）

- **现象**：清缓存或 token 过期后，第一次 GET/PROPFIND 稳定返回 500；body 为 `HTTP 401 {"code":117,"msg":"无效token"}`（或列目录链路的 `isDir` 空指针）。之后重试即成功，第 3 次起走缓存 9ms。
- **复测**（`bench_cold_get.py`，POST `/api/config` 传无效 mode 触发 clearAll 且不改配置）：清缓存后首次 API 调用 6/6 全部 500，预热/第 2 次起全部 302。
- **根因**：`guangya.js` 的 `#consumerHeaders()` 在发请求前就把 `authorization: Bearer <旧token>` 固化进 headers；`#post()` 遇到 401 时虽调用 `refresh()` 更新了 `this.token`，但重试那行仍传同一个旧 `headers` 对象 → 用旧 token 重试再次 401 → 抛错。`isDir` 报错是同一首次失败在列目录链路的表现：`children()` 拿不到列表 → `resolve()` 的 `parent` 为 null → `cache.js` 第 148 行读 `parent.isDir` 空指针。
- **修复**：① `#post()` 401 分支刷新后克隆 headers 并把 `authorization` 改为新 `Bearer token` 再重试；② `resolve()` 改为 `if (!parent || !parent.isDir) return null;`。
- **验证**：升级后在飞牛实例验证「清缓存 → 首次 GET 直接 302」。

## 问题 12：302 直连慢（每次 GET 白等 6 秒）+ 拖动播放 0 字节（1.0.15 修复）

- **现象**：目录 PROPFIND 仅 19ms（缓存生效），但每次 GET 请求恒定 ~6 秒才返回 302；视频拖动时 CDN 返回 200 但 0 字节。
- **定位**：抓 302 响应头发现 `Content-Length: 30444476`（文件真实大小，30MB），但 302 响应体为空 + `Connection: keep-alive` + `Keep-Alive: timeout=5` → 客户端一直等这个不存在的 body，直到 keep-alive 5 秒超时才断开。另发现带 Range 时代码把 `Range=bytes=...` 作为 query 塞进 CDN 的 `signedURL`，破坏了 `ts/s/at` 签名参数 → CDN 校验失败返回空。
- **根因**：`webdav.js` 的 `get()` 把文件属性 headers（`Content-Length=node.size`）原样用于 302 响应；`mergeQuery(url, {Range})` 篡改了带签名的直链。
- **修复**：
  - 302 响应强制 `Content-Length: 0` + `Connection: close`，不继承文件属性；
  - Location 原样使用 CDN 签名 URL，**不再改写**（Range 由客户端跟随 302 后直发 CDN，天然支持拖动）；
  - proxy 模式：转发前 `delete out['Content-Length']`，避免 Range 场景声明与实际字节不符。
- **实测（飞牛 5246，热更新 1.0.14 进程验证）**：302 响应 **6.0s → 0.48s（首次）/ 0.01s（缓存）**；Range 请求 CDN 从 **200+0字节 → 206+1024 字节/0.19s**；签名 URL 不再含 Range 参数。
- **社区依据**：飞牛社区 STRM+302 方案（OpenList/SmartStrm）与光鸭原生适配版均强调「动态 302 网关 + 内存直链缓存」，关键前提是 302 响应体为空、直链不可改写。
- **注意**：光鸭 CDN 节点（`zjk01/zjk02-httpdown.guangyacdn.com`）本身从本机网络下载仅 ~0.1MB/s（多连接并行也一样），且社区多例反馈"千兆宽带但第三方挂载仅 0.9MB/s、官网正常"，与会员状态/节点线路相关——这部分是 CDN 侧因素，应用无法优化；本修复解决的是**应用侧每请求的固定开销和拖动功能**。

---

> 版本号同步位置：`fpk/app.guangyadav/manifest`、项目根 `package.json`、`fpk/app.guangyadav/app/package.json`、`FPK_INSTALL.md`。UI 右下角版本号从 `package.json` 自动读取，无需手改。

---

## 四、关键机制备忘（避免再踩坑）

1. **两套图标机制**（官方文档 icon / app-entry）：
   - 桌面/入口图标：`app/ui/config` 的 `icon: images/icon_{0}.png`，飞牛把 `{0}` 替换为尺寸。检查清单虽只强制 `icon_64`/`icon_256`，但补齐 16/32/64/128/256 更稳妥。
   - 应用中心包图标：根目录 `ICON.PNG`(64×64) / `ICON_256.PNG`(256×256)，要求 sRGB、≤1MB、圆角矩形风格。
   - **⚠️ 色彩空间是硬要求**：所有图标 PNG 必须带 `sRGB` + `gAMA` chunk，否则 serviceicon 返回 404、桌面图标变默认方块。PIL `save()` 默认不写这两个 chunk，生成图标后必须手动注入（见 build 流程 / 问题7）。
   - 改动 UI 图片引用后务必确认后端静态白名单放行对应路径（否则 401 弹登录框）。

2. **静态资源白名单**：`server.js` 只放行精确页面路径 + `/images/` 前缀；其余请求落入 WebDAV 鉴权。新增任何 UI 静态资源目录时必须同步加白名单。

3. **配置热更新**：`POST /api/config` 保存后即时更新 `client` / `dav` 实例并 `cache.clearAll()`；**只有端口值真正改变才需停用再启用**。敏感字段（password / accessToken / refreshToken / clientSecret）脱敏回显，掩码 `••••••` 占位表示不修改。

4. **安装向导**：官方文档确认 `password`/`select`/`switch`/`rules[required]` 都是合法字段。当前向导保持纯说明页、token 走应用窗口 UI，仅因实践证明可行，非官方强制要求。

5. **双鉴权分工**：下载直链只用 C 端 token；官方 OPEN-API 仅增强列目录、无下载接口。只配 OPEN-API 会能看目录但打不开文件。

6. **打包校验**：`python3 build_fpk.py` 会自动校验 platform / version / checksum / 关键文件 / 图标字节。产物在 `dist/`，自 1.0.10 起为单份 `-all.fpk` 通用包（x86/ARM 都可用）。

7. **平台架构（官方 manifest 规范）**：`platform` 只有 `x86` / `arm` / `all` 三个取值。`all` 表示同时支持两种架构，**仅当包内不含架构专属二进制时使用**（https://developer.fnnas.com/docs/core-concepts/manifest/）。本应用是纯 JS + 静态资源，Node.js v22 运行时由飞牛按设备架构独立安装，因此用 `all` 单包即可；`build_fpk.py` 顶部 `PLATFORMS = ("all",)` 控制产物。若将来引入原生二进制，必须改回 `("x86", "arm")` 分别打包。

8. **配置持久化（fnOS 升级=卸载→重装）**：所有生命周期脚本在升级时都会重跑。`install_callback` 必须幂等（已有配置只保留、不覆盖）；卸载向导默认 `keep`。配置双写：`@appconf/config.json`（主）+ `@appdata/config.backup.json`（备份），`server.js` 的 `persistConfig()` 统一写两处，`cmd/main` 启动前 `restore_config` 兜底恢复。**以后新增任何写配置的入口，必须走 `persistConfig()`，否则备份不同步。**
