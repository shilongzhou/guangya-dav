/**
 * smoke.mjs — 冒烟测试（无需真实光鸭账号）
 * 验证：1) OPEN-API 签名算法  2) 路径规范化  3) WebDAV OPTIONS/PROPFIND/GET 行为
 * 用 mock client 注入假数据，启动真实 HTTP 服务跑一遍。
 */
import http from 'node:http';
import assert from 'node:assert/strict';
import { openApiSign, normalizeNode, normalizePhone, GuangyaClient } from '../src/guangya.js';
import { MetaCache } from '../src/cache.js';
import { WebDAVHandler } from '../src/webdav.js';
import { hasCredentialChange, applyCredentialChange, credentialPatch } from '../src/credential.js';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const here = path.dirname(fileURLToPath(import.meta.url));

// ---- 1. 签名算法：与文档公式一致，可复算 ----
const id = 'test_id', secret = 'test_secret', nonce = 'abcdef0123456789', ts = '1700000000';
const src = `client_id=${id}&client_secret=${secret}&nonce=${nonce}&timestamp=${ts}`;
import { createHash } from 'node:crypto';
const expect = createHash('sha512')
  .update(createHash('md5').update(src).digest())
  .digest('hex').toLowerCase();
assert.equal(openApiSign(id, secret, nonce, ts), expect, 'OPEN-API 签名算法不匹配');
console.log('✓ OPEN-API 签名算法');

// ---- 1b. 手机号规范化（短信登录用） ----
assert.equal(normalizePhone('13800138000'), '+8613800138000');
assert.equal(normalizePhone('+86 138-0013-8000'), '+8613800138000');
assert.equal(normalizePhone('8613800138000'), '+8613800138000');
assert.equal(normalizePhone('abc'), '');
console.log('✓ 手机号规范化');

// ---- 1c. 短信登录四步流程（mock 官方接口，不联网） ----
{
  const originalFetch = globalThis.fetch
  const seen = []
  globalThis.fetch = async (url, opts) => {
    seen.push(String(url))
    const u = String(url)
    let payload = {}
    if (u.endsWith('/v1/shield/captcha/init')) payload = { captcha_token: 'cap123' }
    else if (u.endsWith('/v1/auth/verification')) payload = { verification_id: 'vid123' }
    else if (u.endsWith('/v1/auth/verification/verify')) payload = { verification_token: 'vtok123' }
    else if (u.endsWith('/v1/auth/signin')) payload = { access_token: 'at123', refresh_token: 'rt123', expires_in: 7200 }
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    let saved = null
    const c = new GuangyaClient({ onTokenChange: (t) => { saved = t } })
    const started = await c.loginSmsStart('13800138000')
    assert.equal(started.phone, '+8613800138000')
    assert.equal(started.captchaToken, 'cap123')
    assert.equal(started.verificationId, 'vid123')
    await c.loginSmsFinish({ ...started, code: '123456' })
    assert.equal(seen.length, 4, '应依次调用 4 个认证接口')
    assert.equal(c.token, 'at123')
    assert.equal(c.refreshToken, 'rt123')
    assert.equal(saved.accessToken, 'at123', '登录成功后应触发 token 持久化回调')
    console.log('✓ 短信登录四步流程（mock）')
  } finally {
    globalThis.fetch = originalFetch
  }
}

