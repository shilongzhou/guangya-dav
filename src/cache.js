/**
 * cache.js — 三层缓存，解决 WebDAV 挂载 I/O 慢的核心
 *
 * 慢的根源（来自飞牛社区实测）：
 *   1) 每次 PROPFIND 都去请求网盘 API 列目录 → 目录一大就卡；
 *   2) 每次 GET 都重新换下载直链 → 多一次往返；
 *   3) 文件大小/时间等元数据重复查询；
 *   4) 数据经过本地中转（FUSE/代理）→ 带宽腰斩。
 *
 * 对策：
 *   - nodeCache:  path/fileId → 归一化节点（内存，长 TTL）
 *   - dirCache:   parentId → 子节点列表（内存，TTL 可配）
 *   - urlCache:   fileId → {url, headers, exp}（短 TTL，直链会过期）
 *   - 单飞(singleflight)：同一 key 并发只打一次 API，避免惊群
 *   - GET 返回 302 直链（在 webdav.js），字节流不经过本机 → 真正解决 I/O
 */

import { normalizeNode } from './guangya.js';

class TTLCache {
  constructor(ttlMs, max = 5000) {
    this.ttl = ttlMs;
    this.max = max;
    this.map = new Map(); // key -> {value, exp}
    this.inflight = new Map(); // key -> Promise
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    const e = this.map.get(key);
    if (!e) { this.misses++; return undefined; }
    if (e.exp && Date.now() > e.exp) {
      this.map.delete(key);
      this.misses++;
      return undefined;
    }
    this.hits++;
    return e.value;
  }

  set(key, value, ttlMs) {
    if (this.map.size >= this.max) {
      // 简单 LRU：删掉最早插入的一个
      const first = this.map.keys().next().value;
      if (first !== undefined) this.map.delete(first);
    }
    this.map.set(key, {
      value,
      exp: ttlMs === 0 ? 0 : Date.now() + (ttlMs ?? this.ttl),
    });
  }

  delete(key) {
    this.map.delete(key);
  }

  clear() {
    this.map.clear();
  }

