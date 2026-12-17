#!/usr/bin/env python3
"""创建/更新 GitHub Release 并上传 FPK 资产。

安全要点：token 从同目录 .pat.txt（或 GITHUB_TOKEN）读取，不写入命令行/文件。
幂等：同名 tag 已存在则复用，并清理该 release 的同名旧资产后重传。

用法：
  python3 release_github.py                    # 发布 dist/ 下当前 package.json 版本
  python3 release_github.py --version 1.0.19   # 指定版本
"""
from __future__ import annotations

import argparse
import json
import os
import urllib.request
import urllib.error
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = "shilongzhou/guangya-dav"
API = f"https://api.github.com/repos/{REPO}"


def log(m: str) -> None:
    print(m, flush=True)


def token() -> str:
    t = os.environ.get("GITHUB_TOKEN", "").strip()
    if t:
        return t
    return (HERE / ".pat.txt").read_text(encoding="utf-8").strip().splitlines()[0].strip()


def req(method: str, path: str, tok: str, payload=None, raw: bytes | None = None,
        content_type: str | None = None):
    data = raw if raw is not None else (json.dumps(payload).encode() if payload is not None else None)
    url = path if path.startswith("http") else f"{API}{path}"
    r = urllib.request.Request(url, data=data, method=method)
    r.add_header("Authorization", f"Bearer {tok}")
    r.add_header("Accept", "application/vnd.github+json")
    r.add_header("X-GitHub-Api-Version", "2022-11-28")
    r.add_header("User-Agent", "guangya-dav-release")
    if content_type:
        r.add_header("Content-Type", content_type)
    try:
        with urllib.request.urlopen(r, timeout=120) as resp:
            body = resp.read().decode("utf-8")
            return json.loads(body) if body else {}
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"{method} {path} HTTP {e.code}: {detail[:400]}")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--version", default="")
    args = ap.parse_args()
    version = args.version or json.loads((HERE / "package.json").read_text())["version"]
    tag = f"v{version}"

    fpk = HERE / "dist" / f"guangya-dav-{version}-all.fpk"
    sha = HERE / "dist" / f"guangya-dav-{version}-all.fpk.sha256"
    for p in (fpk, sha):
        if not p.is_file():
            log(f"[错误] 缺少产物 {p}")
            return 2

    tok = token()
    log(f"[1/4] 版本 {version}，tag {tag}，产物 {fpk.name} ({fpk.stat().st_size} bytes)")

    # 复用同名 release 或新建
    releases = req("GET", "/releases", tok)
    existing = next((x for x in releases if x["tag_name"] == tag), None)
    if existing:
        log(f"[2/4] Release {tag} 已存在（id={existing['id']}），复用")
        rel = existing
        # 清理同名旧资产，保证幂等
        for a in rel["assets"]:
            if a["name"] in (fpk.name, sha.name):
                req("DELETE", f"/releases/assets/{a['id']}", tok)
                log(f"       删除旧资产 {a['name']}")
    else:
        log("[2/4] 创建新 Release...")
        rel = req("POST", "/releases", tok, payload={
            "tag_name": tag,
            "name": f"guangya-dav {version}",
            "body": (
                f"## guangya-dav {version}（通用 all 包，x86 / ARM 通用）\n\n"
                "飞牛 NAS WebDAV 挂载，本地端口 5246、路径 /dav。\n\n"
                "### 修复\n"
                "- 冷启动首次 GET 500；写入后新文件不可见 / DELETE 404\n"
                "- token 全链路：并发刷新 singleflight、请求前主动刷新、\n"
                "  配置回调保留过期时间、保存配置不回滚新 token、\n"
                "  短信登录落盘过期时间、刷新默认回写\n\n"
                f"sha256 见 `{sha.name}`，校验：`shasum -a 256 -c {sha.name}`"
            ),
            "draft": False,
            "prerelease": False,
        })
        log(f"       已创建 Release id={rel['id']}")

    # 上传资产（GitHub 要求 upload URL，带 ?name=）
    upload_url = rel["upload_url"].split("{")[0]
    log("[3/4] 上传资产...")
    for p in (fpk, sha):
        u = f"{upload_url}?name={p.name}"
        asset = req("POST", u, tok, raw=p.read_bytes(), content_type="application/octet-stream")
        log(f"       ✓ {p.name} (id={asset.get('id')})")

    log("[4/4] 回读校验...")
    final = req("GET", f"/releases/{rel['id']}", tok)
    names = [a["name"] for a in final["assets"]]
    ok = fpk.name in names and sha.name in names
    log(f"       资产列表: {names}")
    log(f"[完成] Release: {final['html_url']}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
