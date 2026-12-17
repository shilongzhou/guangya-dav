/**
 * server.js — 光鸭云盘 WebDAV 挂载服务入口
 *
 * 用法：
 *   node src/server.js                        # 读 config.json / 环境变量
 *   ACCESS_TOKEN=xxx REFRESH_TOKEN=yyy node src/server.js
 *
 * 飞牛挂载地址：http://<飞牛IP>:<PORT>/dav
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GuangyaClient, normalizePhone } from './guangya.js';
import { MetaCache } from './cache.js';
import { WebDAVHandler } from './webdav.js';
import { hasCredentialChange, applyCredentialChange, credentialPatch } from './credential.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ------------------------------- config -------------------------------
function loadConfig() {
  let file = {};
  const cfgPath = process.env.CONFIG_PATH || path.join(ROOT, 'config.json');
  if (fs.existsSync(cfgPath)) {
    try { file = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); }
    catch (e) { console.error('[warn] config.json 解析失败:', e.message); }
  }
  const env = process.env;
  const cfg = {
    port: Number(env.PORT ?? file.port ?? 5246),
    host: env.HOST ?? file.host ?? '0.0.0.0',
    prefix: file.prefix ?? '/dav',
    user: env.WEBDAV_USER ?? file.user ?? 'guangya',
    password: env.WEBDAV_PASSWORD ?? file.password ?? 'guangya123',
    authRequired: file.authRequired ?? true,
    allowWrite: file.allowWrite ?? false,
    mode: env.GY_MODE ?? file.mode ?? 'redirect',   // redirect | proxy
    maxDepth: Number(file.maxDepth ?? 2),
    prefixTrim: file.prefixTrim ?? true,
    accessToken: env.ACCESS_TOKEN ?? file.accessToken ?? '',
    refreshToken: env.REFRESH_TOKEN ?? file.refreshToken ?? '',
    tokenExpiresAt: Number(file.tokenExpiresAt ?? 0),
    clientId: env.CLIENT_ID ?? file.clientId ?? '',
    clientSecret: env.CLIENT_SECRET ?? file.clientSecret ?? '',
    dirTtlMs: Number(file.dirTtlMs ?? 5 * 60 * 1000),
    urlTtlMs: Number(file.urlTtlMs ?? 3 * 60 * 1000),
    nodeTtlMs: Number(file.nodeTtlMs ?? 30 * 60 * 1000),
    prefetch: Number(file.prefetch ?? 0),
    timeoutMs: Number(file.timeoutMs ?? 20000),
    refreshWriteBack: file.refreshWriteBack ?? true,   // 缺省开启回写；显式 false 才关闭（只读挂载时手动关）
  };
  cfg.configPath = cfgPath;
  return cfg;
}

const cfg = loadConfig();

// 配置双写：主配置在 @appconf，备份在 @appdata（fnOS 升级会保留）。
// 每次保存配置都同步写备份，保证升级/重装后可从备份恢复 token。
const BACKUP_PATH = process.env.CONFIG_BACKUP_PATH || '';
function persistConfig(data) {
  const text = JSON.stringify(data, null, 2) + '\n';
  fs.writeFileSync(cfg.configPath, text, 'utf8');
  if (BACKUP_PATH) {
    try {
      fs.mkdirSync(path.dirname(BACKUP_PATH), { recursive: true });
      fs.writeFileSync(BACKUP_PATH, text, 'utf8');
    } catch (e) {
      console.error('[config] 备份写入失败:', e.message);
    }
  }
}

// 读取应用版本号（package.json），供 UI 角落显示
function loadVersion() {
  try {
    return JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || 'unknown';
  } catch { return 'unknown'; }
}
const APP_VERSION = loadVersion();

// token 刷新后回写配置文件，避免重启后又用旧 token。
// 默认开启（refreshWriteBack !== false）；config 只读挂载失败时仅告警，不影响运行。
function writeBackTokens(tokens) {
  if (cfg.refreshWriteBack === false) return;
  try {
    let data = {};
    if (fs.existsSync(cfg.configPath)) {
      data = JSON.parse(fs.readFileSync(cfg.configPath, 'utf8'));
    }
    data.accessToken = tokens.accessToken;
    if (tokens.refreshToken) data.refreshToken = tokens.refreshToken;
    if (tokens.expiresAt) data.tokenExpiresAt = tokens.expiresAt;
    persistConfig(data);
    // 同步内存 cfg，避免 UI 展示的掩码 token / 后续 saveConfig 基准与最新凭证不一致
    cfg.accessToken = tokens.accessToken;
    if (tokens.refreshToken) cfg.refreshToken = tokens.refreshToken;
    if (tokens.expiresAt) cfg.tokenExpiresAt = tokens.expiresAt;
    console.log('[auth] access_token 已回写 config.json', new Date().toISOString());
  } catch (e) {
    console.error('[auth] token 回写失败:', e.message);
  }
}

const client = new GuangyaClient({
  accessToken: cfg.accessToken,
  refreshToken: cfg.refreshToken,
  tokenExpiresAt: cfg.tokenExpiresAt,
  clientId: cfg.clientId,
  clientSecret: cfg.clientSecret,
  timeoutMs: cfg.timeoutMs,
  onTokenChange: writeBackTokens,
});

const cache = new MetaCache(client, {
  dirTtlMs: cfg.dirTtlMs,
  urlTtlMs: cfg.urlTtlMs,
  nodeTtlMs: cfg.nodeTtlMs,
  prefetch: cfg.prefetch,
});

const dav = new WebDAVHandler(cache, {
  prefix: cfg.prefix,
  user: cfg.user,
  password: cfg.password,
  authRequired: cfg.authRequired,
  allowWrite: cfg.allowWrite,
  mode: cfg.mode,
  maxDepth: cfg.maxDepth,
});

// ---------------------------- sms login state ----------------------------
// 短信登录中间态只存内存，不落盘；验证码发送后 5 分钟内有效。
const SMS_LOGIN_TTL_MS = 5 * 60 * 1000;
const pendingSmsLogins = new Map();

function cleanPendingSmsLogins() {
  const now = Date.now();
  for (const [key, v] of pendingSmsLogins) if (v.expiresAt <= now) pendingSmsLogins.delete(key);
}

function maskPhone(p) {
  const s = String(p || '');
  return s.length > 7 ? s.slice(0, 3) + '****' + s.slice(-4) : s;
}

/** 短信登录成功后固化 token：写 config.json + 同步内存 + 清缓存，无需重启 */
function persistSmsTokens() {
  // 与 refresh 回写共用同一补丁，确保 tokenExpiresAt 也落盘（否则重启后退回 401 兜底）
  const patch = credentialPatch(client);
  Object.assign(cfg, patch);
  try {
    let disk = {};
    if (fs.existsSync(cfg.configPath)) disk = JSON.parse(fs.readFileSync(cfg.configPath, 'utf8'));
    Object.assign(disk, patch);
    persistConfig(disk);
  } catch (e) {
    console.error('[login] token 持久化失败:', e.message);
  }
  cache.clearAll?.();
}

