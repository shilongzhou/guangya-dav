# 两个 WebDAV 测速报告

> **测试原则（强制）**：所有速度对比必须锁定光鸭网盘的**同一个文件、同一条目录路径**，禁止用不同源文件对比后下结论（旧版曾用夸克源 vs 光鸭源得出「快 270 倍」的错误结论，同一文件复测后实为两者都 ~0.10 MB/s）。报告结论必须先测后写，并明确指出瓶颈所在层（列目录 / 302 解析 / CDN 字节流 / 取链档位），再据此给优化动作。可复现脚本：`bench_layers.py`（同文件逐层）、`bench_dav.py`（综合）。

测试时间：2026-12-17
测试路径：本机 Mac `192.168.0.124` → 飞牛 `192.168.0.20`（经局域网 HTTP，非 SSH）
测试脚本：`bench_dav.py`（传输层用 curl）

## 1.0.16 新版读写速度实测（2026-12-17，同文件同目录）

针对修复了冷启动 500 / 401 刷新 bug 后的 **1.0.16**（飞牛实例 `/stats` 确认 `version: 1.0.16`）做读写复测。读、写均锁定光鸭 DAV 的**同一个文件与目录**：
- 目录：`/dav/FnOS/music/C/偲雯/迷人的危险2025/`
- 文件：`迷人的危险2025 - 偲雯.flac`（48.42 MB）
- 脚本：`bench_layers.py`（读）、`bench_write.py`（写，本次新增）

### 读速度

逐层列表 `PROPFIND Depth:1`（每层 6 次取冷 / 稳态 avg / p95）：

| 层级 | 冷(ms) | 稳态 avg(ms) | p95(ms) | 条目 |
|---|---|---|---|---|
| L0 根 `/` | 778 | 10 | 12 | 4 |
| L1 盘符 `FnOS` | 106 | 11 | 12 | 2 |
| L2 `/music/` | 177 | 19 | 22 | 28 |
| L3 `/music/C/` | 775 | 55 | 65 | 345 |
| L4 `/C/偲雯/` | 101 | 10 | 11 | 2 |
| L5 `/迷人的危险2025/` | 113 | 11 | 11 | 2 |

文件读取（同一 FLAC）：

| 指标 | 光鸭 DAV 1.0.16 | 说明 |
|---|---|---|
| 302 解析 | HTTP 302 / **6 ms** / `Content-Length:0` | 缓存命中，毫秒级；直链 host `sh01-httpdown.guangyacdn.com` |
| Range 1MB | HTTP 206 / TTFB 156ms / 10.36s / **0.10 MB/s** | 跟随 302 后直发 Range，正确返回 206 |
| Range 2MB | HTTP 206 / TTFB 168ms / 20.61s / **0.10 MB/s** | 与 1MB 同带宽，稳定 |

对照 OpenList（同文件）：逐层稳态 L2 76ms / L3 337ms（光鸭 19/55ms，**快 4–6 倍**）；302 解析 422ms（光鸭 6ms）；Range 两者都 ~0.10 MB/s（`sh01`/`sh03` 同为光鸭 CDN 节点）。

### 写速度（PUT 上传，本次新增）

在同一目录上传随机内容测试文件（避免秒传），`curl` 上报的 `speed_upload = size_upload / time_total` 为**端到端速度**（含后端取凭证 + 任务轮询固定开销）：

| 场景 | 大小 | HTTP | 用时(s) | 端到端速度 | 说明 |
|---|---|---|---|---|---|
| 小文件单次 PUT | 1 MB | 201 | 2.84 | 0.35 MB/s | `<1MB` 走单次 OSS PUT |
| 同内容不同名 | 1 MB | 201 | 2.99 | 0.34 MB/s | 预期秒传，实测无加速（后端未命中或仍需轮询） |
| 分片 PUT | 5 MB | 201 | 2.79 | 1.79 MB/s | `≥1MB` 走 5MB 分片 |
| 分片 PUT | 10 MB | 201 | 3.53 | 2.84 MB/s | 分片，固定开销被摊薄 |

**写入瓶颈结论**：PUT 耗时几乎与文件大小无关（1→10MB 仅 2.84→3.53s），说明延迟由**固定开销主导**——`get_res_center_token` 取凭证 + `#pollUpload` 每轮 `sleep(1500ms)` 轮询任务状态，每次写入至少等一轮。字节传输本身很快（10MB 相对 5MB 只多 0.74s，边际带宽约 6–7 MB/s）。小文件写慢是固定开销占比高，不是 OSS 带宽问题。

### 本次新发现问题：PUT 成功后新文件在缓存周期内不可见

