#!/usr/bin/env python3
"""逐层对比两个 WebDAV 访问同一个文件：每层列表(PROPFIND) + 文件读取速度。

同一个 48.42MB FLAC：
  光鸭 DAV : /dav/FnOS/music/C/偲雯/迷人的危险2025/迷人的危险2025 - 偲雯.flac
  OpenList : /dav/guangya/music/C/偲雯/迷人的危险2025/迷人的危险2025 - 偲雯.flac

测两类指标：
  1) 逐层 PROPFIND Depth:1  -> 首次(冷) + 稳态 avg/p95（各层独立）
  2) 同一文件读取           -> 302 解析延迟 / Location host / Range 1MB 与 2MB 吞吐

传输层用 curl（本环境 Python socket 受限，curl 可用）。
"""
from __future__ import annotations

import re
import statistics
import subprocess
import sys
import tempfile
import urllib.parse
from dataclasses import dataclass

HOST = "192.168.0.20"
PF_N = 6          # 每层 PROPFIND 稳态采样次数
RANGE_MB = [1, 2] # 文件读取分块大小


@dataclass
class Src:
    name: str
    base: str
    user: str
    pw: str
    layers: list[tuple[str, str]]   # (标签, 路径)
    file: str                        # 相对 /dav 的文件路径


SOURCES = [
    Src("光鸭DAV(5246)", f"http://{HOST}:5246", "guangya", "guangya123",
        [
            ("L0 根 /",              "/"),
            ("L1 盘符 FnOS",         "/FnOS/"),
            ("L2 /music/",           "/FnOS/music/"),
            ("L3 /music/C/",         "/FnOS/music/C/"),
            ("L4 /C/偲雯/",          "/FnOS/music/C/偲雯/"),
            ("L5 /偲雯/迷人的危险2025/", "/FnOS/music/C/偲雯/迷人的危险2025/"),
        ],
        "FnOS/music/C/偲雯/迷人的危险2025/迷人的危险2025 - 偲雯.flac"),
    Src("OpenList(6379)", f"http://{HOST}:6379", "qilanweb", "1988712+qQ",
        [
            ("L0 根 /",              "/"),
            ("L1 盘符 guangya",      "/guangya/"),
            ("L2 /music/",           "/guangya/music/"),
            ("L3 /music/C/",         "/guangya/music/C/"),
            ("L4 /C/偲雯/",          "/guangya/music/C/偲雯/"),
            ("L5 /偲雯/迷人的危险2025/", "/guangya/music/C/偲雯/迷人的危险2025/"),
        ],
        "guangya/music/C/偲雯/迷人的危险2025/迷人的危险2025 - 偲雯.flac"),
]


def url_of(src: Src, path: str) -> str:
    return src.base + "/dav" + urllib.parse.quote(path, safe="/")


def curl(src: Src, url: str, method: str = "GET", headers: list[str] | None = None,
         follow: bool = True, timeout: int = 120, outfile: str | None = None) -> dict:
    with tempfile.NamedTemporaryFile(delete=False) as tf:
        out = outfile or tf.name
    cmd = ["curl", "-s", "-o", out,
           "-w", "%{http_code}|%{time_starttransfer}|%{time_total}|%{size_download}|%{num_redirects}",
           "--max-time", str(timeout), "-u", f"{src.user}:{src.pw}", "-X", method]
    if follow:
        cmd.insert(1, "-L")
    else:
        cmd += ["--max-redirs", "0"]
    for h in (headers or []):
        cmd += ["-H", h]
    cmd.append(url)
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout + 10)
        parts = p.stdout.strip().split("|")
        if len(parts) < 4:
            return {"status": 0, "ttfb": 0, "total": 0, "size": 0, "redir": 0}
        return {"status": int(parts[0]), "ttfb": float(parts[1]),
                "total": float(parts[2]), "size": int(parts[3]),
                "redir": int(parts[4]) if len(parts) > 4 else 0}
    finally:
        if outfile is None:
            try:
                import os
                os.unlink(out)
            except OSError:
                pass


def pct(sorted_vals: list[float], p: int) -> float:
    if not sorted_vals:
        return 0.0
    k = (len(sorted_vals) - 1) * p / 100
    f = int(k); c = min(f + 1, len(sorted_vals) - 1)
    return sorted_vals[f] + (sorted_vals[c] - sorted_vals[f]) * (k - f)


def location_of(src: Src, url: str) -> tuple[str, str]:
    p = subprocess.run(["curl", "-s", "-D", "-", "-o", "/dev/null", "--max-time", "20",
                        "-u", f"{src.user}:{src.pw}", "-X", "GET",
                        "-H", "Range: bytes=0-0", "--max-redirs", "0", url],
                       capture_output=True, text=True, timeout=30)
    hdr = p.stdout
    loc = re.search(r"[Ll]ocation:\s*(\S+)", hdr)
    cl = re.search(r"[Cc]ontent-[Ll]ength:\s*(\d+)", hdr)
    code = re.match(r"HTTP/[\d.]+ (\d+)", hdr)
    host = urllib.parse.urlparse(loc.group(1)).netloc if loc else "-"
    return host, (code.group(1) if code else "?"), (cl.group(1) if cl else "-")


