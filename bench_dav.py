#!/usr/bin/env python3
"""WebDAV I/O 与文件读取测速：对比飞牛上的两个 DAV 源。

从本机 Mac 经网络测 192.168.0.20 上的两个 WebDAV：
  - OpenList DAV : http://192.168.0.20:6379/dav   (qilanweb)
  - 光鸭 DAV     : http://192.168.0.20:5246/dav   (guangya)

四项测试：
  1) 目录 I/O    : 连续 PROPFIND Depth:1，avg / p95 / req/s
  2) 顺序读取    : HTTP GET 完整下载真实文件，吞吐 MB/s（跟随 302 直链）
  3) 直链解析    : GET Range 0-0 不跟随重定向，看是否 302 及解析延迟
  4) Range/并发  : 首/尾 1MB 分段读取；多线程并发分段总吞吐

传输层用 curl（沙箱环境下 Python socket 被限制，curl 可用）。
用法：
  python3 bench_dav.py                 # 自动发现文件并跑全部测试
  python3 bench_dav.py --quick         # 减少循环次数快速验证
"""
from __future__ import annotations

import argparse
import concurrent.futures
import os
import re
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.parse
from dataclasses import dataclass

HOST = "192.168.0.20"


@dataclass
class DavSource:
    name: str
    host: str
    dav_prefix: str
    dir_path: str
    roots: list[str]
    user: str
    password: str
    file_url: str = ""
    file_size: int = 0


SOURCES = [
    DavSource("OpenList(6379)", f"http://{HOST}:6379", "/dav", "/dav/guangya/music/",
              ["/dav/quark", "/dav/guangya/music/A", "/dav/guangya/music/B", "/dav/guangya"],
              "qilanweb", "1988712+qQ"),
    DavSource("光鸭DAV(5246)", f"http://{HOST}:5246", "/dav", "/dav/FnOS/music/",
              ["/dav/%E6%9D%A5%E8%87%AA%EF%BC%9A%E5%88%86%E4%BA%AB", "/dav/FnOS/music/A", "/dav/FnOS/music/B"],
              "guangya", "guangya123"),
]


def full_url(src: DavSource, href: str) -> str:
    if href.startswith("http"):
        return href
    return src.host + (href if href.startswith("/") else "/" + href)


def request(src: DavSource, url: str, method: str = "GET", headers: dict | None = None,
            timeout: int = 60, follow: bool = True) -> dict:
    """用 curl 发请求。返回 status/ttfb/total/size/headers/body。"""
    with tempfile.NamedTemporaryFile(delete=False) as tf:
        out = tf.name
    cmd = ["curl", "-s", "-o", out,
           "-w", "%{http_code}|%{time_starttransfer}|%{time_total}|%{size_download}|%{num_redirects}",
           "--max-time", str(timeout), "-u", f"{src.user}:{src.password}",
           "-X", method, url]
    if follow:
        cmd.insert(1, "-L")
    else:
        cmd += ["--max-redirs", "0"]
    for k, v in (headers or {}).items():
        cmd += ["-H", f"{k}: {v}"]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout + 5)
        parts = p.stdout.strip().split("|")
        if len(parts) < 4:
            return {"status": 0, "ttfb": 0, "total": 0, "size": 0, "body": b"", "redirects": 0}
        status = int(parts[0]); ttfb = float(parts[1]); total = float(parts[2])
        size = int(parts[3]); redirects = int(parts[4]) if len(parts) > 4 else 0
        with open(out, "rb") as f:
            body = f.read()
        # 用 -D 单独抓一次响应头给直链测试用（只在需要时由调用方再取）
        return {"status": status, "ttfb": ttfb, "total": total, "size": size,
                "body": body, "redirects": redirects, "cmd": cmd}
    finally:
        try:
            os.unlink(out)
        except OSError:
            pass


def get_location(src: DavSource, url: str) -> str:
    p = subprocess.run(["curl", "-s", "-D", "-", "-o", "/dev/null", "--max-time", "15",
                        "-u", f"{src.user}:{src.password}", "-X", "GET",
                        "-H", "Range: bytes=0-0", "--max-redirs", "0", url],
                       capture_output=True, text=True, timeout=20)
    m = re.search(r"[Ll]ocation:\s*(\S+)", p.stdout)
    return m.group(1).strip() if m else ""


def human(n: float) -> str:
    return f"{n/1048576:.2f} MB/s" if n else "-"