async function smsSendCode(req, res) {
  let data;
  try { data = JSON.parse(await readBody(req)); }
  catch { return send(res, 400, { ok: false, error: '请求格式错误' }); }
  const phone = normalizePhone(data.phone);
  if (!phone) return send(res, 400, { ok: false, error: '请输入正确的手机号' });
  cleanPendingSmsLogins();
  try {
    const pending = await client.loginSmsStart(phone);
    pendingSmsLogins.set(pending.phone, {
      ...pending,
      expiresAt: Date.now() + SMS_LOGIN_TTL_MS,
    });
    return send(res, 200, {
      ok: true, phone: maskPhone(phone), ttlSeconds: SMS_LOGIN_TTL_MS / 1000,
      message: '验证码已发送，请 5 分钟内填写',
    });
  } catch (e) {
    return send(res, 502, { ok: false, error: e.message || '发送验证码失败' });
  }
}

async function smsConfirm(req, res) {
  let data;
  try {
    data = JSON.parse(await readBody(req));
  } catch {
    return send(res, 400, { ok: false, error: '请求格式错误' });
  }
  const phone = normalizePhone(data.phone);
  const code = String(data.code || '').trim();
  if (!phone || !code) return send(res, 400, { ok: false, error: '请填写手机号和验证码' });
  cleanPendingSmsLogins();
  const pending = pendingSmsLogins.get(phone);
  if (!pending) return send(res, 400, { ok: false, error: '请先发送验证码（或验证码已过期）' });
  try {
    await client.loginSmsFinish({ ...pending, phone, code });
    persistSmsTokens();
    pendingSmsLogins.delete(phone);
    console.log('[login] 短信登录成功，token 已保存', new Date().toISOString());
    return send(res, 200, { ok: true, config: currentConfig() });
  } catch (e) {
    return send(res, 502, { ok: false, error: e.message || '登录失败' });
  }
}