测速时发现：4 次 PUT 均返回 **201**（实际全部写入成功，清缓存后 GET 均 302、目录列表可见），但**写入后立即 PROPFIND 看不到新文件、DELETE 返回 404**；执行一次 `clearAll` 后恢复正常。这对 rclone 上传后立即列目录/校验/删除的场景有影响。

根因（`src/cache.js` 的 `invalidate()` + `src/webdav.js` 的 `put()`）：
- `invalidate(path)` 通过 `nodeCache.get(parentPath)` 找父节点 fileId，再删对应的 `dirCache`（父目录列表缓存）。
- `put()` 里先 `invalidate(parent)` 把父目录从 `nodeCache` 删掉，紧接着 `invalidate(path)` 时父节点已不在 `nodeCache`，拿不到 fileId → **承载新文件的那个目录列表缓存没被清**，于是该目录后续 PROPFIND 仍返回旧列表、看不到新文件。
- 删除同理：`resolve(path)` 走旧列表找不到节点 → DELETE 404。清缓存后列表重建即恢复。

修复方向（未实施，需用户确认后递增版本打包）：`put()` 改为先 `invalidate(path)` 再 `invalidate(parent)`；或给 `MetaCache` 增加按 `parentNode.fileId` 直接删 `dirCache` 的方法，避免依赖已被删除的 `nodeCache`。

> 测试残留已清理：4 个 `__dav_bench_*.bin` 已 DELETE（204），清缓存后 GET 全 404、目录列表无残留。

## 测试对象

| 源 | 地址 | 账号 | 说明 |
|---|---|---|---|
| OpenList DAV | `http://192.168.0.20:6379/dav` | qilanweb | OpenList 挂载的夸克/光鸭/天翼网盘 |
| 光鸭 DAV | `http://192.168.0.20:5246/dav` | guangya / guangya123 | 本项目的 FPK 应用（302 直连模式；测速时为 1.0.14，优化后 1.0.15） |

测试文件：
- OpenList：`/dav/quark/红果影视 v1.2.0 去广告.apk`（53.9 MB）
- 光鸭：`/dav/来自：分享/亿连手机互联-...apk`（29.0 MB）

## 四项测试结果

| 指标 | OpenList (6379) | 光鸭 DAV (5246) | 胜出 |
|---|---|---|---|
| 目录 I/O（PROPFIND×5 平均） | 77 ms（12.9 req/s） | **19 ms（52.8 req/s）** | 光鸭，快约 4 倍 |
| 目录 I/O p95 | 84 ms | **19 ms** | 光鸭 |
| 首字节直链解析 | **381 ms** | 6019 ms | OpenList，快约 16 倍 |
| 顺序读取吞吐（平均） | **24.65 MB/s**（峰值 31.01） | 0.09 MB/s | OpenList，快约 270 倍 |
| Range 首段 1MB | **3.06 MB/s** | ~0（HTTP 200 但 0 字节） | OpenList |
| 并发读取 ×4 总吞吐 | **3.11 MB/s** | ~0 | OpenList |

## 关键发现

1. **读取速度差距巨大**：OpenList 顺序读取 24.65 MB/s，光鸭 DAV 仅 0.09 MB/s，相差约 270 倍。
2. **瓶颈在光鸭 CDN，不在本应用**：
   - 光鸭 DAV 的 302 直链正常生成，指向 `zjk02-httpdown.guangyacdn.com`；
   - 该 CDN 节点从本机网络下载稳定只有 ~0.10 MB/s；
   - 单连接 ~0.10 MB/s、4 连接并行合计也仅 ~0.11 MB/s —— 不是单连接限速，是该节点到本机整体带宽就慢；
   - CDN 域名 ping 47ms、443 端口可达，属于带宽/线路问题而非不通。
3. **"每次 GET 6 秒"的真实根因是 302 响应头 bug（非 token 刷新，1.0.15 已修）**：302 响应误带了文件的 `Content-Length`（30MB）但响应体为空，客户端一直等这个 body 到 keep-alive 5 秒超时；缓存本身正常（PROPFIND 19ms、url 缓存命中 23 次）。详见下方「优化结果」。
4. **Range 请求在光鸭源上失效（1.0.15 已修）**：代码把 `Range` 塞进 CDN 签名 URL 破坏了签名，导致返回 HTTP 200 但 0 字节。

## 会员状态与 CDN 通道（2026-12-17 核验）

**1. 不能从账号 token 本身可靠判断是不是会员**

