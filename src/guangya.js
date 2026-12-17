/**
 * guangya.js — 光鸭云盘 API 客户端
 *
 * 两套鉴权并存（这是本应用能跑通的关键，务必理解）:
 *
 *  1) consumer（C 端 API, api.guangyapan.com / account.guangyapan.com）
 *     - 手机号短信登录拿到 access_token + refresh_token
 *     - 有「获取下载直链」接口 get_res_download_url  ★ WebDAV 读文件必须用它
 *     - 官方 OPEN-API 文档里没有下载接口，所以只读挂载必须靠 C 端 token
 *
 *  2) openapi（官方开发者 API, dapi.guangyapan.com）
 *     - client_id + client_secret, 请求头 sign = hexLower(SHA512(MD5(srcStr)))
 *     - srcStr = "client_id=" + id + "&client_secret=" + secret
 *                + "&nonce=" + nonce + "&timestamp=" + ts
 *     - 能力：列目录 / 文件详情 / 重命名 / 预上传 / TOKEN 上传
 *     - 没有下载直链，只能做元数据；拿不到文件时会自动回落到 consumer
 *
 * 只依赖 Node.js ≥ 18 内置模块（fetch / crypto），零第三方依赖。
 */

import { createHash, createHmac, randomBytes } from 'node:crypto';

const ACCOUNT_BASE = 'https://account.guangyapan.com';
const API_BASE = 'https://api.guangyapan.com';
const OPEN_BASE = 'https://dapi.guangyapan.com';
const CLIENT_ID = 'aMe-8VSlkrbQXpUR'; // C 端 Web 使用的 client_id
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function hex(bytes) {
  return Buffer.from(bytes).toString('hex');
}

function traceparent() {
  return `00-${hex(randomBytes(16))}-${hex(randomBytes(8))}-01`;
}

function did() {
  return hex(randomBytes(16));
}

/** 手机号统一成 E.164：13800138000 → +8613800138000，+86 138... 原样保留 */
export function normalizePhone(input) {
  const s = String(input || '').replace(/[\s\-()]/g, '');
  if (!s || !/^\+?\d{7,15}$/.test(s)) return '';
  if (s.startsWith('00')) return '+' + s.slice(2);
  if (s.startsWith('+')) return s;
  if (/^1\d{10}$/.test(s)) return '+86' + s;
  if (/^86\d{11}$/.test(s)) return '+' + s;
  return '+' + s;
}

/** 官方 OPEN-API 签名：MD5 得 16 字节二进制 → SHA512 → 小写 hex */
export function openApiSign(clientId, clientSecret, nonce, timestamp) {
  const src =
    'client_id=' + clientId +
    '&client_secret=' + clientSecret +
    '&nonce=' + nonce +
    '&timestamp=' + timestamp;
  const md5raw = createHash('md5').update(src, 'utf8').digest();
  return createHash('sha512').update(md5raw).digest('hex').toLowerCase();
}

export class GuangyaError extends Error {
  constructor(message, { code, status, raw } = {}) {
    super(message);
    this.name = 'GuangyaError';
    this.code = code;
    this.status = status;
    this.raw = raw;
  }
}

/**
 * @param {object} cfg
 * @param {string} [cfg.accessToken]  C 端 access_token
 * @param {string} [cfg.refreshToken] C 端 refresh_token
 * @param {string} [cfg.clientId]     官方 OPEN-API client_id
 * @param {string} [cfg.clientSecret] 官方 OPEN-API client_secret
 * @param {number} [cfg.timeoutMs]    单次请求超时
 * @param {number} [cfg.netRetries]   仅网络层错误重试次数
 */
export class GuangyaClient {
  // 并发刷新保护（对齐 OpenList 官方驱动的 refreshMu）：同一时刻只允许一次
  // refresh 在飞，其余请求共享同一个 Promise。光鸭 refresh_token 可能一次性
  // 轮换，多个请求各自刷新会互相踩踏，导致"每次访问文件 token 失败"。
  #refreshInflight = null;