// ------------------------------- server -------------------------------
// 飞牛桌面微应用经统一网关挂在 /app/app.guangyadav 下；直连端口时前端也带该前缀，统一兼容。
const APP_PREFIX = '/app/app.guangyadav';
const UI_DIR = path.join(ROOT, 'ui');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.json': 'application/json',
};

function send(res, status, body, type) {
  res.writeHead(status, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(Buffer.isBuffer(body) || typeof body === 'string' ? body : JSON.stringify(body));
}

function serveStatic(res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.resolve(UI_DIR, rel);
  if (!file.startsWith(UI_DIR + path.sep)) return send(res, 403, 'forbidden', 'text/plain');
  try {
    return send(res, 200, fs.readFileSync(file), MIME[path.extname(file)] || 'application/octet-stream');
  } catch {
    return send(res, 404, 'not found', 'text/plain');
  }
}

// --------------------------- config API ---------------------------
// token 在响应里脱敏：只回传是否设置 + 尾 4 位，避免明文回显
function mask(v) {
  if (!v) return '';
  return '••••••' + String(v).slice(-4);
}
function currentConfig() {
  return {
    port: cfg.port,
    user: cfg.user,
    password: mask(cfg.password),
    mode: cfg.mode,
    allowWrite: cfg.allowWrite,
    prefix: cfg.prefix,
    accessToken: mask(cfg.accessToken),
    refreshToken: mask(cfg.refreshToken),
    clientId: cfg.clientId || '',
    clientSecret: mask(cfg.clientSecret),
    hasAccessToken: Boolean(cfg.accessToken),
    hasRefreshToken: Boolean(cfg.refreshToken),
    hasClientId: Boolean(cfg.clientId),
    hasClientSecret: Boolean(cfg.clientSecret),
    version: APP_VERSION,
  };
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let buf = '';
    req.on('data', (c) => { buf += c; if (buf.length > 256 * 1024) reject(new Error('body too large')); });
    req.on('end', () => resolve(buf));
    req.on('error', reject);
  });
}
const EDITABLE = ['accessToken', 'refreshToken', 'clientId', 'clientSecret', 'password', 'mode', 'allowWrite', 'port'];
async function saveConfig(req, res) {
  let data;
  try { data = JSON.parse(await readBody(req)); }
  catch { return send(res, 400, { ok: false, error: 'invalid JSON' }); }
  const changed = {};
  for (const k of EDITABLE) if (Object.prototype.hasOwnProperty.call(data, k)) changed[k] = data[k];
  // 校验：掩码占位符表示"不修改"
  for (const k of ['password', 'accessToken', 'refreshToken', 'clientSecret']) {
    if (typeof changed[k] === 'string' && changed[k].startsWith('••••••')) delete changed[k];
  }
  if (changed.mode && !['redirect', 'proxy'].includes(changed.mode)) delete changed.mode;
  if (changed.allowWrite !== undefined) changed.allowWrite = Boolean(changed.allowWrite);
  if (changed.port !== undefined) {
    const p = Number(changed.port);
    if (!Number.isInteger(p) || p < 1024 || p > 65535) delete changed.port;
    else changed.port = p;
  }
  // 只有端口「值真正改变」才需要重启；仅带上未变的端口不应提示重启
  const portChanged = changed.port !== undefined && changed.port !== cfg.port;
  // 是否提交了真实的新凭证（掩码占位符已在上面剔除，故 changed 里出现即为真值）
  const tokenReplaced = hasCredentialChange(changed);
  // 合并写回 config.json（保留其它字段）
  try {
    let disk = {};
    if (fs.existsSync(cfg.configPath)) disk = JSON.parse(fs.readFileSync(cfg.configPath, 'utf8'));
    for (const [k, v] of Object.entries(changed)) { disk[k] = v; cfg[k] = v; }
    // 换了凭证就把持久化的过期时间归零，便于请求前走刷新重新计算
    if (tokenReplaced) { disk.tokenExpiresAt = 0; cfg.tokenExpiresAt = 0; }
    persistConfig(disk);
  } catch (e) {
    return send(res, 500, { ok: false, error: '写入配置失败: ' + e.message });
  }
  // 热更新运行中的实例（无需重启；改端口需重启才生效）
  // 关键：只有确实提交了新凭证时才覆盖 client 内存中的 token。
  // 否则（例如只改 mode/allowWrite）必须保留 refresh() 刚刷出的新 token，
  // 不能无条件用磁盘里的旧 cfg.accessToken 回滚，也不能清掉 tokenExpiresAt，
  // 否则提前刷新失效、又退回"每次访问 401 才刷新"的老问题。
  applyCredentialChange({ client, cfg, changed });
  client.clientId = cfg.clientId;
  client.clientSecret = cfg.clientSecret;
  dav.password = cfg.password;
  dav.user = cfg.user;
  dav.mode = cfg.mode;
  dav.allowWrite = cfg.allowWrite;
  if (tokenReplaced) cache.clearAll?.();
  console.log('[config] 配置已更新', Object.keys(changed).join(',') || '(无变更)', new Date().toISOString());
  return send(res, 200, {
    ok: true,
    changed: Object.keys(changed),
    needRestart: portChanged,
    config: currentConfig(),
  });
}