def main() -> int:
    results: dict[str, dict] = {}
    print("=" * 84)
    print(f"逐层 DAV 对比：本机 Mac -> 飞牛 {HOST}（经局域网 HTTP）")
    print("同一文件：迷人的危险2025 - 偲雯.flac (48.42 MB)")
    print("=" * 84)

    for src in SOURCES:
        print(f"\n### {src.name}")
        r = {"layers": [], "file": {}}

        # 连通性
        conn = curl(src, url_of(src, "/"), method="PROPFIND",
                    headers=["Depth: 0"], follow=False, timeout=20)
        print(f"  连通性: HTTP {conn['status']}  {conn['total']*1000:.0f}ms")
        if conn["status"] not in (200, 207):
            print("  !! 源不可用，跳过")
            results[src.name] = r
            continue

        # 逐层 PROPFIND：第一次冷 + 后续稳态
        print(f"  {'层级':<26}{'冷(ms)':>9}{'稳态avg':>9}{'p95':>8}{'条目':>7}{'状态':>7}")
        for label, path in src.layers:
            url = url_of(src, path)
            first = curl(src, url, method="PROPFIND", headers=["Depth: 1"],
                         follow=False, timeout=40)
            lat = [first["total"]]
            for _ in range(PF_N - 1):
                x = curl(src, url, method="PROPFIND", headers=["Depth: 1"],
                         follow=False, timeout=40)
                lat.append(x["total"])
            steady = sorted(lat[1:]) if PF_N > 1 else sorted(lat)
            avg = statistics.mean(steady)
            p95 = pct(steady, 95)
            # 统计条目数
            p = subprocess.run(["curl", "-s", "--max-time", "20", "-u", f"{src.user}:{src.pw}",
                                "-X", "PROPFIND", "-H", "Depth: 1", url],
                               capture_output=True, text=True, timeout=30)
            n = len(re.findall(r"<[Dd]:response>", p.stdout))
            row = {"label": label, "path": path, "cold_ms": first["total"]*1000,
                   "avg_ms": avg*1000, "p95_ms": p95*1000, "entries": n,
                   "status": first["status"]}
            r["layers"].append(row)
            print(f"  {label:<26}{first['total']*1000:>9.0f}{avg*1000:>9.0f}{p95*1000:>8.0f}{n:>7}{first['status']:>7}")

        # 文件读取：先预热（光鸭冷启动首次可能 500），再测
        furl = url_of(src, "/" + src.file)
        curl(src, furl, headers=["Range: bytes=0-0"], follow=False, timeout=40)

        host, code, cl = location_of(src, furl)
        rd = curl(src, furl, headers=["Range: bytes=0-0"], follow=False, timeout=40)
        r["file"]["redirect"] = {"status": code, "cl": cl, "host": host,
                                 "sec": rd["total"]}
        print(f"\n  302 解析 : HTTP {code}  Location host={host}  响应 CL={cl}  "
              f"{rd['total']*1000:.0f}ms")

        for mb in RANGE_MB:
            nbytes = mb * 1048576
            x = curl(src, furl, headers=[f"Range: bytes=0-{nbytes-1}"],
                     follow=True, timeout=180)
            bps = x["size"] / x["total"] if x["total"] else 0
            r["file"][f"range{mb}"] = {"status": x["status"], "ttfb": x["ttfb"],
                                       "total": x["total"], "size": x["size"],
                                       "bps": bps, "redir": x["redir"]}
            print(f"  Range {mb}MB  : HTTP {x['status']}  206={x['redir']}跳  "
                  f"TTFB={x['ttfb']*1000:.0f}ms  用时={x['total']:.2f}s  "
                  f"得到={x['size']/1048576:.2f}MB  {bps/1048576:.2f} MB/s")

        results[src.name] = r

    # 汇总对比
    print("\n" + "=" * 84)
    print("逐层列表对比（稳态 avg ms）—— 越小越好")
    print("=" * 84)
    names = list(results.keys())
    layers = results[names[0]]["layers"] if names else []
    print(f"{'层级':<26}" + "".join(f"{n:>20}" for n in names))
    for i, ly in enumerate(layers):
        vals = []
        for n in names:
            ls = results[n]["layers"]
            vals.append(f"{ls[i]['avg_ms']:.0f} ms" if i < len(ls) else "-")
        print(f"{ly['label']:<26}" + "".join(f"{v:>20}" for v in vals))

    print("\n" + "=" * 84)
    print("同一文件读取对比")
    print("=" * 84)
    def fval(n, key, sub, fmt):
        d = results.get(n, {}).get("file", {}).get(key, {})
        return fmt(d.get(sub)) if d else "-"
    rows = [
        ("302解析 ms", lambda n: fval(n, "redirect", "sec", lambda v: f"{v*1000:.0f}" if v else "-")),
        ("Location host", lambda n: fval(n, "redirect", "host", lambda v: str(v))),
        ("Range1MB MB/s", lambda n: fval(n, "range1", "bps", lambda v: f"{v/1048576:.2f}" if v else "-")),
        ("Range2MB MB/s", lambda n: fval(n, "range2", "bps", lambda v: f"{v/1048576:.2f}" if v else "-")),
        ("Range1MB 用时s", lambda n: fval(n, "range1", "total", lambda v: f"{v:.2f}" if v else "-")),
    ]
    print(f"{'指标':<26}" + "".join(f"{n:>20}" for n in names))
    for label, fn in rows:
        print(f"{label:<26}" + "".join(f"{fn(n):>20}" for n in names))

    return 0


if __name__ == "__main__":
    sys.exit(main())
