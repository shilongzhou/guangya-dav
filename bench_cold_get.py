#!/usr/bin/env python3
"""专项复测：冷启动首次 GET 500 `Cannot read properties of null (reading 'isDir')`。

用 POST /api/config 传无效 mode（校验后 changed=[]，不改任何真实配置）触发
cache.clearAll()，制造干净冷启动；然后对同一个文件：
  A. 冷 GET（不跟随 302）-> 观察是否 500
  B. 预热父目录 PROPFIND 后 GET -> 应稳定 302
  C. 连续多轮 A，统计 500 出现率与是否「首次失败、之后成功」

同一文件：迷人的危险2025 - 偲雯.flac (48.42MB)
"""
from __future__ import annotations
import subprocess, urllib.parse, re, json, statistics, sys

HOST = "192.168.0.20"
B = f"http://{HOST}:5246"
U, P = "guangya", "guangya123"
FILE = "FnOS/music/C/偲雯/迷人的危险2025/迷人的危险2025 - 偲雯.flac"
PARENT = "FnOS/music/C/偲雯/迷人的危险2025/"
FURL = B + "/dav" + urllib.parse.quote("/" + FILE, safe="/")
PURL = B + "/dav" + urllib.parse.quote("/" + PARENT, safe="/")


def clear_cache() -> dict:
    r = subprocess.run(["curl", "-s", "--max-time", "10", "-X", "POST",
                        "-H", "Content-Type: application/json",
                        "-d", '{"mode":"__clear_cache_only__"}', B + "/api/config"],
                       capture_output=True, text=True, timeout=15)
    try:
        return json.loads(r.stdout)
    except Exception:
        return {"raw": r.stdout}


def stats() -> str:
    r = subprocess.run(["curl", "-s", "--max-time", "10", B + "/stats"],
                       capture_output=True, text=True, timeout=15)
    try:
        c = json.loads(r.stdout).get("cache", {})
        return (f"dir={c.get('dir',{}).get('size')} url={c.get('url',{}).get('size')} "
                f"node={c.get('node',{}).get('size')} idx={c.get('pathsIndexed')}")
    except Exception:
        return "?"


def get_file() -> dict:
    # 不跟随 302，只看 DAV 自身响应；同时抓 body 错误信息
    with __import__("tempfile").NamedTemporaryFile(delete=False) as tf:
        out = tf.name
    cmd = ["curl", "-s", "-o", out,
           "-w", "%{http_code}|%{time_starttransfer}|%{time_total}",
           "--max-time", "30", "-u", f"{U}:{P}", "-H", "Range: bytes=0-0",
           "--max-redirs", "0", FURL]
    r = subprocess.run(cmd, capture_output=True, text=True, timeout=40)
    body = open(out, "rb").read().decode("utf-8", "replace").strip()
    import os
    os.unlink(out)
    parts = r.stdout.strip().split("|")
    if len(parts) < 3:
        return {"status": 0, "sec": 0, "body": body}
    return {"status": int(parts[0]), "sec": float(parts[2]), "body": body}


def propfind_parent() -> int:
    r = subprocess.run(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}",
                        "--max-time", "30", "-u", f"{U}:{P}", "-X", "PROPFIND",
                        "-H", "Depth: 1", PURL], capture_output=True, text=True, timeout=40)
    return int(r.stdout.strip() or 0)


def main():
    print("=" * 78)
    print(f"冷启动首次 GET 500 专项复测 — {B}/dav")
    print(f"文件: {FILE}")
    print("=" * 78)

    print("\n[A] 冷启动直接 GET（每轮先 clearAll）")
    statuses = []
    for i in range(6):
        clear_cache()
        cs = stats()
        g = get_file()
        statuses.append(g["status"])
        flag = "  <== 500" if g["status"] == 500 else ""
        print(f"  轮{i+1}: cache[{cs}] -> HTTP {g['status']} {g['sec']*1000:.0f}ms "
              f"body={g['body'][:60]!r}{flag}")
    from collections import Counter
    print(f"  A 汇总: {dict(Counter(statuses))}  首次={statuses[0]}")

    print("\n[B] 冷启动 -> 预热父目录 PROPFIND -> GET")
    for i in range(3):
        clear_cache()
        pf = propfind_parent()
        g = get_file()
        print(f"  轮{i+1}: PROPFIND父={pf} -> GET HTTP {g['status']} "
              f"{g['sec']*1000:.0f}ms")

    print("\n[C] 单次 clearAll 后连续 GET（不复热，看首次/后续差异）")
    clear_cache()
    seq = []
    for i in range(5):
        g = get_file()
        seq.append(g["status"])
        print(f"  第{i+1}次 GET: HTTP {g['status']} {g['sec']*1000:.0f}ms "
              f"{'body='+repr(g['body'][:50]) if g['status']!=302 else ''}")
    print(f"  C 序列: {seq}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