- 短信登录返回的是 C 端 `access_token` / `refresh_token`；OpenList 官方 GuangYaPan 驱动只从登录响应读取 `access_token`、`refresh_token`、`token_type`、`expires_in`、`sub`，没有 `vip` / `member` / `level` 字段。
- `/v1/user/me` 在官方驱动里只用于校验身份并解析 `sub`，公开客户端也只把它当用户信息接口使用；没有公开的会员字段约定。
- 此前你给过的那串长 JWT 解出来是 `at_hash`、`aud`、`exp`、`iat`、`iss`、`meta`、`project_id`、`scope`、`sub`，没有 `vip` / `member` / `level` 等会员声明；而且那是 OIDC ID Token，不是本应用实际使用的 C 端 access_token。
- 结论：**不能靠解码 token 判断会员**。服务端能根据 token 识别账号权益，但客户端没有可靠的公开字段可用。

**2. 当前 302 模式本来就在走 CDN**

- `get_res_download_url` 返回的 `signedURL` 指向 `*.guangyacdn.com`；本应用的 302 模式直接把客户端重定向到这个签名 URL，下载流量已经走 CDN。
- 第三方客户端结构里出现过 `urlDuration`、`speedupSignature` 字段，但公开驱动没有说明其语义，OpenList 官方驱动也没有使用；不能据此构造"会员加速通道"请求。
- 结论：**没有可验证的"会员专用 CDN 通道开关"**。会员权益更可能体现在服务端签发的 URL 策略、高速流量额度或 CDN QoS 上，而不是应用可选的一个 endpoint。

**可落地做法**：会员状态如果要显示在 UI，应先拿到 `/v1/user/me` 或会员中心接口的脱敏原始响应，确认字段后再做只读判断；不能用 token 里的 claim 推断，也不要为了"加速"去伪造/改写 token。公开产品说明提到三方应用授权与高速权益属于会员体系，但这是权益说明，不是可通过 token claim 判断的接口约定。

## OPEN-API 列目录与直连模式核验（2026-12-17）

**结论：把列目录从 C 端改成 OPEN-API，不会提升文件/音频读取速度；最多只可能影响"冷目录列表"的延迟，而且当前缓存下不是瓶颈。**

- OpenList 官方 GuangYaPan 驱动（2026-12-17 主线源码）的做法与本应用一致：
  - `List()` 使用 C 端 `api.guangyapan.com/userres/v1/file/get_file_list`；
  - `Link()` 使用 C 端 `api.guangyapan.com/nd.bizuserres.s/v1/get_res_download_url`；
  - 没有调用 `dapi.guangyapan.com` 的 OPEN-API。
- OPEN-API 的公开能力是列目录、详情、重命名、预上传等元数据/写操作，**没有下载/直链接口**。音频文件字节仍然必须走 C 端 `get_res_download_url` 签发的 CDN 直链，列表接口换成 OPEN-API 不会改变音频传输路径。
- "小雅 AList / OpenList 302 直连"加速的本质是：服务器只做目录/鉴权，GET 返回 302 让播放器直连网盘/CDN，字节不经过 NAS。这一点本应用 1.0.15 已是该模式；音频读取慢与列目录 API 无关。
- 当前列目录实测：缓存命中 PROPFIND 约 19 ms，明显快于 OpenList 的 77 ms；把列表 API 换成 OPEN-API 没有可量化的必要。
- 影响音频速度的真实候选因素是**取链档位**：OpenList issue #3328（截至 2026-12-17 仍 open）报告 `get_res_download_url` 返回 `ms=1024, th=1024`，而客户端"生成直链"返回 `ms=104857600, th=104857600`，同节点同对象实测 4 KB/s vs 21 MB/s；另有评论称 10MB 以上文件会限速。该 issue 属于社区报告，不是官方 API 文档，且手动改签名参数会失效，不能直接照搬；只能作为后续抓包核验方向。

**可落地做法**：
1. 不为此切换列目录鉴权；保留 C 端列表 + 三层缓存 + 302 直连。
2. 若要排查音频慢，先对同一文件比较 `get_res_download_url` 与网页/客户端"生成直链"的 `ms/th/threshold` 和实测 Range 速度，确认是否存在限速档差异。
3. 只有确认官方可用的高带宽取链接口后，才新增可选"高速直链模式"；不能靠改 URL 参数伪造签名。

## 同一文件逐层对比：光鸭 DAV vs OpenList（2026-12-17）

前面「四项测试」用的是**两个不同的源文件**（OpenList 走夸克转码流、光鸭走光鸭 CDN），所以差异巨大。为公平对比，这次锁定**同一个文件**，分别经两个 DAV 访问，逐层测列表与读取。