  /** 并发合并：同 key 的多个请求只执行一次 loader */
  async load(key, loader, ttlMs) {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    if (this.inflight.has(key)) return this.inflight.get(key);
    const p = (async () => {
      try {
        const value = await loader();
        if (value !== undefined && value !== null) this.set(key, value, ttlMs);
        return value;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, p);
    return p;
  }

  stats() {
    return { size: this.map.size, hits: this.hits, misses: this.misses };
  }
}

export class MetaCache {
  /**
   * @param {import('./guangya.js').GuangyaClient} client
   * @param {object} opt
   * @param {number} opt.dirTtlMs   目录列表缓存毫秒
   * @param {number} opt.urlTtlMs   下载直链缓存毫秒
   * @param {number} opt.nodeTtlMs  节点缓存毫秒
   * @param {number} opt.prefetch  预取子目录数量(0 关闭)
   */
  constructor(client, opt = {}) {
    this.client = client;
    this.dirTtlMs = opt.dirTtlMs ?? 5 * 60 * 1000;
    this.urlTtlMs = opt.urlTtlMs ?? 3 * 60 * 1000;
    this.nodeTtlMs = opt.nodeTtlMs ?? 30 * 60 * 1000;
    this.prefetch = opt.prefetch ?? 0;

    this.dirCache = new TTLCache(this.dirTtlMs, 3000);
    this.urlCache = new TTLCache(this.urlTtlMs, 3000);
    this.nodeCache = new TTLCache(this.nodeTtlMs, 10000);
    // path -> node，根节点固定
    this.root = {
      fileId: 'root', name: '', size: 0, isDir: true,
      ctime: 0, utime: 0, md5: '', gcid: '', raw: {},
    };
    this.nodeCache.set('/', this.root, 0);
    this.nodeCache.set('', this.root, 0);
  }

  /** 规范化 WebDAV 路径：去尾斜杠、避免 ..、统一前导 / */
  static normalizePath(p) {
    let s = decodeURIComponent(String(p || ''));
    s = s.split('?')[0].split('#')[0];
    s = s.replace(/\\/g, '/');
    const parts = [];
    for (const seg of s.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') { parts.pop(); continue; }
      parts.push(seg);
    }
    return '/' + parts.join('/');
  }

  static parentPath(p) {
    const n = MetaCache.normalizePath(p);
    if (n === '/') return '/';
    return n.slice(0, n.lastIndexOf('/')) || '/';
  }

  static joinPath(parent, name) {
    const p = MetaCache.normalizePath(parent);
    return (p === '/' ? '' : p) + '/' + name;
  }

  /** 解析路径 → 节点。根目录直接返回；其余逐级查父目录列表。 */
  async resolve(path) {
    const norm = MetaCache.normalizePath(path);
    if (norm === '/') return this.root;
    const cached = this.nodeCache.get(norm);
    if (cached) return cached;

    const parentPath = MetaCache.parentPath(norm);
    const name = norm.slice(norm.lastIndexOf('/') + 1);
    const parent = await this.resolve(parentPath);
    if (!parent || !parent.isDir) return null;

    const children = await this.children(parent.fileId === 'root' ? '' : parent.fileId);
    const found = children.find((c) => c.name === name);
    if (!found) return null;
    const node = { ...found, path: norm };
    this.nodeCache.set(norm, node, this.nodeTtlMs);
    return node;
  }

  /** 列目录（带缓存 + 单飞 + 后台预取） */
  async children(parentId) {
    const key = parentId || '';
    return this.dirCache.load(key, async () => {
      const { list } = await this.client.listAll(key);
      const nodes = list.map(normalizeNode).filter((n) => n.fileId);
      // 顺手把节点写进 nodeCache，供 GET/HEAD 命中
      for (const n of nodes) {
        const parentPath = this.pathOfId.get(n.fileId);
        if (parentPath) this.nodeCache.set(MetaCache.joinPath(parentPath, n.name), { ...n, path: MetaCache.joinPath(parentPath, n.name) }, this.nodeTtlMs);
      }
      // 轻量预取：对前 N 个子目录后台异步拉取，不阻塞当前响应
      if (this.prefetch > 0) {
        const dirs = nodes.filter((n) => n.isDir).slice(0, this.prefetch);
        setImmediate(() => {
          for (const d of dirs) {
            this.dirCache.load(d.fileId, async () => {
              const r = await this.client.listAll(d.fileId);
              return r.list.map(normalizeNode).filter((x) => x.fileId);
            }).catch(() => {});
          }
        });
      }
      return nodes;
    }, this.dirTtlMs);
  }

  /** fileId → 所在路径（辅助索引，避免重复逐级解析） */
  pathOfId = new Map();

  indexNode(node, parentPath) {
    if (!node?.fileId) return;
    this.pathOfId.set(node.fileId, parentPath);
  }

  /** 获取下载直链（带缓存 + 单飞） */
  downloadUrl(fileId) {
    return this.urlCache.load(`url:${fileId}`, async () => {
      const r = await this.client.downloadUrl(fileId);
      return r;
    }, this.urlTtlMs);
  }

  invalidate(path) {
    const norm = MetaCache.normalizePath(path);
    this.nodeCache.delete(norm);
    const parent = MetaCache.parentPath(norm);
    const parentNode = this.nodeCache.get(parent);
    if (parentNode) this.dirCache.delete(parentNode.fileId === 'root' ? '' : parentNode.fileId);
  }

  /**
   * 写操作后使「承载写入目标的目录列表缓存」与新节点失效。
   * 与 invalidate() 的区别：直接接收调用方已解析好的 parentNode，不依赖它此刻
   * 是否还在 nodeCache 中。PUT/MKCOL 若沿用 invalidate(parent) 先把父节点删掉，
   * 随后的 invalidate(path) 就拿不到父 fileId → 目录列表缓存不清 → 新文件在
   * 缓存周期内 PROPFIND 看不到、DELETE 报 404（只有 clearAll 才恢复）。
   * @param {string} path 写入的文件/目录完整路径
   * @param {object} parentNode 父目录节点（含 fileId）
   */
  invalidateAfterWrite(path, parentNode) {
    const norm = MetaCache.normalizePath(path);
    this.nodeCache.delete(norm);
    const id = parentNode && parentNode.fileId !== 'root' ? parentNode.fileId : '';
    this.dirCache.delete(id);
    // 父目录节点自身也失效，使下次 resolve(parent) 重新走真实列表
    this.nodeCache.delete(MetaCache.parentPath(norm));
  }

  /** 清空所有缓存（配置/token 变更时调用，确保用新凭证重新取数据） */
  clearAll() {
    this.dirCache.clear();
    this.urlCache.clear();
    this.nodeCache.clear();
    this.pathOfId.clear();
    this.nodeCache.set('/', this.root, 0);
    this.nodeCache.set('', this.root, 0);
  }

  stats() {
    return {
      dir: this.dirCache.stats(),
      url: this.urlCache.stats(),
      node: this.nodeCache.stats(),
      pathsIndexed: this.pathOfId.size,
    };
  }
}
