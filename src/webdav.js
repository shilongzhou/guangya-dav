/**
 * webdav.js — WebDAV 协议处理（只读为主）
 *
 * 支持的 method：
 *   OPTIONS   capability 探测
 *   PROPFIND  列目录 / 取属性（Depth: 0 / 1 / infinity）
 *   HEAD      取文件属性
 *   GET       下载：默认 302 到 CDN 直链（字节不经过本机，解决 I/O 慢）
 *             mode=proxy 时本地转发（兼容不跟随 302 的客户端）
 *   MKCOL / PUT / DELETE / MOVE  可选写操作（受 allowWrite 控制）
 *
 * 为什么 302 是关键：
 *   飞牛远程挂载底层是 rclone FUSE，任何经过本机的字节流都要多一次拷贝+协议转换。
 *   302 让 rclone 直接连光鸭 CDN 拉流，本机只处理元数据，速度从几百 KB/s
 *   提升到直连带宽。Range 请求由客户端在重定向后直接发给 CDN，天然支持拖动播放。
 */

import { MetaCache } from './cache.js';
import { readBody } from './guangya.js';

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** href 必须是 URL 编码后的路径（每段编码，保留 /） */
function hrefOf(path, prefix) {
  const norm = MetaCache.normalizePath(path);
  const full = (prefix || '') + (norm === '/' ? '/' : norm);
  return full.split('/').map((seg) => encodeURIComponent(seg)).join('/');
}

function rfc1123(tsSec) {
  if (!tsSec) return new Date().toUTCString();
  return new Date(tsSec * 1000).toUTCString();
}

function contentType(name, isDir) {
  if (isDir) return 'httpd/unix-directory';
  const ext = (name.split('.').pop() || '').toLowerCase();
  const map = {
    mp4: 'video/mp4', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
    mov: 'video/quicktime', ts: 'video/mp2t', rmvb: 'video/vnd.rn-realvideo',
    jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif',
    webp: 'image/webp', mp3: 'audio/mpeg', flac: 'audio/flac',
    pdf: 'application/pdf', txt: 'text/plain', zip: 'application/zip',
  };
  return map[ext] || 'application/octet-stream';
}

function etag(node) {
  const src = `${node.fileId}-${node.size}-${node.utime}`;
  let h = 0;
  for (let i = 0; i < src.length; i++) h = ((h << 5) - h + src.charCodeAt(i)) | 0;
  return `"${(h >>> 0).toString(16)}"`;
}

export class WebDAVHandler {
  /**
   * @param {import('./cache.js').MetaCache} cache
   * @param {object} opt
   * @param {string} opt.prefix      WebDAV URL 前缀，如 '/dav' 或 ''
   * @param {string} opt.user        Basic 认证用户
   * @param {string} opt.password    Basic 认证密码
   * @param {boolean} opt.authRequired 是否需要认证
   * @param {boolean} opt.allowWrite   是否允许写操作
   * @param {'redirect'|'proxy'} opt.mode  GET 模式
   * @param {number} opt.maxDepth    PROPFIND 最大深度
   */
  constructor(cache, opt = {}) {
    this.cache = cache;
    this.prefix = (opt.prefix || '').replace(/\/$/, '');
    this.user = opt.user || 'admin';
    this.password = opt.password || 'admin';
    this.authRequired = opt.authRequired ?? true;
    this.allowWrite = opt.allowWrite ?? false;
    this.mode = opt.mode || 'redirect';
    this.maxDepth = opt.maxDepth ?? 2;
  }

  /** 去掉 URL 前缀，得到网盘内路径 */
  stripPrefix(urlPath) {
    let p = decodeURIComponent(urlPath.split('?')[0]);
    if (this.prefix && (p === this.prefix || p.startsWith(this.prefix + '/'))) {
      p = p.slice(this.prefix.length) || '/';
    }
    return MetaCache.normalizePath(p);
  }