def pct(sorted_vals: list[float], p: int) -> float:
    if not sorted_vals:
        return 0.0
    k = (len(sorted_vals) - 1) * p / 100
    f = int(k); c = min(f + 1, len(sorted_vals) - 1)
    return sorted_vals[f] + (sorted_vals[c] - sorted_vals[f]) * (k - f)


def propfind(src: DavSource, url: str, depth: str = "1", timeout: int = 25) -> list[tuple[int, str]]:
    res = request(src, url, method="PROPFIND", headers={"Depth": depth}, timeout=timeout)
    body = res["body"].decode("utf-8", "replace")
    out = []
    for m in re.finditer(r"<[Dd]:response>(.*?)</[Dd]:response>", body, re.S):
        b = m.group(1)
        hm = re.search(r"<[Dd]:href>(.*?)</[Dd]:href>", b)
        sm = re.search(r"<[Dd]:getcontentlength>(\d+)</[Dd]:getcontentlength>", b)
        if hm:
            out.append((int(sm.group(1)) if sm else -1, hm.group(1)))
    return out


def find_big_file(src: DavSource, min_size: int, max_dirs: int = 45, max_depth: int = 4) -> tuple[str, int] | None:
    queue = [(h, 0) for h in src.roots]
    seen: set[str] = set()
    visited = 0
    while queue and visited < max_dirs:
        href, depth = queue.pop(0)
        key = urllib.parse.unquote(href)
        if key in seen:
            continue
        seen.add(key)
        entries = propfind(src, full_url(src, href), "1", timeout=20)
        visited += 1
        files = [(s, h) for s, h in entries if s >= 0]
        files.sort(reverse=True)
        for s, h in files:
            if s >= min_size:
                return full_url(src, h), s
        if depth < max_depth:
            for s, h in entries:
                if s == -1 and h.rstrip("/").endswith("/"):
                    if urllib.parse.unquote(h) not in seen:
                        queue.append((h, depth + 1))
    return None


def bench_propfind(src: DavSource, dir_href: str, n: int) -> dict:
    url = full_url(src, dir_href)
    lat = []
    for _ in range(n):
        r = request(src, url, method="PROPFIND", headers={"Depth": "1"}, timeout=30)
        lat.append(r["total"])
        if r["status"] not in (200, 207):
            return {"error": f"PROPFIND {r['status']}"}
    s = sorted(lat)
    return {"n": n, "avg": statistics.mean(s), "p95": pct(s, 95), "rps": n / sum(s)}


def bench_redirect(src: DavSource, file_url: str) -> dict:
    r = request(src, file_url, method="GET", headers={"Range": "bytes=0-0"},
                timeout=30, follow=False)
    return {"status": r["status"], "sec": r["total"],
            "location": get_location(src, file_url)}


def bench_sequential(src: DavSource, file_url: str, runs: int = 3) -> dict:
    vals = []
    for _ in range(runs):
        r = request(src, file_url, method="GET", timeout=180, follow=True)
        if r["status"] not in (200, 206):
            return {"error": f"GET {r['status']}: {r['body'][:100]!r}"}
        vals.append((r["size"] / r["total"] if r["total"] else 0, r["total"], r["size"]))
    return {"avg_bps": statistics.mean(v[0] for v in vals),
            "best_bps": max(v[0] for v in vals), "runs": vals}


def bench_range(src: DavSource, file_url: str, size: int, chunk: int = 1048576) -> dict:
    ranges = [f"bytes=0-{chunk-1}", f"bytes={max(0, size-chunk)}-{size-1}"]
    parts = []
    for rg in ranges:
        r = request(src, file_url, method="GET", headers={"Range": rg}, timeout=90, follow=True)
        parts.append({"range": rg, "status": r["status"], "sec": r["total"],
                      "bps": r["size"] / r["total"] if r["total"] else 0, "got": r["size"]})
    return {"parts": parts}