**同一个文件**：`迷人的危险2025 - 偲雯.flac`（48.42 MB）
- 光鸭 DAV：`/dav/FnOS/music/C/偲雯/迷人的危险2025/迷人的危险2025 - 偲雯.flac`
- OpenList：`/dav/guangya/music/C/偲雯/迷人的危险2025/迷人的危险2025 - 偲雯.flac`
- 脚本：`bench_layers.py`（每层 PROPFIND×6 取冷/稳态 avg/p95；文件 Range 1MB/2MB）

### 逐层列表（PROPFIND Depth:1，稳态 avg）—— 光鸭全面更快

| 层级 | 光鸭 DAV (5246) | OpenList (6379) | 光鸭快 |
|---|---|---|---|
| L0 根 `/` | **11 ms** | 23 ms | 2.1× |
| L1 盘符 | **10 ms** | 14 ms | 1.4× |
| L2 `/music/`（28 条） | **18 ms** | 73 ms | 4.1× |
| L3 `/music/C/`（345 条） | **63 ms** | 323 ms | **5.1×** |
| L4 `/C/偲雯/` | **10 ms** | 16 ms | 1.6× |
| L5 `/偲雯/迷人的危险2025/` | **11 ms** | 15 ms | 1.4× |

大目录（345 条）差距最大：光鸭 63ms vs OpenList 323ms。列表层面光鸭 DAV 每层都更快。

### 同一文件读取 —— 两者几乎一样慢

| 指标 | 光鸭 DAV (5246) | OpenList (6379) |
|---|---|---|
| 302 解析延迟 | **9 ms** | 425 ms |
| 302 响应 `Content-Length` | **0（正确）** | 769（误带） |
| Location host | `sh01-httpdown.guangyacdn.com` | `sh01-httpdown.guangyacdn.com` |
| Range 1MB 用时 / 吞吐 | 10.35 s / **0.10 MB/s** | 10.73 s / 0.09 MB/s |
| Range 2MB 用时 / 吞吐 | 20.60 s / **0.10 MB/s** | 22.27 s / 0.09 MB/s |

### 结论

1. **文件字节流两者都慢，且慢在同一个地方**：两个 DAV 的 302 都指向同一个 CDN 节点 `sh01-httpdown.guangyacdn.com`，Range 吞吐都是 ~0.10 MB/s。说明**音频慢与用哪个 DAV 无关，瓶颈是光鸭 CDN 到本机的线路带宽**。之前「OpenList 快 270 倍」是因为那次 OpenList 测的是夸克源文件，不是同一个光鸭文件。
2. **列表光鸭 DAV 明显更快**：逐层都快，大目录快 5 倍；302 解析 9ms vs 425ms。
3. **光鸭 DAV 的 302 响应头已正确**（CL=0），OpenList 仍误带 CL=769 —— 这正是 1.0.15 修掉的那个问题，现在反向印证了。
4. **新发现：清缓存后首次 API 调用稳定 500**，预热一次后恢复。已做专项复测并定位根因，详见下节「冷启动首次 GET 500 专项复测」。

### 后续

- 提升这个 flac 的读取速度，换 DAV / 换列表接口都没用；唯一出路是让 CDN 签出更快的节点或高速档直链（见上方 issue #3328 核验），属于取链档位问题。
- 冷启动首次 500 已复测定位（token 刷新重试 bug），待修复。

## 冷启动首次 GET 500 专项复测（2026-12-17）

脚本：`bench_cold_get.py`。用 `POST /api/config` 传无效 mode（校验后 `changed=[]`，不改任何真实配置）触发 `cache.clearAll()`，制造干净冷启动；对同一文件做 6 轮冷 GET、预热对比、连续 GET。

### 复测数据

| 场景 | 结果 |
|---|---|
| A. 冷启动直接 GET（每轮 clearAll）×6 | **6/6 全 500**，body=`HTTP 401: {"code":117,"msg":"无效token"}`，耗时 ~200ms |
| B. 冷启动 → PROPFIND 预热父目录 → GET ×3 | 预热请求自身返回 500，但紧随的 GET **3/3 成功 302**（~1.3s，在建缓存） |
| C. 单次 clearAll 后连续 GET×5 | `[500, 302, 302, 302, 302]`，第 3 次起 9ms（缓存命中） |

规律：**clearAll 后第一次 API 调用必失败（PROPFIND 或 GET 都中招），失败这一次触发了 token 刷新，之后全部成功**。所以这不是偶发，是确定性 bug。

### 根因（已定位到代码行）

不是路径解析 bug。真正原因是 **401 自动刷新后重试沿用了旧请求头**：