  constructor(cfg = {}) {
    this.token = cfg.accessToken || '';
    this.refreshToken = cfg.refreshToken || '';
    this.clientId = cfg.clientId || '';
    this.clientSecret = cfg.clientSecret || '';
    // 持久化过的过期时间（秒级 unix 时间戳）；0 表示未知，靠 401 兜底刷新
    this.tokenExpiresAt = Number(cfg.tokenExpiresAt || 0);
    this.deviceId = did();
    this.nonce = did();
    this.timeoutMs = cfg.timeoutMs || 20000;
    this.netRetries = cfg.netRetries ?? 2;
    this.onTokenChange = cfg.onTokenChange || null; // (tokens) => void 持久化回调
    this.lastAuthMode = null;
  }

  get hasConsumer() {
    return Boolean(this.token || this.refreshToken);
  }

  get hasOpenApi() {
    return Boolean(this.clientId && this.clientSecret);
  }

  // ------------------------------------------------------------- http core

  #consumerHeaders(extra = {}) {
    return {
      accept: 'application/json, text/plain, */*',
      authorization: `Bearer ${this.token}`,
      did: this.nonce,
      dt: '4',
      origin: 'https://www.guangyapan.com',
      referer: 'https://www.guangyapan.com/',
      'user-agent': UA,
      traceparent: traceparent(),
      ...extra,
    };
  }

  #accountHeaders(extra = {}) {
    return {
      accept: '*/*',
      origin: 'https://www.guangyapan.com',
      referer: 'https://www.guangyapan.com/',
      'user-agent': UA,
      'x-client-id': CLIENT_ID,
      'x-client-version': '0.0.1',
      'x-device-id': this.deviceId,
      'x-device-model': 'chrome%2F126.0.0.0',
      'x-device-name': 'PC-Chrome',
      'x-net-work-type': 'NONE',
      'x-os-version': 'MacIntel',
      'x-platform-version': '1',
      'x-protocol-version': '301',
      'x-provider-name': 'NONE',
      'x-sdk-version': '9.0.2',
      traceparent: traceparent(),
      ...extra,
    };
  }

  #openHeaders() {
    const ts = Math.floor(Date.now() / 1000).toString();
    // nonce 要求 16~32 位随机串且每请求唯一
    const nonce = hex(randomBytes(16)); // 32 位
    const sign = openApiSign(this.clientId, this.clientSecret, nonce, ts);
    return {
      accept: 'application/json, text/plain, */*',
      'content-type': 'application/json',
      client_id: this.clientId,
      nonce,
      timestamp: ts,
      sign,
      origin: 'https://www.guangyapan.com',
      referer: 'https://www.guangyapan.com/',
      'user-agent': UA,
      traceparent: traceparent(),
    };
  }

  /**
   * 请求前确保 C 端 token 有效（对齐 OpenList ensureAccessToken + 提前刷新）。
   * - token 为空但有 refresh_token：先刷新；
   * - tokenExpiresAt 已知且距到期不足 60s：提前刷新，避免用到过期 token 才 401。
   * 只对带 Bearer 的 consumer 请求生效，account/openapi 请求不触发。
   * 并发合并由 #refreshSingleflight 保证，不会重复刷新。
   */
  async #ensureFreshToken(headers) {
    if (!headers || typeof headers.authorization !== 'string') return headers;
    if (!headers.authorization.startsWith('Bearer ')) return headers;
    if (!this.refreshToken) return headers;
    const nearExpiry = this.tokenExpiresAt > 0 &&
      this.tokenExpiresAt * 1000 - Date.now() < 60 * 1000;
    if (this.token && !nearExpiry) return headers;
    await this.#refreshSingleflight();
    return { ...headers, authorization: `Bearer ${this.token}` };
  }

  /** singleflight 刷新：并发请求共享一次 refresh，结果写回 token 并持久化 */
  #refreshSingleflight() {
    if (!this.#refreshInflight) {
      this.#refreshInflight = this.refresh().finally(() => { this.#refreshInflight = null; });
    }
    return this.#refreshInflight;
  }

  async #post(url, body, headers, { allowRefresh = true, retries = this.netRetries } = {}) {
    const NET = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT'];
    let lastErr;
    // 请求前主动确保 token 新鲜，减少"带过期 token 发请求→401→刷新→重试"的往返。
    // 用 allowRefresh 兜住刷新接口自身，避免递归。
    if (allowRefresh && headers && String(headers.authorization || '').startsWith('Bearer ')) {
      headers = await this.#ensureFreshToken(headers);
    }
    for (let attempt = 0; attempt <= retries; attempt++) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify(body || {}),
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        const text = await res.text();
        let json;
        try { json = text ? JSON.parse(text) : {}; } catch { json = { raw: text }; }

        if (res.status === 401 && allowRefresh && this.refreshToken) {
          // 并发请求共享一次刷新（singleflight），避免各自 refresh 踩踏轮换的
          // refresh_token。刷新成功后 tokenExpiresAt 会更新，后续请求走提前刷新。
          await this.#refreshSingleflight();
          // refresh() 已更新 this.token；重试必须重建鉴权头，不能沿用调用方
          // 预先构造的 headers（里面的 authorization 还是旧 token）——否则用旧
          // token 重试会再次 401，导致 token 过期/清缓存后首次请求直接抛 HTTP 401。
          const retryHeaders = { ...headers };
          if (Object.prototype.hasOwnProperty.call(retryHeaders, 'authorization')) {
            retryHeaders.authorization = `Bearer ${this.token}`;
          }
          return this.#post(url, body, retryHeaders, { allowRefresh: false });
        }
        if (!res.ok) {
          throw new GuangyaError(`HTTP ${res.status}: ${String(text).slice(0, 200)}`, {
            status: res.status, raw: json,
          });
        }
        return json;
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        // HTTP 层业务错误（明确答复）不重试，避免非幂等接口重复执行
        if (err instanceof GuangyaError) throw err;
        if (!NET.includes(err?.code) && !/abort|timeout|fetch failed/i.test(err?.message || '')) throw err;
        if (attempt < retries) await sleep(600 * (attempt + 1));
      }
    }
    throw lastErr;
  }

  /** 判断业务码，兼容 code / error_code 两种信封 */
  static ok(resp) {
    if (!resp) return false;
    const code = resp.code ?? resp.error_code;
    return code === 0 || code === 200 || code === undefined;
  }

  static msg(resp) {
    return resp?.msg || resp?.error || resp?.error_description || '未知错误';
  }

  // ------------------------------------------------------------ sms helpers

  /** 认证类接口信封：account.guangyapan.com 用 error/error_description，不用 code */
  static authData(resp, label) {
    const d = resp?.data || resp || {};
    if (resp && (resp.error || resp.error_description || resp.error_code)) {
      throw new GuangyaError(label + '失败: ' + GuangyaClient.msg(resp), { raw: resp });
    }
    return d;
  }

  // ------------------------------------------------------------------ auth

  async refresh() {
    if (!this.refreshToken) throw new GuangyaError('缺少 refresh_token');
    const resp = await this.#post(
      `${ACCOUNT_BASE}/v1/auth/token`,
      {
        client_id: CLIENT_ID,
        grant_type: 'refresh_token',
        refresh_token: this.refreshToken,
      },
      this.#accountHeaders({ 'x-action': '401' }),
      { allowRefresh: false },
    );
    // account.guangyapan.com 的错误信封用 error/error_description，不是 code/msg。
    // 与 loginSmsSignin 保持一致：三类错误字段任一出现都判失败，避免静默用旧 token。
    if (!GuangyaClient.ok(resp) || resp.error || resp.error_description || resp.error_code) {
      throw new GuangyaError('刷新 token 失败: ' + GuangyaClient.msg(resp), { raw: resp });
    }
    const d = resp.data || resp;
    if (!d.access_token) {
      throw new GuangyaError('刷新 token 失败: 响应缺少 access_token', { raw: resp });
    }
    this.token = d.access_token;
    this.tokenExpiresAt = d.expires_in ? Date.now() / 1000 + d.expires_in : 0;
    if (d.refresh_token) this.refreshToken = d.refresh_token;
    this.onTokenChange?.({
      accessToken: this.token,
      refreshToken: this.refreshToken,
      expiresAt: this.tokenExpiresAt,
    });
    return d;
  }

  async loginSmsInit(phone) {
    const normalized = normalizePhone(phone) || phone;
    return this.#post(
      `${ACCOUNT_BASE}/v1/shield/captcha/init`,
      {
        client_id: CLIENT_ID,
        action: 'POST:/v1/auth/verification',
        device_id: this.deviceId,
        meta: {
          username: normalized,
          phone_number: normalized,
          VERIFICATION_PHONE: normalized,
        },
      },
      this.#accountHeaders(),
      { allowRefresh: false, retries: 0 },
    );
  }

  /** 一步：拿 captcha_token → 请求发送短信 → 返回 verification_id（仅存内存） */
  async loginSmsStart(phone) {
    const normalized = normalizePhone(phone);
    if (!normalized) throw new GuangyaError('手机号格式不正确');
    const init = GuangyaClient.authData(await this.loginSmsInit(normalized), '获取验证码令牌');
    const captchaToken = String(init.captcha_token || '').trim();
    const sent = GuangyaClient.authData(await this.loginSmsSend(normalized, captchaToken), '发送短信验证码');
    const verificationId = String(sent.verification_id || '').trim();
    if (!verificationId) throw new GuangyaError('发送成功但未返回 verification_id，请重试');
    return { phone: normalized, captchaToken, verificationId };
  }

  /** 二步：校验短信码 → 换取 access_token / refresh_token（自动触发 onTokenChange） */
  async loginSmsFinish({ phone, code, verificationId, captchaToken }) {
    const normalized = normalizePhone(phone);
    if (!normalized) throw new GuangyaError('手机号格式不正确');
    if (!verificationId) throw new GuangyaError('验证码已过期，请重新发送');
    const codeText = String(code || '').trim();
    if (!codeText) throw new GuangyaError('请输入短信验证码');
    const verified = GuangyaClient.authData(
      await this.loginSmsVerify(verificationId, codeText), '校验验证码',
    );
    const verificationToken = String(verified.verification_token || '').trim();
    if (!verificationToken) throw new GuangyaError('校验通过但未返回 verification_token，请重试');
    return this.loginSmsSignin({
      code: codeText, verificationToken, phone: normalized, captchaToken: captchaToken || '',
    });
  }

  async loginSmsSend(phone, captchaToken, target = 'ANY') {
    return this.#post(
      `${ACCOUNT_BASE}/v1/auth/verification`,
      { phone_number: phone, target, client_id: CLIENT_ID },
      this.#accountHeaders({ 'x-captcha-token': captchaToken }),
      { allowRefresh: false, retries: 0 },
    );
  }

  async loginSmsVerify(verificationId, code) {
    return this.#post(
      `${ACCOUNT_BASE}/v1/auth/verification/verify`,
      { verification_id: verificationId, verification_code: code, client_id: CLIENT_ID },
      this.#accountHeaders(),
      { allowRefresh: false, retries: 0 },
    );
  }

  async loginSmsSignin({ code, verificationToken, phone, captchaToken }) {
    const resp = await this.#post(
      `${ACCOUNT_BASE}/v1/auth/signin`,
      {
        verification_code: code,
        verification_token: verificationToken,
        username: phone,
        client_id: CLIENT_ID,
      },
      this.#accountHeaders({ 'x-captcha-token': captchaToken }),
      { allowRefresh: false, retries: 0 },
    );
    if (!GuangyaClient.ok(resp) || resp.error || resp.error_description) {
      throw new GuangyaError('登录失败: ' + GuangyaClient.msg(resp), { raw: resp });
    }
    const d = resp.data || resp;
    if (!d.access_token) throw new GuangyaError('登录成功但未返回 access_token，请重试');
    this.token = d.access_token;
    this.refreshToken = d.refresh_token || this.refreshToken;
    this.tokenExpiresAt = d.expires_in ? Date.now() / 1000 + d.expires_in : 0;
    this.onTokenChange?.({
      accessToken: this.token,
      refreshToken: this.refreshToken,
      expiresAt: this.tokenExpiresAt,
    });
    return d;
  }

  // ------------------------------------------------------------------- fs

  /** 列目录：优先官方 OPEN-API（有凭证时），否则 C 端 API */
  async listFiles(parentId = '', { page = 0, pageSize = 100, metadataOnly = false } = {}) {
    if (!metadataOnly && this.hasConsumer) {
      this.lastAuthMode = 'consumer';
      const resp = await this.#post(
        `${API_BASE}/userres/v1/file/get_file_list`,
        { parentId, page, pageSize, orderBy: 0, sortType: 0 },
        this.#consumerHeaders(),
      );
      if (!GuangyaClient.ok(resp)) {
        throw new GuangyaError('列目录失败: ' + GuangyaClient.msg(resp), { raw: resp });
      }
      const d = resp.data || resp;
      return { list: d.list || [], total: d.total ?? (d.list?.length || 0) };
    }
    if (this.hasOpenApi) {
      this.lastAuthMode = 'openapi';
      const resp = await this.#post(
        `${OPEN_BASE}/userres/v1/file/get_file_list`,
        {
          parentId, page, pageSize,
          orderBy: 0, sortType: 1,
          fileTypes: [], resType: 0,
        },
        this.#openHeaders(),
      );
      if (!GuangyaClient.ok(resp)) {
        throw new GuangyaError('OPEN-API 列目录失败: ' + GuangyaClient.msg(resp), { raw: resp });
      }
      const d = resp.data || resp;
      return { list: d.list || [], total: d.total ?? (d.list?.length || 0) };
    }
    throw new GuangyaError('没有可用的鉴权凭证：请配置 consumer token 或官方 OPEN-API 凭证');
  }

  /** 分页拉全一个目录下的所有条目 */
  async listAll(parentId = '', pageSize = 100) {
    const out = [];
    let page = 0;
    for (;;) {
      const { list, total } = await this.listFiles(parentId, { page, pageSize });
      out.push(...list);
      if (!list.length || out.length >= total || page > 500) break;
      page++;
    }
    // 返回结构与 MetaCache.children() / 冒烟测试保持一致：{ list, total }
    return { list: out, total: out.length };
  }

  async fileDetail(fileId) {
    if (this.hasConsumer) {
      const resp = await this.#post(
        `${API_BASE}/nd.bizuserres.s/v1/file/get_file_detail`,
        { fileId },
        this.#consumerHeaders(),
      );
      if (GuangyaClient.ok(resp)) return resp.data || resp;
    }
    if (this.hasOpenApi) {
      const resp = await this.#post(
        `${OPEN_BASE}/userres/v1/file/get_file_detail`,
        { fileId },
        this.#openHeaders(),
      );
      if (GuangyaClient.ok(resp)) return resp.data || resp;
    }
    throw new GuangyaError('获取文件详情失败');
  }

  /**
   * 获取下载直链 —— 只有 C 端 API 支持。
   * 返回 { url, headers }，headers 里可能带鉴权头（需透传给 CDN）。
   */
  async downloadUrl(fileId) {
    if (!this.hasConsumer) {
      throw new GuangyaError(
        '官方 OPEN-API 不提供文件下载/直链接口；只读挂载必须配置 C 端 access_token/refresh_token',
      );
    }
    const resp = await this.#post(
      `${API_BASE}/nd.bizuserres.s/v1/get_res_download_url`,
      { fileId },
      this.#consumerHeaders(),
    );
    if (!GuangyaClient.ok(resp)) {
      throw new GuangyaError('获取下载直链失败: ' + GuangyaClient.msg(resp), { raw: resp });
    }
    const d = resp.data || resp;
    // 光鸭 C 端 get_res_download_url 实际返回 data.signedURL（官方 OpenList 驱动读的也是这个字段）。
    // 兼容历史/其他返回形态：downloadUrl / downloadURL / url / download_url / href / location / resUrl / playUrl。
    const url =
      d.signedURL || d.signedUrl || d.downloadUrl || d.downloadURL ||
      d.url || d.download_url || d.href || d.location ||
      d.resUrl || d.playUrl ||
      (typeof d === 'string' ? d : null);
    if (!url) {
      throw new GuangyaError('下载直链响应里找不到 URL 字段', { raw: d });
    }
    return { url, headers: d.headers || {}, raw: d };
  }

  // ----------------------------------------------------------- 写操作(可选)

  async createDir(name, parentId = '') {
    if (!this.hasConsumer) throw new GuangyaError('写操作需要 C 端 token');
    const resp = await this.#post(
      `${API_BASE}/nd.bizuserres.s/v1/file/create_dir`,
      { dirName: name, parentId },
      this.#consumerHeaders(),
    );
    if (!GuangyaClient.ok(resp)) throw new GuangyaError('创建目录失败: ' + GuangyaClient.msg(resp));
    return resp.data || resp;
  }

  async rename(fileId, newName) {
    if (this.hasConsumer) {
      const resp = await this.#post(
        `${API_BASE}/nd.bizuserres.s/v1/file/rename`,
        { fileId, newName },
        this.#consumerHeaders(),
      );
      if (GuangyaClient.ok(resp)) return resp.data || resp;
    }
    if (this.hasOpenApi) {
      const resp = await this.#post(
        `${OPEN_BASE}/userres/v1/file/rename`,
        { fileId, newName },
        this.#openHeaders(),
      );
      if (GuangyaClient.ok(resp)) return resp.data || resp;
      throw new GuangyaError('OPEN-API 重命名失败: ' + GuangyaClient.msg(resp));
    }
    throw new GuangyaError('重命名失败');
  }

  async deleteFiles(fileIds) {
    if (!this.hasConsumer) throw new GuangyaError('写操作需要 C 端 token');
    const resp = await this.#post(
      `${API_BASE}/nd.bizuserres.s/v1/file/delete_file`,
      { fileIds },
      this.#consumerHeaders(),
    );
    if (!GuangyaClient.ok(resp)) throw new GuangyaError('删除失败: ' + GuangyaClient.msg(resp));
    return resp.data || resp;
  }

  async moveFiles(fileIds, parentId) {
    if (!this.hasConsumer) throw new GuangyaError('写操作需要 C 端 token');
    const resp = await this.#post(
      `${API_BASE}/nd.bizuserres.s/v1/file/move_file`,
      { fileIds, parentId },
      this.#consumerHeaders(),
    );
    if (!GuangyaClient.ok(resp)) throw new GuangyaError('移动失败: ' + GuangyaClient.msg(resp));
    return resp.data || resp;
  }

  // --------------------------------------------------------- 上传 / 写文件

  /**
   * 把光鸭上传凭证归一化为统一结构（对照 OpenList 官方 util.go getUploadToken）。
   * 关键：官方驱动从「顶层」读 accessKeyID/secretAccessKey/sessionToken，
   * 并在顶层为空时回退到 creds.*；endPoint 为空时回退 fullEndPoint 并补 https。
   * 之前这里只认 creds，漏了顶层字段白名单 → 官方形态返回时上传直接失败。
   */
  #normalizeUploadToken(d) {
    const creds = d.creds || {};
    const pick = (...vals) => vals.find((v) => v !== undefined && v !== null && String(v).trim() !== '');
    const accessKeyID = String(pick(d.accessKeyID, creds.accessKeyID) || '').trim();
    const secretAccessKey = String(pick(d.secretAccessKey, creds.secretAccessKey) || '').trim();
    const sessionToken = String(pick(d.sessionToken, creds.sessionToken) || '').trim();
    let endPoint = String(pick(d.fullEndPoint, d.endPoint, d.full_endpoint, d.endpoint) || '').trim();
    if (endPoint && !/^https?:\/\//i.test(endPoint)) endPoint = 'https://' + endPoint;
    return {
      ...d,
      taskId: String(pick(d.taskId, d.task_id) || '').trim(),
      objectPath: String(pick(d.objectPath, d.object_path) || '').trim(),
      bucketName: String(pick(d.bucketName, d.bucket_name) || '').trim(),
      fullEndPoint: endPoint,
      accessKeyID, secretAccessKey, sessionToken,
    };
  }

  /** 取上传凭证：光鸭走阿里云 OSS STS 直传 */
  async #uploadToken(name, fileSize, parentId = '', md5 = '') {
    const res = { fileSize };
    if (md5) res.md5 = md5;
    const resp = await this.#post(
      `${API_BASE}/nd.bizuserres.s/v1/get_res_center_token`,
      { capacity: 2, name, res, parentId },
      this.#consumerHeaders(),
    );
    const d = resp.data || resp;
    const token = this.#normalizeUploadToken(d);
    const msg = String(resp.msg || d.msg || '');

    // 秒传（官方 code===156 或 msg 命中"上传已完成"）：后端已入库，
    // 此时没有 OSS 凭证属正常，不能当成错误；必须在 ok() 校验之前处理，
    // 因为 156 不在 ok() 接受的 0/200 之列。交给 #pollUpload 等 taskId 出 fileId。
    const instant =
      resp.code === 156 || d.code === 156 ||
      /上传已完成|upload completed|already uploaded|秒传成功/i.test(msg);
    if (instant && token.taskId) {
      token.alreadyDone = true;
      return token;
    }
    if (!GuangyaClient.ok(resp)) {
      throw new GuangyaError('获取上传凭证失败: ' + GuangyaClient.msg(resp), { raw: resp });
    }
    if (!token.objectPath || !token.accessKeyID || !token.secretAccessKey) {
      throw new GuangyaError('上传凭证缺少 objectPath/凭证字段（顶层与 creds 均未找到）', { raw: d });
    }
    return token;
  }

  async #uploadInfo(taskId) {
    const resp = await this.#post(
      `${API_BASE}/nd.bizuserres.s/v1/file/get_info_by_task_id`,
      { taskId },
      this.#consumerHeaders(),
    );
    return resp;
  }

  /**
   * 轮询上传任务（对照 OpenList 官方 waitUploadTaskInfo）：
   * 以 data.fileId 非空作为「完成」的权威判据，不再靠 msg 文案正则匹配。
   * code 在 145/146/147/155/163/0 视为进行中；其余且带 msg 视为失败。
   */
  async #pollUpload(taskId, attempts = 60) {
    let last;
    const IN_PROGRESS = new Set([145, 146, 147, 155, 163, 0]);
    for (let i = 0; i < attempts; i++) {
      last = await this.#uploadInfo(taskId);
      const d = last?.data || last || {};
      if (d.fileId) return d;
      const code = last?.code ?? d.code;
      const msg = String(last?.msg || d.msg || '');
      if (!IN_PROGRESS.has(code) && msg) {
        throw new GuangyaError(`上传任务失败: code=${code} msg=${msg}`, { raw: last });
      }
      await sleep(1500);
    }
    return last?.data || last;
  }

  /**
   * 上传一个 Buffer 到光鸭（WebDAV PUT 用）。
   * <1MB 单次 PUT；≥1MB 走分片（5MB/片）。返回最终文件信息。
   * @param {Buffer} buf
   * @param {string} name 文件名（含扩展名）
   * @param {string} parentId 目标目录 fileId（根目录传 ''）
   * @param {string} contentType
   */
  async uploadBuffer(buf, name, parentId = '', contentType = 'application/octet-stream') {
    if (!this.hasConsumer) throw new GuangyaError('上传需要 C 端 token');
    const size = buf.length;
    const md5b64 = createHash('md5').update(buf).digest('base64');
    const isSmall = size < 1024 * 1024;
    // 官方无论大小都带 md5 以命中秒传，这里保持一致。
    const token = await this.#uploadToken(name, size, parentId, md5b64);

    // 秒传/后端已入库：没有 OSS 凭证也属正常，直接等任务出 fileId，跳过 OSS 上传。
    if (token.alreadyDone) {
      return this.#pollUpload(token.taskId);
    }

    if (isSmall) {
      await this.#ossPut(token, buf, contentType, md5b64);
    } else {
      await this.#ossMultipart(token, buf, contentType);
    }
    return this.#pollUpload(token.taskId);
  }

  /** 阿里云 OSS 单请求签名（HMAC-SHA1 over CanonicalizedResource） */
  #ossSign(method, token, { contentType = '', contentMd5 = '', subResources = {} } = {}) {
    const date = new Date().toUTCString();
    // 凭证已在 #normalizeUploadToken 归一化到顶层；这里同时兼容直接传入 creds 的旧形态。
    const src = token.creds || token;
    const { accessKeyID, secretAccessKey, sessionToken } = src;
    const canonicalHeaders = { 'x-oss-date': date };
    if (sessionToken) canonicalHeaders['x-oss-security-token'] = sessionToken;

    let resource = `/${token.bucketName}/${token.objectPath}`;
    const qs = Object.entries(subResources)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => (v ? `${k}=${v}` : k))
      .join('&');
    if (qs) resource += `?${qs}`;

    const canonical = [
      method.toUpperCase(), contentMd5, contentType, date,
      ...Object.entries(canonicalHeaders)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => `${k}:${v}`),
      resource,
    ].join('\n');
    const signature = createHmac('sha1', secretAccessKey).update(canonical, 'utf8').digest('base64');

    const headers = {
      authorization: `OSS ${accessKeyID}:${signature}`,
      'x-oss-date': date,
    };
    if (sessionToken) headers['x-oss-security-token'] = sessionToken;
    if (contentType) headers['content-type'] = contentType;
    if (contentMd5) headers['content-md5'] = contentMd5;
    return headers;
  }

  async #ossRequest(method, token, buf, opts = {}) {
    const headers = this.#ossSign(method, token, opts);
    const query = opts.subResources && Object.keys(opts.subResources).length
      ? '?' + new URLSearchParams(
          Object.fromEntries(Object.entries(opts.subResources).map(([k, v]) => [k, v ?? ''])),
        ).toString()
      : '';
    const url = `${token.fullEndPoint}/${token.objectPath}${query}`;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 120000);
    try {
      const res = await fetch(url, {
        method,
        headers,
        body: buf && buf.length ? buf : undefined,
        signal: ctrl.signal,
      });
      if (!res.ok) {
        throw new GuangyaError(`OSS ${method} 失败: ${res.status} ${(await res.text()).slice(0, 200)}`);
      }
      return res;
    } finally {
      clearTimeout(timer);
    }
  }

  async #ossPut(token, buf, contentType, contentMd5) {
    return this.#ossRequest('PUT', token, buf, { contentType, contentMd5 });
  }

  async #ossMultipart(token, buf, contentType) {
    const chunk = 5 * 1024 * 1024;
    const base = { uploads: '' };
    const init = await this.#ossRequest('POST', token, null, { contentType, subResources: base });
    const xml = await init.text();
    const m = xml.match(/<UploadId>(.*?)<\/UploadId>/s);
    if (!m) throw new GuangyaError('OSS 初始化分片失败: ' + xml.slice(0, 200));
    const uploadId = m[1];

    const parts = [];
    let offset = 0;
    let no = 1;
    while (offset < buf.length) {
      const slice = buf.subarray(offset, Math.min(offset + chunk, buf.length));
      const md5 = createHash('md5').update(slice).digest('base64');
      const res = await this.#ossRequest('PUT', token, slice, {
        contentType: 'application/octet-stream',
        contentMd5: md5,
        subResources: { partNumber: String(no), uploadId },
      });
      const etag = (res.headers.get('etag') || '').replace(/"/g, '');
      parts.push(`<Part><PartNumber>${no}</PartNumber><ETag>"${etag}"</ETag></Part>`);
      offset += slice.length;
      no++;
    }
    const body = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUpload>' +
      parts.join('') + '</CompleteMultipartUpload>',
    );
    return this.#ossRequest('POST', token, body, {
      contentType: 'application/xml',
      contentMd5: createHash('md5').update(body).digest('base64'),
      subResources: { uploadId },
    });
  }
}

/** 把流式请求体读成 Buffer（带大小上限保护） */
export async function readBody(req, maxBytes = 1024 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const c of req) {
    total += c.length;
    if (total > maxBytes) throw new GuangyaError('文件过大，超过 1GB 上限');
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}

/** 把光鸭的 FileInfo 归一化为 WebDAV 内部节点 */
export function normalizeNode(info) {
  const resType = info.resType ?? 1;
  // 已归一化过的节点带有 isDir，需保留，否则二次归一化会把目录误判成文件
  const isDir = info.isDir ?? (resType === 2 || info.dirType === 2 || info.mineType === 'folder');
  return {
    fileId: String(info.fileId ?? info.file_id ?? ''),
    name: info.fileName || info.name || '未命名',
    size: Number(info.fileSize ?? info.size ?? 0),
    isDir,
    ctime: Number(info.ctime ?? 0),
    utime: Number(info.utime ?? 0),
    md5: info.md5 || '',
    gcid: info.gcid || '',
    raw: info,
  };
}