def bench_concurrent(src: DavSource, file_url: str, workers: int, chunk: int = 524288) -> dict:
    def one(i: int):
        start = i * chunk
        r = request(src, file_url, method="GET",
                    headers={"Range": f"bytes={start}-{start+chunk-1}"},
                    timeout=90, follow=True)
        return r["size"], r["total"], r["status"]

    t0 = time.perf_counter()
    with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as ex:
        res = list(ex.map(one, range(workers)))
    wall = time.perf_counter() - t0
    ok = sum(1 for _, _, st in res if st in (200, 206))
    total = sum(sz for sz, _, st in res if st in (200, 206))
    return {"workers": workers, "ok": ok, "total": total, "wall": wall,
            "bps": total / wall if wall else 0}


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--quick", action="store_true")
    ap.add_argument("--min-size-mb", type=float, default=2.0)
    ap.add_argument("--propfind-n", type=int, default=10)
    ap.add_argument("--concurrent", type=int, default=8)
    args = ap.parse_args()

    pf_n = 5 if args.quick else args.propfind_n
    min_size = int(args.min_size_mb * 1048576)

    print("=" * 74)
    print("WebDAV I/O 与文件读取测速（本机 Mac -> 飞牛 192.168.0.20，经网络）")
    print("=" * 74)

    results = {}
    for src in SOURCES:
        print(f"\n### {src.name}  {src.host}{src.dav_prefix}")
        conn = request(src, full_url(src, src.dav_prefix + "/"), method="PROPFIND",
                       headers={"Depth": "0"}, timeout=15)
        print(f"  连通性   : HTTP {conn['status']}  {conn['total']*1000:.0f}ms")
        if conn["status"] not in (200, 207):
            print("  !! 源不可用，跳过")
            continue

        found = find_big_file(src, min_size)
        if not found:
            print("  !! 未找到足够大的测试文件，跳过读取测试")
            continue
        src.file_url, src.file_size = found
        disp = urllib.parse.unquote(src.file_url)[len(src.host):]
        print(f"  测试文件 : {src.file_size/1048576:.1f}MB  {disp[:76]}")

        r = {}
        bp = bench_propfind(src, src.dir_path, pf_n)
        r["propfind"] = bp
        if "error" in bp:
            print(f"  目录I/O   : {bp['error']}")
        else:
            print(f"  目录I/O   : PROPFIND×{bp['n']}  avg={bp['avg']*1000:.0f}ms  "
                  f"p95={bp['p95']*1000:.0f}ms  {bp['rps']:.1f} req/s")

        rd = bench_redirect(src, src.file_url)
        r["redirect"] = rd
        is302 = rd["status"] in (301, 302, 303, 307, 308) and bool(rd["location"])
        print(f"  直链解析 : HTTP {rd['status']}  {rd['sec']*1000:.0f}ms  "
              + ("302->CDN" if is302 else ""))

        bs = bench_sequential(src, src.file_url)
        r["seq"] = bs
        if "error" in bs:
            print(f"  顺序读取 : {bs['error']}")
        else:
            print(f"  顺序读取 : 平均 {human(bs['avg_bps'])}  峰值 {human(bs['best_bps'])}  "
                  f"({src.file_size/1048576:.0f}MB×{len(bs['runs'])})")

        br = bench_range(src, src.file_url, src.file_size)
        r["range"] = br
        for p in br["parts"]:
            print(f"  {p['range']:<20} HTTP {p['status']}  {p['sec']*1000:.0f}ms  "
                  f"{human(p['bps'])}  got={p['got']/1024:.0f}KB")

        bc = bench_concurrent(src, src.file_url, args.concurrent)
        r["concurrent"] = bc
        print(f"  并发×{bc['workers']}    : 成功 {bc['ok']}/{bc['workers']}  "
              f"总吞吐 {human(bc['bps'])}  wall={bc['wall']:.2f}s")

        results[src.name] = r

    print("\n" + "=" * 74)
    print("对比汇总")
    print("=" * 74)
    names = list(results.keys())
    print(f"{'指标':<18}" + "".join(f"{n:>20}" for n in names))

    def val(n, key, sub=None, cvt=None):
        d = results.get(n, {})
        if key not in d or "error" in d.get(key, {}):
            return "-"
        v = d[key] if sub is None else d[key].get(sub, 0)
        return cvt(v) if cvt else str(v)

    rows = [
        ("目录PF avg(ms)", lambda n: val(n, "propfind", "avg", lambda v: f"{v*1000:.0f}")),
        ("目录PF p95(ms)", lambda n: val(n, "propfind", "p95", lambda v: f"{v*1000:.0f}")),
        ("直链解析(ms)", lambda n: val(n, "redirect", "sec", lambda v: f"{v*1000:.0f}")),
        ("顺序读 MB/s", lambda n: val(n, "seq", "avg_bps", lambda v: f"{v/1048576:.2f}")),
        ("并发读 MB/s", lambda n: val(n, "concurrent", "bps", lambda v: f"{v/1048576:.2f}")),
    ]
    for label, fn in rows:
        print(f"{label:<18}" + "".join(f"{fn(n):>20}" for n in names))
    return 0


if __name__ == "__main__":
    sys.exit(main())
