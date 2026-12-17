/**
 * credential.js — 凭证热更新的纯逻辑（便于单测，无副作用依赖）
 *
 * 核心不变量：保存配置时，只有用户确实提交了新凭证才覆盖内存里的 token。
 * 否则必须保留运行时 refresh() 刚刷出的新 token —— 不能用磁盘里的旧 cfg
 * 回滚，也不能清掉 tokenExpiresAt，否则提前刷新失效、退回"每次 401 才刷新"。
 */

/** 变更里是否包含真实的新凭证（掩码占位符已在调用方剔除） */
export function hasCredentialChange(changed) {
  return Object.prototype.hasOwnProperty.call(changed, 'accessToken') ||
         Object.prototype.hasOwnProperty.call(changed, 'refreshToken');
}

/**
 * 把凭证变更应用到运行时 client。只有确实提交新凭证时才覆盖内存 token；
 * 只改无关配置（mode/allowWrite/port 等）时，保留 client 内存中可能已刷新的新 token。
 * @returns {boolean} 是否发生了凭证替换
 */
export function applyCredentialChange({ client, cfg, changed }) {
  const replaced = hasCredentialChange(changed);
  if (!replaced) return false;
  if (Object.prototype.hasOwnProperty.call(changed, 'accessToken')) client.token = cfg.accessToken;
  if (Object.prototype.hasOwnProperty.call(changed, 'refreshToken')) client.refreshToken = cfg.refreshToken;
  client.tokenExpiresAt = 0; // 新凭证过期时间未知，交给请求前 ensureFresh / 401 刷新重算
  return true;
}

/**
 * 由运行时 client 抽出需要落盘的凭证补丁（含过期时间）。
 * 短信登录固化与 refresh 回写共用此函数，避免有的路径漏写 tokenExpiresAt。
 */
export function credentialPatch(client) {
  const patch = { accessToken: client.token || '' };
  if (client.refreshToken) patch.refreshToken = client.refreshToken;
  if (client.tokenExpiresAt) patch.tokenExpiresAt = client.tokenExpiresAt;
  return patch;
}