1. `src/guangya.js` `#consumerHeaders()`（第 111 行）在调用 API **之前**就把 `authorization: Bearer ${this.token}` 固化进 header 对象。
2. `#post()`（第 184–187 行）遇到 401 会 `await this.refresh()` 更新 `this.token`，但重试调用 `this.#post(url, body, headers, {allowRefresh:false})` 传进去的 `headers` 还是调用前那一份——里面 `authorization` 仍是**旧 token**。
3. 用旧 token 重试 → 再次 401 → 抛 `HTTP 401 无效token` → WebDAV 层 500。
4. 客户端/下一次请求重新进入时，`#consumerHeaders()` 用刷新后的新 token 重新构造 header，于是成功。

之前观察到的 `Cannot read properties of null (reading 'isDir')` 是同一类首次失败在**列目录链路**的表现：`listAll` 因 401 抛错 → `MetaCache.resolve()` 第 147–148 行拿不到父节点但对 `null` 读 `.isDir`。两个报错同源，都是首次 401 刷新失败。

### 修复方向（待实施）

- `#post()` 在 401 刷新后，重试前**重建带新 token 的 headers**（不要复用旧 header 对象）。最稳妥是让调用方传一个 header 生成函数，或在 `#post` 内部对 `authorization` 用 `this.token` 覆盖。
- `MetaCache.resolve()` 第 148 行加空值保护：`if (!parent || !parent.isDir) return null;`。
- 修完需递增版本打包（约定 1.0.16+），并在飞牛实例验证「clearAll → 首次 GET 直接 302」。本次仅复测+定位，**未改代码、未打包**。

## 复测方法

```bash
cd /Volumes/娱乐/WorkBuddy/FeiniuOS/guangya-dav
python3 bench_dav.py                 # 完整测试（自动发现大文件）
python3 bench_dav.py --quick         # 快速验证
python3 bench_dav.py --concurrent 8 --propfind-n 20   # 自定义并发/循环次数
python3 bench_layers.py              # 同一文件逐层对比（光鸭 vs OpenList）
python3 bench_cold_get.py            # 冷启动首次 GET 500 专项复测（会自动 clearAll，不改真实配置）
python3 bench_write.py               # 同目录写入(PUT)测速：1/5/10MB，自动 DELETE 清理
```

## 优化结果（1.0.15，2026-12-17）

参考飞牛社区方案（STRM + 302 直连网关的响应头规范、内存直链缓存）后，定位并修复了应用侧两个确定性 bug，已在飞牛 5246 实机热更新验证：

| 指标 | 优化前 | 优化后 | 提升 |
|---|---|---|---|
| GET 302 响应（缓存命中） | ~6.0 s | **0.01 s** | ~600× |
| GET 302 响应（首次取直链） | ~6.3 s | 0.48 s | ~13× |
| Range 分段读取 | HTTP 200 / 0 字节 | **HTTP 206 / 正确字节** | 拖动播放恢复 |
| 完整 3MB 下载（含 CDN 拉取） | ~30.9 s | ~30.9 s | 无变化（受 CDN 限制） |

**修复内容**：
1. 302 响应 `Content-Length` 从文件大小改为 0，并设 `Connection: close` —— 消除客户端空等 keep-alive 超时的 6 秒。
2. 不再把客户端 Range 塞进 CDN 签名 URL（改用客户端跟随 302 后直发 Range 头）—— 恢复签名有效性与拖动播放。
3. proxy 模式转发时移除继承的错误 `Content-Length`，以实际上游为准。

**社区方案对照**：
- 社区验证 WebDAV/FUSE 直读原盘慢（144KB/s），302 直连 + STRM 是最优解；本应用已是 302 模式，本次修复的是 302 实现细节。
- 社区多例反馈"光鸭从第三方挂载仅 0.9MB/s 但官网正常"，与会员状态/CDN 节点线路相关 —— 这部分是 CDN 侧因素，应用侧无法优化。

## 建议

> 注：以下第 1 条针对的是「OpenList 夸克源 vs 光鸭源」两个**不同文件**的历史场景；同一光鸭文件的对比请以「同一文件逐层对比」章节为准（两者都 ~0.10 MB/s）。

- 影视播放若走的是 OpenList 夸克转码流源文件，优先用 **OpenList (6379)** 源，读取速度快 270 倍（夸克转码流）。
- 光鸭 DAV (5246) 的目录扫描快（缓存命中 19ms），适合做文件浏览/列目录；1.0.15 后每请求固定开销已从 6 秒降到毫秒级，rclone 分块读取场景受益最大。
- 光鸭源实际下载带宽取决于 CDN 节点线路与账号会员状态；追求流畅播放建议走 STRM 直链 + 光鸭官方直连网关，或在网络环境更好的服务器侧访问。
