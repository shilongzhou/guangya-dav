const $ = (id) => document.getElementById(id)
// 飞牛桌面微应用挂在统一网关 /app/app.guangyadav 下；直连端口时后端也兼容该前缀。
const APP_BASE = '/app/app.guangyadav'

function fmtUptime(sec) {
  sec = Number(sec) || 0
  const d = Math.floor(sec / 86400)
  const h = Math.floor((sec % 86400) / 3600)
  const m = Math.floor((sec % 3600) / 60)
  return (d ? d + '天 ' : '') + h + '小时 ' + m + '分'
}

function yes(v) { return v ? '<span style="color:var(--ok)">已配置 ✓</span>' : '<span style="color:var(--err)">未配置 ✗</span>' }

async function api(path, options) {
  const res = await fetch(APP_BASE + path, Object.assign({ cache: 'no-store' }, options || {}))
  let data = null
  try { data = await res.json() } catch { /* 非 JSON 响应 */ }
  if (!res.ok) throw new Error(data?.error || ('HTTP ' + res.status))
  return data
}

async function load() {
  const badge = $('statusBadge')
  try {
    const [health, stats] = await Promise.all([api('/health'), api('/stats')])
    badge.textContent = '运行中'
    badge.className = 'badge ok'
    $('uptime').textContent = fmtUptime(health.uptime)
    $('mode').textContent = health.mode === 'redirect' ? '302 直连 CDN（最快）' : (health.mode || '—')
    $('write').textContent = stats.config?.allowWrite ? '已开启（可上传）' : '只读'
    $('consumer').innerHTML = yes(stats.auth?.consumer)
    $('openapi').innerHTML = yes(stats.auth?.openapi)
    $('authHint').textContent = stats.auth?.consumer
      ? 'C 端 Token 有效，可正常读取文件与下载直链。'
      : '缺少 C 端 Token：能列目录但无法打开文件，请在上方「应用配置」里填写 access_token 并保存。'
    const c = stats.cache || {}
    $('dirSize').textContent = c.dir?.size ?? '—'
    $('dirHits').textContent = c.dir?.hits ?? '—'
    $('urlSize').textContent = c.url?.size ?? '—'
    $('nodeSize').textContent = c.node?.size ?? '—'
    const host = location.host || ('127.0.0.1:' + (stats.config?.port || 5246))
    $('davUrl').textContent = 'http://' + host + (stats.config?.prefix || '/dav')
    $('davUser').textContent = stats.config?.user || 'guangya'
    $('davPath').textContent = stats.config?.prefix || '/dav'
    if (stats.config?.version) setVersion(stats.config.version)
    else if (health.version) setVersion(health.version)
  } catch (e) {
    badge.textContent = '连接失败'
    badge.className = 'badge err'
    $('authHint').textContent = '无法读取服务状态：' + e.message
  }
}

function setVersion(v) { $('versionTag').textContent = 'v' + v }

// 载入配置到表单（token 为脱敏占位，留空即不修改）
async function loadConfigForm() {
  try {
    const c = await api('/api/config')
    setVersion(c.version)
    $('cfg_accessToken').value = c.accessToken || ''
    $('hint_accessToken').textContent = c.hasAccessToken ? '已设置（留空保持不变，输入新值则覆盖）' : '尚未设置，下载文件必需'
    $('cfg_refreshToken').value = c.refreshToken || ''
    $('hint_refreshToken').textContent = c.hasRefreshToken ? '已设置（留空保持不变）' : '未设置（选填）'
    $('cfg_password').value = c.password || ''
    $('cfg_port').value = c.port || 5246
    $('cfg_mode').value = c.mode || 'redirect'
    $('cfg_allowWrite').value = String(c.allowWrite) === 'true' ? 'true' : 'false'
    $('cfg_clientId').value = c.clientId || ''
    $('hint_clientId').textContent = c.hasClientId ? '已设置（留空保持不变）' : '仅增强列目录；不配不影响使用'
    $('cfg_clientSecret').value = c.clientSecret || ''
    $('hint_clientSecret').textContent = c.hasClientSecret ? '已设置（留空保持不变）' : '官方 API 无下载接口，下载仍靠 C 端 Token'
  } catch (e) {
    toast('读取配置失败：' + e.message)
  }
}

async function saveConfig(e) {
  e.preventDefault()
  const btn = $('saveBtn')
  btn.disabled = true
  btn.textContent = '保存中…'
  try {
    const payload = {
      accessToken: $('cfg_accessToken').value.trim(),
      refreshToken: $('cfg_refreshToken').value.trim(),
      password: $('cfg_password').value.trim(),
      port: Number($('cfg_port').value) || 5246,
      mode: $('cfg_mode').value,
      allowWrite: $('cfg_allowWrite').value === 'true',
      clientId: $('cfg_clientId').value.trim(),
      clientSecret: $('cfg_clientSecret').value.trim(),
    }
    const r = await api('/api/config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    toast(r.needRestart ? '已保存；改端口需停用再启用应用' : '配置已保存并即时生效')
    await loadConfigForm()
    await load()
  } catch (err) {
    toast('保存失败：' + err.message)
  } finally {
    btn.disabled = false
    btn.textContent = '保存配置'
  }
}

function postJson(path, body) {
  return api(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

async function sendSmsCode() {
  const phone = $('login_phone').value.trim()
  if (!phone) { toast('请输入手机号'); return }
  const btn = $('sendCodeBtn')
  btn.disabled = true
  btn.textContent = '发送中…'
  try {
    const r = await postJson('/api/login/sms/send', { phone })
    toast(r.message || '验证码已发送')
    $('loginHint').textContent = '验证码已发到 ' + (r.phone || '手机号') + '，5 分钟内有效'
    let left = 60
    btn.textContent = left + 's 后重发'
    const timer = setInterval(() => {
      left -= 1
      if (left <= 0) { clearInterval(timer); btn.disabled = false; btn.textContent = '发送验证码' }
      else btn.textContent = left + 's 后重发'
    }, 1000)
  } catch (e) {
    toast('发送失败：' + e.message)
    btn.disabled = false
    btn.textContent = '发送验证码'
  }
}

async function smsLogin(e) {
  e.preventDefault()
  const phone = $('login_phone').value.trim()
  const code = $('login_code').value.trim()
  if (!phone || !code) { toast('请填写手机号和短信验证码'); return }
  const btn = $('loginBtn')
  btn.disabled = true
  btn.textContent = '登录中…'
  try {
    await postJson('/api/login/sms/confirm', { phone, code })
    toast('登录成功，Token 已自动保存')
    $('login_code').value = ''
    $('loginHint').textContent = '已自动保存 Token，可直接使用 WebDAV 挂载'
    await loadConfigForm()
    await load()
  } catch (err) {
    toast('登录失败：' + err.message)
  } finally {
    btn.disabled = false
    btn.textContent = '登录并自动保存 Token'
  }
}

function toast(msg) {
  const t = $('toast')
  t.textContent = msg
  t.className = 'toast show'
  clearTimeout(t._timer)
  t._timer = setTimeout(() => { t.className = 'toast' }, 2800)
}

$('refreshBtn').addEventListener('click', () => { load(); toast('已刷新') })
$('configForm').addEventListener('submit', saveConfig)
$('sendCodeBtn').addEventListener('click', sendSmsCode)
$('loginForm').addEventListener('submit', smsLogin)
loadConfigForm()
load()
setInterval(load, 30000)