const server = http.createServer((req, res) => {
  const raw = (req.url || '/').split('?')[0];
  // 剥离微应用网关前缀
  let urlPath = raw;
  if (urlPath === APP_PREFIX) urlPath = '/';
  else if (urlPath.startsWith(APP_PREFIX + '/')) urlPath = urlPath.slice(APP_PREFIX.length);

  if (urlPath === '/health') {
    return send(res, 200, { ok: true, uptime: Math.floor(process.uptime()), mode: cfg.mode, version: APP_VERSION });
  }

  if (urlPath === '/stats') {
    return send(res, 200, {
      auth: { consumer: client.hasConsumer, openapi: client.hasOpenApi },
      cache: cache.stats(),
      config: { prefix: cfg.prefix, mode: cfg.mode, allowWrite: cfg.allowWrite, port: cfg.port, version: APP_VERSION },
    });
  }

  // 配置读写 API（供应用窗口 UI 使用）
  if (urlPath === '/api/config') {
    if (req.method === 'GET') return send(res, 200, currentConfig());
    if (req.method === 'POST') return saveConfig(req, res);
    return send(res, 405, { ok: false, error: 'method not allowed' });
  }

  // 手机号短信登录 API：发码 → 填码登录，token 自动持久化
  if (urlPath === '/api/login/sms/send') {
    if (req.method === 'POST') return smsSendCode(req, res);
    return send(res, 405, { ok: false, error: 'method not allowed' });
  }
  if (urlPath === '/api/login/sms/confirm') {
    if (req.method === 'POST') return smsConfirm(req, res);
    return send(res, 405, { ok: false, error: 'method not allowed' });
  }

  // 微应用窗口 UI：静态页面与图标资源（仅 GET/HEAD，且不在 /dav 前缀下）
  if ((urlPath === '/' || urlPath === '/index.html' || urlPath === '/app.js' || urlPath === '/style.css' ||
       urlPath.startsWith('/images/')) &&
      (req.method === 'GET' || req.method === 'HEAD')) {
    return serveStatic(res, urlPath);
  }

  return dav.handle(req, res);
});

// 不限制超时，长视频拖动/大文件 302 无所谓，proxy 模式需要
server.requestTimeout = 0;
server.headersTimeout = 60000;

server.listen(cfg.port, cfg.host, () => {
  console.log(`[ready] 光鸭 DAV 已启动 http://${cfg.host}:${cfg.port}${cfg.prefix}`);
  console.log(`[auth] consumer=${client.hasConsumer} openapi=${client.hasOpenApi} mode=${cfg.mode}`);
  if (!client.hasConsumer) {
    console.warn('[warn] 未配置 C 端 token：列目录可用 OPEN-API，但 GET 下载会失败（官方 OPEN-API 无下载接口）');
  }
});

function shutdown() {
  console.log('[shutdown] 正在关闭…');
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
