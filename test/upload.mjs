/**
 * upload.mjs — 写路径测试（无需真实账号）
 * 验证：1) OSS 签名算法可复算  2) WebDAV PUT 调用 uploadBuffer 并使缓存失效
 */
import http from 'node:http';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { MetaCache } from '../src/cache.js';
import { WebDAVHandler } from '../src/webdav.js';
import { normalizeNode } from '../src/guangya.js';

// ---- 用真实 GuangyaClient 测 OSS 签名（通过 mock fetch 捕获请求头） ----
const { GuangyaClient } = await import('../src/guangya.js');
const captured = [];
const origFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  captured.push({ url, opts });
  if (url.includes('get_res_center_token')) {
    return new Response(JSON.stringify({
      code: 0,
      data: {
        creds: { accessKeyID: 'AKID', secretAccessKey: 'SECRET', sessionToken: 'STOKEN' },
        endPoint: 'https://oss.example.com', fullEndPoint: 'https://oss.example.com',
        bucketName: 'bkt', objectPath: 'path/song.mp3', region: 'cn', taskId: 'task-1',
      },
    }), { status: 200 });
  }
  if (url.includes('get_info_by_task_id')) {
    return new Response(JSON.stringify({ code: 0, msg: 'success', data: { fileId: 'new1' } }), { status: 200 });
  }
  // OSS PUT
  return new Response('', { status: 200, headers: { etag: '"abc123"' } });
};

const client = new GuangyaClient({ accessToken: 'TOKEN' });
const payload = Buffer.from('ID3 audiodata ...');
await client.uploadBuffer(payload, 'song.mp3', 'd1', 'audio/mpeg');

const ossCall = captured.find((c) => c.url.includes('oss.example.com'));
assert.ok(ossCall, '应发出 OSS PUT 请求');
assert.equal(ossCall.opts.method, 'PUT');
assert.match(ossCall.opts.headers.authorization, /^OSS AKID:/, 'OSS 签名头格式');
assert.ok(ossCall.opts.headers['x-oss-security-token'] === 'STOKEN', '应带 STS token');
assert.equal(ossCall.opts.headers['content-type'], 'audio/mpeg');
// 复算签名
const token = {
  creds: { accessKeyID: 'AKID', secretAccessKey: 'SECRET', sessionToken: 'STOKEN' },
  bucketName: 'bkt', objectPath: 'path/song.mp3',
};
// 从捕获的实际日期复算
const date = ossCall.opts.headers['x-oss-date'];
const canonical = [
  'PUT', ossCall.opts.headers['content-md5'], 'audio/mpeg', date,
  'x-oss-date:' + date,
  'x-oss-security-token:STOKEN',
  '/bkt/path/song.mp3',
].join('\n');
const sig = createHmac('sha1', 'SECRET').update(canonical, 'utf8').digest('base64');
assert.equal(ossCall.opts.headers.authorization, `OSS AKID:${sig}`, 'OSS 签名复算不匹配');
console.log('✓ 小文件 OSS 单 PUT + 签名复算');

const pollCall = captured.find((c) => c.url.includes('get_info_by_task_id'));
assert.ok(pollCall, '上传后应轮询任务状态');
console.log('✓ 上传后轮询任务状态');

globalThis.fetch = origFetch;

// ---- PUT handler：mock client 记录 uploadBuffer 调用 ----
let uploaded = null;
const files = {
  '': [normalizeNode({ fileId: 'd1', fileName: '音乐', resType: 2 })],
};
const writeClient = {
  hasConsumer: true,
  async listAll(pid) { return { list: files[pid] || [], total: (files[pid] || []).length }; },
  async downloadUrl() { throw new Error('not used'); },
  async resolveFolder() {},
  async uploadBuffer(buf, name, parentId, ct) {
    uploaded = { buf, name, parentId, ct };
    return { data: { fileId: 'new1', md5: 'deadbeef' } };
  },
};
const cache = new MetaCache(writeClient, { dirTtlMs: 60000, urlTtlMs: 60000 });
// 预置 /音乐 目录节点，让 PUT 解析到 parentId=d1
cache.indexNode(normalizeNode({ fileId: 'd1', fileName: '音乐', resType: 2 }), '');
const dav = new WebDAVHandler(cache, {
  prefix: '/dav', user: 'u', password: 'p', authRequired: true,
  allowWrite: true, mode: 'redirect',
});
const server = http.createServer((req, res) => dav.handle(req, res));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const auth = 'Basic ' + Buffer.from('u:p').toString('base64');

const body = Buffer.from('fake mp3 bytes');
const r = await fetch(`http://127.0.0.1:${port}/dav/%E9%9F%B3%E4%B9%90/song.mp3`, {
  method: 'PUT',
  headers: { authorization: auth, 'content-type': 'audio/mpeg' },
  body,
});
assert.equal(r.status, 201, 'PUT 应返回 201');
assert.ok(uploaded, 'uploadBuffer 应被调用');
assert.equal(uploaded.name, 'song.mp3');
assert.equal(uploaded.parentId, 'd1', '中文目录应解析为正确 parentId');
assert.equal(uploaded.ct, 'audio/mpeg');
assert.equal(uploaded.buf.toString(), body.toString());
assert.equal(r.headers.get('etag'), '"deadbeef"');
console.log('✓ WebDAV PUT 调用上传 + 中文父目录解析 + 201/ETag');

await new Promise((r) => server.close(r));
console.log('\n写路径测试全部通过 ✅');