  checkAuth(req) {
    if (!this.authRequired) return true;
    const h = req.headers.authorization || '';
    if (!h.startsWith('Basic ')) return false;
    try {
      const [u, p] = Buffer.from(h.slice(6), 'base64').toString('utf8').split(':');
      return u === this.user && p === this.password;
    } catch {
      return false;
    }
  }

  static unauthorized(res) {
    res.writeHead(401, {
      'WWW-Authenticate': 'Basic realm="Guangya DAV", charset="UTF-8"',
      'Content-Length': 0,
    });
    res.end();
  }

  static xml(res, status, body) {
    const buf = Buffer.from(body, 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/xml; charset=utf-8',
      'Content-Length': buf.length,
      'DAV': '1,2',
    });
    res.end(buf);
  }

  /** 构造一个 <response>，children 为 null 表示不带子条目 */
  propResponse(node, path, depth, children) {
    const isDir = node.isDir;
    let xml = '<D:response>';
    xml += `<D:href>${esc(hrefOf(path, this.prefix))}</D:href>`;
    xml += '<D:propstat><D:prop>';
    xml += isDir
      ? '<D:resourcetype><D:collection/></D:resourcetype>'
      : '<D:resourcetype/>';
    xml += `<D:getcontentlength>${isDir ? 0 : node.size}</D:getcontentlength>`;
    xml += `<D:getlastmodified>${rfc1123(node.utime || node.ctime)}</D:getlastmodified>`;
    xml += `<D:getetag>${esc(etag(node))}</D:getetag>`;
    xml += `<D:getcontenttype>${contentType(node.name, isDir)}</D:getcontenttype>`;
    xml += `<D:displayname>${esc(node.name || '/')}</D:displayname>`;
    xml += '<D:supportedlock/>';
    xml += '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat>';
    xml += '</D:response>';

    if (isDir && children) {
      for (const child of children) {
        const cp = MetaCache.joinPath(path, child.name);
        xml += this.propResponse(child, cp, depth, null);
      }
    }
    return xml;
  }

  async handle(req, res) {
    if (!this.checkAuth(req)) return WebDAVHandler.unauthorized(res);

    const method = req.method.toUpperCase();
    const path = this.stripPrefix(req.url || '/');

    try {
      if (method === 'OPTIONS') {
        res.writeHead(200, {
          'Allow': 'OPTIONS, PROPFIND, GET, HEAD' + (this.allowWrite ? ', PUT, MKCOL, DELETE, MOVE' : ''),
          'DAV': '1,2',
          'MS-Author-Via': 'DAV',
          'Content-Length': 0,
        });
        return res.end();
      }

      if (method === 'PROPFIND') {
        return await this.propfind(req, res, path);
      }

      if (method === 'HEAD' || method === 'GET') {
        return await this.get(req, res, path, method === 'HEAD');
      }

      if (this.allowWrite) {
        if (method === 'PUT') return await this.put(req, res, path);
        if (method === 'MKCOL') return await this.mkcol(req, res, path);
        if (method === 'DELETE') return await this.remove(req, res, path);
        if (method === 'MOVE') return await this.move(req, res, path);
      }

      res.writeHead(405, { 'Allow': 'OPTIONS, PROPFIND, GET, HEAD', 'Content-Length': 0 });
      res.end();
    } catch (err) {
      const msg = err?.message || String(err);
      if (!res.headersSent) {
        const code = /不存在|not found|NoSuchKey/i.test(msg) ? 404 : 500;
        res.writeHead(code, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end(msg);
    }
  }

  async propfind(req, res, path) {
    const depthRaw = req.headers.depth ?? '1';
    const depth = depthRaw.toLowerCase() === 'infinity' ? this.maxDepth : Math.min(Number(depthRaw) || 0, this.maxDepth);

    // 只取属性的轻量请求（飞牛/rclone 常用）依然返回完整属性，代价可接受
    const node = await this.cache.resolve(path);
    if (!node) {
      return WebDAVHandler.xml(
        res, 404,
        '<?xml version="1.0" encoding="utf-8"?>' +
        '<D:multistatus xmlns:D="DAV:"><D:response>' +
        `<D:href>${esc(hrefOf(path, this.prefix))}</D:href>` +
        '<D:status>HTTP/1.1 404 Not Found</D:status>' +
        '</D:response></D:multistatus>',
      );
    }

    let children = null;
    if (node.isDir && depth >= 1) {
      children = await this.cache.children(node.fileId === 'root' ? '' : node.fileId);
      // 建 path 索引，后续 GET 不必再逐级解析
      for (const c of children) this.cache.indexNode(c, path === '/' ? '' : path);
    }

    let body = '<?xml version="1.0" encoding="utf-8"?>';
    body += '<D:multistatus xmlns:D="DAV:">';
    body += this.propResponse(node, path, depth, children);
    body += '</D:multistatus>';
    return WebDAVHandler.xml(res, 207, body);
  }

  async get(req, res, path, isHead) {
    const node = await this.cache.resolve(path);
    if (!node || node.isDir) {
      res.writeHead(node?.isDir ? 405 : 404, { 'Content-Length': 0 });
      return res.end();
    }

    const headers = {
      'Content-Type': contentType(node.name, false),
      'Content-Length': String(node.size),
      'Accept-Ranges': 'bytes',
      'ETag': etag(node),
      'Last-Modified': rfc1123(node.utime || node.ctime),
    };

    if (isHead) {
      res.writeHead(200, headers);
      return res.end();
    }

    // 条件请求：命中则 304，省掉整段传输
    const inm = req.headers['if-none-match'];
    const ims = req.headers['if-modified-since'];
    if (inm && inm === headers.ETag) {
      res.writeHead(304, { ETag: headers.ETag });
      return res.end();
    }
    if (ims && new Date(ims).getTime() >= new Date(headers['Last-Modified']).getTime()) {
      res.writeHead(304, { ETag: headers.ETag });
      return res.end();
    }

    const { url, headers: extra } = await this.cache.downloadUrl(node.fileId);

    if (this.mode === 'redirect') {
      // 让客户端直接连 CDN；Range 由客户端在跟随重定向后直发 CDN。
      //
      // 两个必须遵守的要点（否则 302 直连反而更慢/不可用）：
      // 1) 302 响应体为空，Content-Length 必须为 0。若沿用文件的 node.size（可达几十 MB），
      //    客户端会一直等这个 body，直到 keep-alive 超时（实测 ~5~6s）——每次 GET 白等一轮。
      // 2) 绝不改写 CDN 签名直链（signedURL 带 ts/s/at 等签名参数）。把 Range 塞进 query
      //    会破坏签名 → CDN 返回 200 但 0 字节，视频拖动/播放失效。客户端跟随 302 时
      //    会自带原始 Range 头直发 CDN，无需也不应改动 Location。
      res.writeHead(302, {
        ...headers,
        ...sanitizeHeaders(extra),
        'Content-Length': '0',
        'Connection': 'close',
        Location: url,
        'Cache-Control': 'private, max-age=300',
      });
      return res.end();
    }

    // proxy 模式：本地转发，显式支持 Range
    return this.proxyStream(req, res, url, extra, headers);
  }

  async proxyStream(req, res, url, extra, baseHeaders) {
    const forward = {
      ...sanitizeHeaders(extra),
      'user-agent': 'GuangyaDAV/1.0',
    };
    if (req.headers.range) forward.Range = req.headers.range;

    const upstream = await fetch(url, { headers: forward, redirect: 'follow' });
    const status = upstream.status === 206 ? 206 : 200;
    const out = {
      ...baseHeaders,
      'Content-Type': upstream.headers.get('content-type') || baseHeaders['Content-Type'],
    };
    // baseHeaders 的 Content-Length 是完整文件大小；Range 转发时必须以实际上游长度为准，
    // 上游没给长度就移除（改用 chunked），否则声明与实际字节不符会导致客户端挂起。
    delete out['Content-Length'];
    const cl = upstream.headers.get('content-length');
    if (cl) out['Content-Length'] = cl;
    const cr = upstream.headers.get('content-range');
    if (cr) out['Content-Range'] = cr;
    const ar = upstream.headers.get('accept-ranges');
    if (ar) out['Accept-Ranges'] = ar;
    res.writeHead(status, out);

    if (!upstream.body) return res.end();
    const reader = upstream.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!res.write(Buffer.from(value))) {
          await new Promise((r) => res.once('drain', r));
        }
      }
    } finally {
      reader.releaseLock();
      res.end();
    }
  }

  // --------------------------- 可选写操作（尽力而为） ---------------------------
  /** PUT 上传：rclone sync/copy 写入走这里 */
  async put(req, res, path) {
    const parent = MetaCache.parentPath(path);
    const name = path.slice(path.lastIndexOf('/') + 1);
    if (!name) return res.writeHead(400, { 'Content-Length': 0 }).end();

    const parentNode = await this.cache.resolve(parent);
    const parentId = parentNode && parentNode.fileId !== 'root' ? parentNode.fileId : '';

    const buf = await readBody(req);
    const contentType = req.headers['content-type'] || 'application/octet-stream';
    const info = await this.cache.client.uploadBuffer(buf, name, parentId, contentType);

    // 使承载该文件的目录列表缓存与新文件节点失效，下次 PROPFIND 立即看到新文件。
    // 必须用已解析的 parentNode 显式清 dirCache：旧的 invalidate(parent) 先把父节点
    // 从 nodeCache 删掉，导致随后 invalidate(path) 找不到父 fileId，目录缓存不清 →
    // 写入后新文件在缓存周期内不可见、DELETE 报 404（对齐 OpenList 写后立即可见）。
    this.cache.invalidateAfterWrite(path, parentNode);

    const d = info?.data || info || {};
    const etag = d.md5 || d.gcid || '';
    res.writeHead(201, {
      ...(etag ? { ETag: `"${etag}"` } : {}),
      'Content-Length': 0,
    });
    res.end();
  }

  async mkcol(req, res, path) {
    const parent = MetaCache.parentPath(path);
    const name = path.slice(path.lastIndexOf('/') + 1);
    const pnode = await this.cache.resolve(parent);
    await this.cache.client.createDir(name, pnode?.fileId === 'root' ? '' : pnode?.fileId || '');
    // 同 PUT：显式用父节点清目录列表缓存，避免新建子目录在缓存周期内不可见
    this.cache.invalidateAfterWrite(path, pnode);
    res.writeHead(201, { 'Content-Length': 0 });
    res.end();
  }

  async remove(req, res, path) {
    const node = await this.cache.resolve(path);
    if (!node) return res.writeHead(404).end();
    await this.cache.client.deleteFiles([node.fileId]);
    this.cache.invalidate(path);
    res.writeHead(204, { 'Content-Length': 0 });
    res.end();
  }

  async move(req, res, path) {
    const dest = req.headers.destination || '';
    let destPath = new URL(dest, 'http://localhost').pathname;
    if (this.prefix && destPath.startsWith(this.prefix)) destPath = destPath.slice(this.prefix.length);
    destPath = MetaCache.normalizePath(destPath);
    const node = await this.cache.resolve(path);
    const parent = await this.cache.resolve(MetaCache.parentPath(destPath));
    if (!node || !parent) return res.writeHead(404).end();
    await this.cache.client.moveFiles([node.fileId], parent.fileId === 'root' ? '' : parent.fileId);
    this.cache.invalidate(path);
    this.cache.invalidate(destPath);
    res.writeHead(201, { 'Content-Length': 0 });
    res.end();
  }
}

/** 只保留白名单请求头，避免把光鸭内部鉴权头暴露给客户端 */
function sanitizeHeaders(extra) {
  const allow = new Set([
    'content-type', 'content-length', 'accept-ranges', 'etag',
    'last-modified', 'content-disposition', 'cache-control',
  ]);
  const out = {};
  for (const [k, v] of Object.entries(extra || {})) {
    if (allow.has(k.toLowerCase())) out[k] = v;
  }
  return out;
}