// ---- 1d. listAll 返回值必须与 MetaCache.children 期望一致（回归 500 错误） ----
{
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/userres/v1/file/get_file_list')) {
      return new Response(JSON.stringify({
        code: 0,
        data: { list: [{ fileId: 'f9', fileName: 'a.mp4', fileSize: 10, resType: 1 }], total: 1 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error('unexpected fetch: ' + url)
  }
  try {
    const c = new GuangyaClient({ accessToken: 'fake' })
    const all = await c.listAll('')
    assert.ok(Array.isArray(all.list), 'listAll 应返回 { list, total }')
    assert.equal(all.total, 1)
    const cache = new MetaCache(c, { dirTtlMs: 1000 })
    const children = await cache.children('')
    assert.equal(children.length, 1)
    assert.equal(children[0].name, 'a.mp4')
    console.log('✓ listAll 返回结构与缓存一致')
  } finally {
    globalThis.fetch = originalFetch
  }
}

// ---- 1e. 下载直链必须识别 data.signedURL（回归 GET 500 错误） ----
{
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    if (String(url).includes('/get_res_download_url')) {
      return new Response(JSON.stringify({
        msg: 'success',
        data: { signedURL: 'https://cdn.example.com/dl?fid=abc', urlDuration: 21600 },
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    throw new Error('unexpected fetch: ' + url)
  }
  try {
    const c = new GuangyaClient({ accessToken: 'fake' })
    const got = await c.downloadUrl('f1')
    assert.equal(got.url, 'https://cdn.example.com/dl?fid=abc', '应识别 data.signedURL 字段')
    console.log('✓ downloadUrl 识别 data.signedURL')
  } finally {
    globalThis.fetch = originalFetch
  }
}

// ---- 1f. 上传凭证字段形态回归（对照 OpenList 官方 util.go getUploadToken） ----
// 私有方法无法直测，走完整 uploadBuffer 流程：mock 取凭证 → OSS PUT → 任务轮询。
{
  const originalFetch = globalThis.fetch
  let ossPutUrl = ''
  const okResp = (payload) => new Response(JSON.stringify(payload), {
    status: 200, headers: { 'content-type': 'application/json' },
  })
  async function runUpload(tokenResp, expectOssPut) {
    ossPutUrl = ''
    globalThis.fetch = async (url, opts) => {
      const u = String(url)
      if (u.includes('/get_res_center_token')) return okResp(tokenResp)
      if (u.includes('/get_info_by_task_id')) return okResp({ code: 0, data: { fileId: 'newFid' } })
      // OSS PUT/POST：记录 URL，返回带 etag 的成功响应
      ossPutUrl = u
      return new Response('', { status: 200, headers: { etag: '"abc123"' } })
    }
    try {
      const c = new GuangyaClient({ accessToken: 'fake' })
      const info = await c.uploadBuffer(Buffer.from('hello world'), 'a.txt', '')
      assert.equal(info.fileId, 'newFid', '上传完成应以 data.fileId 为判据')
      if (expectOssPut) {
        assert.ok(ossPutUrl.startsWith('https://'), 'OSS endpoint 应补全 https: ' + ossPutUrl)
      } else {
        assert.equal(ossPutUrl, '', '秒传不应发起 OSS 上传')
      }
      return ossPutUrl
    } finally {
      globalThis.fetch = originalFetch
    }
  }

  try {
    // 形态1：官方顶层凭证（无 creds）—— 之前只认 creds 会失败
    const url1 = await runUpload({
      msg: 'success',
      data: {
        taskId: 't1', objectPath: 'obj/a.txt', bucketName: 'gybucket',
        endPoint: 'oss-cn-hangzhou.aliyuncs.com', // 无 fullEndPoint，走回退并补 https
        accessKeyID: 'AK_TOP', secretAccessKey: 'SK_TOP', sessionToken: 'ST_TOP',
      },
    }, true)
    assert.ok(url1.includes('oss-cn-hangzhou.aliyuncs.com'), '应回退到 endPoint 字段')
    console.log('✓ 上传凭证：顶层字段 + endPoint 回退 + https 补全')

    // 形态2：嵌套 creds 凭证（旧形态仍兼容）
    await runUpload({
      msg: 'success',
      data: {
        taskId: 't2', objectPath: 'obj/b.txt', bucketName: 'gybucket',
        fullEndPoint: 'https://gybucket.oss-cn-shanghai.aliyuncs.com',
        creds: { accessKeyID: 'AK_NEST', secretAccessKey: 'SK_NEST', sessionToken: 'ST_NEST' },
      },
    }, true)
    console.log('✓ 上传凭证：creds 嵌套形态兼容')

    // 形态3：秒传 code=156 无凭证，跳过 OSS
    await runUpload({ code: 156, msg: '上传已完成', data: { taskId: 't3' } }, false)
    console.log('✓ 上传秒传：code=156 跳过 OSS 直等任务')
  } finally {
    globalThis.fetch = originalFetch
  }
}

// ---- 1f2. 401 刷新后必须用新 token 重建鉴权头重试（1.0.16 回归） ----
{
  const originalFetch = globalThis.fetch
  const seenAuth = []
  globalThis.fetch = async (url, opts) => {
    const u = String(url)
    if (u.includes('/v1/auth/token')) {
      // refresh 接口：返回新 token
      return new Response(JSON.stringify({ access_token: 'NEW', refresh_token: 'rt2', expires_in: 7200 }),
        { status: 200, headers: { 'content-type': 'application/json' } })
    }
    // 业务接口：只有带新 token 才成功，旧 token 返回 401
    const hdrs = opts?.headers || {}
    const auth = String(hdrs.authorization || hdrs.get?.('authorization') || '')
    seenAuth.push(auth)
    if (auth !== 'Bearer NEW') {
      return new Response(JSON.stringify({ code: 117, msg: '无效token' }),
        { status: 401, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ code: 0, data: { list: [], total: 0 } }),
      { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const c = new GuangyaClient({ accessToken: 'OLD', refreshToken: 'rt1', netRetries: 0 })
    const r = await c.listFiles('', {})
    assert.deepEqual(seenAuth, ['Bearer OLD', 'Bearer NEW'],
      '401 后重试必须带刷新后的新 token，不能沿用旧 token')
    assert.deepEqual(r, { list: [], total: 0 })
    console.log('✓ 401 刷新后重建鉴权头重试')
  } finally {
    globalThis.fetch = originalFetch
  }
}

// ---- 1f3. 并发 401 只刷新一次（OpenList refreshMu / singleflight 对齐，1.0.17 回归） ----
{
  const originalFetch = globalThis.fetch
  let refreshCalls = 0
  let refreshReady
  const refreshGate = new Promise((r) => { refreshReady = r })
  globalThis.fetch = async (url, opts) => {
    const u = String(url)
    if (u.includes('/v1/auth/token')) {
      refreshCalls++
      await refreshGate // 放大刷新窗口，制造并发 401 同时抵达
      return new Response(JSON.stringify({ access_token: 'NEW', refresh_token: 'rt2', expires_in: 7200 }),
        { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const hdrs = opts?.headers || {}
    const auth = String(hdrs.authorization || hdrs.get?.('authorization') || '')
    if (auth !== 'Bearer NEW') {
      return new Response(JSON.stringify({ code: 117, msg: '无效token' }),
        { status: 401, headers: { 'content-type': 'application/json' } })
    }
    return new Response(JSON.stringify({ code: 0, data: { list: [], total: 0 } }),
      { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const c = new GuangyaClient({ accessToken: 'OLD', refreshToken: 'rt1', netRetries: 0 })
    const calls = Array.from({ length: 6 }, () => c.listFiles('', {}))
    // 等所有请求都发出并卡在 refresh 上，再放行
    await new Promise((r) => setTimeout(r, 50))
    refreshReady()
    const results = await Promise.all(calls)
    assert.equal(refreshCalls, 1, `并发 401 应只 refresh 一次，实际 ${refreshCalls} 次`)
    for (const r of results) assert.deepEqual(r, { list: [], total: 0 })
    console.log('✓ 并发 401 只刷新一次（singleflight）')
  } finally {
    globalThis.fetch = originalFetch
  }
}

// ---- 1f4. tokenExpiresAt 临近过期时请求前主动刷新（避免每次靠 401） ----
{
  const originalFetch = globalThis.fetch
  let refreshCalls = 0
  globalThis.fetch = async (url, opts) => {
    const u = String(url)
    if (u.includes('/v1/auth/token')) {
      refreshCalls++
      return new Response(JSON.stringify({ access_token: 'FRESH', refresh_token: 'rt9', expires_in: 7200 }),
        { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const hdrs = opts?.headers || {}
    const auth = String(hdrs.authorization || hdrs.get?.('authorization') || '')
    assert.equal(auth, 'Bearer FRESH', '请求前应主动用新 token，不应带旧 token 发出')
    return new Response(JSON.stringify({ code: 0, data: { list: [], total: 0 } }),
      { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    // 设置一个马上过期的 token（30 秒后），应触发请求前刷新而非 401
    const c = new GuangyaClient({
      accessToken: 'SOON', refreshToken: 'rt8', netRetries: 0,
      tokenExpiresAt: Math.floor(Date.now() / 1000) + 30,
    })
    const r = await c.listFiles('', {})
    assert.equal(refreshCalls, 1, '临近过期应请求前主动刷新一次')
    assert.deepEqual(r, { list: [], total: 0 })
    console.log('✓ token 临近过期请求前主动刷新')
  } finally {
    globalThis.fetch = originalFetch
  }
}

// ---- 1g. refresh 必须识别 error/error_description 错误信封（auth 接口不用 code） ----
{
  const originalFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(JSON.stringify({
    error: 'invalid_grant', error_description: 'refresh token expired',
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  try {
    const c = new GuangyaClient({ refreshToken: 'expired' })
    let threw = false
    try { await c.refresh(); } catch (e) { threw = true; assert.match(e.message, /invalid_grant|expired/); }
    assert.ok(threw, 'refresh 遇到 error 信封应抛错，不能静默吞掉')
    console.log('✓ refresh 识别 error 错误信封')
  } finally {
    globalThis.fetch = originalFetch
  }
}

// ---- 2. 路径规范化 ----
assert.equal(MetaCache.normalizePath('/电影/../剧集/a.mp4'), '/剧集/a.mp4');
assert.equal(MetaCache.parentPath('/a/b/c.mp4'), '/a/b');
assert.equal(MetaCache.joinPath('/', 'x'), '/x');
console.log('✓ 路径规范化');

// ---- 3. mock client + 真实 HTTP 服务 ----
const files = {
  '': [
    normalizeNode({ fileId: 'd1', fileName: '电影', resType: 2 }),
    normalizeNode({ fileId: 'f1', fileName: 'test.mp4', fileSize: 12345, resType: 1, utime: 1700000000 }),
  ],
  d1: [
    normalizeNode({ fileId: 'f2', fileName: 'movie.mkv', fileSize: 999, resType: 1 }),
  ],
};
const mockClient = {
  hasConsumer: true,
  async listAll(pid) { return { list: files[pid] || [], total: (files[pid] || []).length }; },
  async downloadUrl(fid) { return { url: `https://cdn.example.com/${fid}?sign=x`, headers: {} }; },
};
const cache = new MetaCache(mockClient, { dirTtlMs: 60000, urlTtlMs: 60000 });
const dav = new WebDAVHandler(cache, {
  prefix: '/dav', user: 'u', password: 'p', authRequired: true,
  allowWrite: false, mode: 'redirect',
});

const server = http.createServer((req, res) => dav.handle(req, res));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const base = `http://127.0.0.1:${port}`;
const auth = 'Basic ' + Buffer.from('u:p').toString('base64');

function req(path, method = 'GET', headers = {}) {
  return fetch(base + path, { method, headers: { authorization: auth, ...headers }, redirect: 'manual' });
}

// 未认证应 401
let r = await fetch(base + '/dav/', { redirect: 'manual' });
assert.equal(r.status, 401, '未认证应返回 401');
console.log('✓ Basic 认证拦截');

// OPTIONS
r = await req('/dav/', 'OPTIONS');
assert.equal(r.status, 200);
assert.match(r.headers.get('dav'), /1,2/);
console.log('✓ OPTIONS');

// PROPFIND 根目录 Depth:1
r = await req('/dav/', 'PROPFIND', { Depth: '1' });
assert.equal(r.status, 207);
const xml = await r.text();
assert.match(xml, /multistatus/);
assert.match(xml, /test\.mp4/);
assert.match(xml, /电影/);
assert.match(xml, /<D:collection\/>/);
console.log('✓ PROPFIND 列目录 XML');

// PROPFIND 子目录
r = await req('/dav/' + encodeURIComponent('电影'), 'PROPFIND', { Depth: '1' });
assert.equal(r.status, 207);
assert.match(await r.text(), /movie\.mkv/);
console.log('✓ PROPFIND 子目录 + 中文路径');

// HEAD 取属性
r = await req('/dav/test.mp4', 'HEAD');
assert.equal(r.status, 200);
assert.equal(r.headers.get('content-length'), '12345');
assert.equal(r.headers.get('accept-ranges'), 'bytes');
console.log('✓ HEAD 属性');

// GET 应 302 到 CDN 直链
r = await req('/dav/test.mp4', 'GET');
assert.equal(r.status, 302, 'GET 应返回 302 直链');
assert.match(r.headers.get('location'), /cdn\.example\.com\/f1/);
console.log('✓ GET 302 直连 CDN（I/O 优化核心）');

// 回归：302 响应体为空，Content-Length 必须为 0（否则客户端等 body 到 keep-alive 超时 ~6s）
assert.equal(r.headers.get('content-length'), '0', '302 的 Content-Length 必须为 0，避免 6 秒挂起');
console.log('✓ 302 Content-Length=0（修复每次 GET 白等 6 秒）');

// 回归：带 Range 时不得改写 CDN 签名直链（塞 query 会破坏签名 → 200 但 0 字节拖动失效）
r = await req('/dav/test.mp4', 'GET', { Range: 'bytes=0-1023' });
assert.equal(r.status, 302);
assert.equal(
  r.headers.get('location'),
  'https://cdn.example.com/f1?sign=x',
  'Range 请求下 Location 必须原样保留签名直链，不得塞入 Range 参数',
);
console.log('✓ Range 不篡改 CDN 签名 URL（修复拖动播放 0 字节）');

// 不存在的文件 404
r = await req('/dav/nope.mp4', 'GET');
assert.equal(r.status, 404);
console.log('✓ 404 处理');

// ---- 4. 写入后立即可见（PUT → PROPFIND → DELETE，1.0.17 回归） ----
// 旧 bug：put() 先 invalidate(parent) 删了父节点，随后 invalidate(path) 拿不到父
// fileId，目录列表缓存不清 → 新文件在缓存周期内看不到、DELETE 404。
{
  const wfiles = {
    '': [normalizeNode({ fileId: 'dir1', fileName: '相册', resType: 2 })],
    dir1: [],
  }
  const wclient = {
    hasConsumer: true,
    async listAll(pid) { return { list: wfiles[pid] || [], total: (wfiles[pid] || []).length }; },
    async uploadBuffer(buf, name, parentId) {
      const fid = 'new_' + name
      const parent = parentId || ''
      wfiles[parent] = wfiles[parent] || []
      wfiles[parent].push(normalizeNode({ fileId: fid, fileName: name, fileSize: buf.length, resType: 1 }))
      return { data: { fileId: fid } }
    },
    async deleteFiles(ids) {
      for (const k of Object.keys(wfiles)) wfiles[k] = wfiles[k].filter((n) => !ids.includes(n.fileId))
    },
    async downloadUrl(fid) { return { url: `https://cdn.example.com/${fid}`, headers: {} }; },
  }
  const wcache = new MetaCache(wclient, { dirTtlMs: 600000, urlTtlMs: 600000, nodeTtlMs: 600000 })
  const wdav = new WebDAVHandler(wcache, {
    prefix: '/dav', user: 'u', password: 'p', authRequired: true, allowWrite: true, mode: 'redirect',
  })
  const wserver = http.createServer((rq, rs) => wdav.handle(rq, rs))
  await new Promise((r) => wserver.listen(0, '127.0.0.1', r))
  const wbase = `http://127.0.0.1:${wserver.address().port}`
  const wreq = (p, m, h = {}, body) => fetch(wbase + p, {
    method: m, headers: { authorization: auth, ...h }, body, redirect: 'manual',
  })

  try {
    // 先列目录建立缓存
    let pr = await wreq('/dav/' + encodeURIComponent('相册'), 'PROPFIND', { Depth: '1' })
    assert.equal(pr.status, 207)
    assert.doesNotMatch(await pr.text(), /new.txt/, '初始不应有新文件')

    // PUT 写入新文件
    pr = await wreq('/dav/' + encodeURIComponent('相册') + '/new.txt', 'PUT', {}, 'hello')
    assert.equal(pr.status, 201, 'PUT 应成功')

    // 关键回归：写入后立即列目录必须看到新文件（不清缓存）
    pr = await wreq('/dav/' + encodeURIComponent('相册'), 'PROPFIND', { Depth: '1' })
    assert.equal(pr.status, 207)
    const body = await pr.text()
    assert.match(body, /new\.txt/, '写入后应立即在 PROPFIND 中看到新文件（缓存必须失效）')
    console.log('✓ PUT 后新文件立即可见')

    // 关键回归：写入后立即 DELETE 应成功（不报 404）
    pr = await wreq('/dav/' + encodeURIComponent('相册') + '/new.txt', 'DELETE')
    assert.equal(pr.status, 204, `写入后 DELETE 应成功，实际 ${pr.status}`)
    console.log('✓ PUT 后新文件可立即删除')
  } finally {
    await new Promise((r) => wserver.close(r))
  }
}

await new Promise((r) => server.close(r));

// ---- 配置保存不得回滚内存里已刷新的 token（回归 "每次访问 token 失败" 放大器） ----
{
  // 场景：client 内存里的 token 已被 refresh() 刷成新值，磁盘 cfg 仍是旧值。
  // 用户只改 mode（changed 不含凭证），保存后必须保留内存新 token 与过期时间。
  const client = { token: 'NEW_TOKEN', refreshToken: 'NEW_RT', tokenExpiresAt: 1800000000 };
  const cfg = { accessToken: 'OLD_TOKEN', refreshToken: 'OLD_RT', tokenExpiresAt: 0 };
  assert.equal(hasCredentialChange({ mode: 'proxy' }), false);
  const replaced = applyCredentialChange({ client, cfg, changed: { mode: 'proxy' } });
  assert.equal(replaced, false);
  assert.equal(client.token, 'NEW_TOKEN', '只改无关配置时不得回滚内存新 token');
  assert.equal(client.refreshToken, 'NEW_RT', '只改无关配置时不得回滚内存新 refreshToken');
  assert.equal(client.tokenExpiresAt, 1800000000, '只改无关配置时不得清空过期时间');
  console.log('✓ 保存无关配置不回滚已刷新 token');

  // 场景：用户确实提交了新凭证，必须覆盖内存 token 并把过期时间归零重算。
  const c2 = { token: 'OLD', refreshToken: 'OLD_RT', tokenExpiresAt: 1800000000 };
  const cfg2 = { accessToken: 'SUBMITTED_AT', refreshToken: 'SUBMITTED_RT' };
  assert.equal(hasCredentialChange({ accessToken: 'SUBMITTED_AT' }), true);
  const r2 = applyCredentialChange({ client: c2, cfg: cfg2, changed: { accessToken: 'SUBMITTED_AT' } });
  assert.equal(r2, true);
  assert.equal(c2.token, 'SUBMITTED_AT', '提交新 token 必须覆盖内存值');
  assert.equal(c2.refreshToken, 'OLD_RT', '未提交 refreshToken 时应保留旧值');
  assert.equal(c2.tokenExpiresAt, 0, '换凭证后过期时间应归零待重算');
  console.log('✓ 提交新凭证才覆盖 token 并归零过期时间');
}

// ---- guard.sh write_config 全量重写配置时必须保留 tokenExpiresAt ----
{
  const guard = fs.readFileSync(path.join(here, '..', 'fpk', 'app.guangyadav', 'cmd', 'guard.sh'), 'utf8');
  assert.match(guard, /tokenExpiresAt:\s*Number\(cur\.tokenExpiresAt/,
    'write_config 必须保留 tokenExpiresAt，否则飞牛配置回调会抹掉过期时间');
  console.log('✓ guard.sh write_config 保留 tokenExpiresAt');
}

// ---- 短信登录/refresh 回写必须包含 tokenExpiresAt（落盘补丁统一） ----
{
  const patch = credentialPatch({ token: 'AT', refreshToken: 'RT', tokenExpiresAt: 1800000000 });
  assert.deepEqual(patch, { accessToken: 'AT', refreshToken: 'RT', tokenExpiresAt: 1800000000 },
    '凭证补丁必须含过期时间，否则重启后退回 401 兜底');
  const partial = credentialPatch({ token: 'AT', refreshToken: '', tokenExpiresAt: 0 });
  assert.deepEqual(partial, { accessToken: 'AT' }, '无 refreshToken/过期时间时不应写入空字段');
  console.log('✓ 凭证落盘补丁含 tokenExpiresAt');

  // 默认回写开启：server loadConfig 缺省 true，显式 false 保留
  const srv = fs.readFileSync(path.join(here, '..', 'src', 'server.js'), 'utf8');
  assert.match(srv, /refreshWriteBack:\s*file\.refreshWriteBack \?\? true/, 'loadConfig 缺省应开启回写');
  const cfgEx = JSON.parse(fs.readFileSync(path.join(here, '..', 'config.example.json'), 'utf8'));
  assert.equal(cfgEx.refreshWriteBack, true, 'config.example 默认应开启回写');
  console.log('✓ refreshWriteBack 缺省开启（显式 false 仍可关闭）');
}

console.log('\n全部冒烟测试通过 ✅');
