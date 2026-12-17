#!/usr/bin/env python3
"""写入(上传)测速：锁定光鸭 DAV 的同一个目录，PUT 上传测试文件测吞吐，验证后 DELETE 清理。

目录与 bench_layers.py / bench_cold_get.py 同一个：
  /dav/FnOS/music/C/偲雯/迷人的危险2025/

覆盖三种写入场景：
  1) 小文件 1MB   -> 单次 OSS PUT
  2) 大文件 5/10MB -> 分片上传（5MB/片）
  3) 秒传        -> 重复上传同一内容（md5 命中，不走 OSS 字节流）
每个文件传完 PROPFIND 确认存在，DELETE 清理，再 PROPFIND 确认已删除。
传输层用 curl（本环境 Python socket 受限，curl 可用）。

注意：会在上述目录创建 `__dav_bench_*.bin` 测试文件，脚本用 try/finally 保证清理，
      不遗留、不覆盖用户任何已有文件。
"""
from __future__ import annotations

import os
import subprocess
import tempfile
import time
import urllib.parse

HOST = "192.168.0.20"
B = f"http://{HOST}:5246"
U, P = "guangya", "guangya123"
DIR = "FnOS/music/C/偲雯/迷人的危险2025/"
DIR_URL = B + "/dav" + urllib.parse.quote("/" + DIR, safe="/")


def file_url(name: str) -> str:
    return DIR_URL.rstrip("/") + "/" + urllib.parse.quote(name)


def make_random(path: str, size_mb: float) -> None:
    """随机内容，避免命中秒传，确保测到真实 OSS 字节上传。"""
    remaining = int(size_mb * 1048576)
    with open(path, "wb") as f:
        while remaining > 0:
            chunk = os.urandom(min(remaining, 1 << 20))
            f.write(chunk)
            remaining -= len(chunk)


def curl_put(local_path: str, url: str, timeout: int = 240) -> dict:
    out = tempfile.NamedTemporaryFile(delete=False).name
    cmd = ["curl", "-s", "-o", out,
           "-w", "%{http_code}|%{time_total}|%{size_upload}|%{speed_upload}",
           "--max-time", str(timeout), "-u", f"{U}:{P}", "-X", "PUT",
           "-H", "Content-Type: application/octet-stream",
           "--data-binary", "@" + local_path, url]
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout + 10)
        parts = p.stdout.strip().split("|")
        if len(parts) < 4:
            return {"status": 0, "total": 0, "uploaded": 0, "speed": 0, "body": p.stdout}
        return {"status": int(parts[0]), "total": float(parts[1]),
                "uploaded": int(parts[2]), "speed": float(parts[3]), "body": ""}
    finally:
        try:
            os.unlink(out)
        except OSError:
            pass


def curl_simple(url: str, method: str = "DELETE", headers: list[str] | None = None,
                timeout: int = 60) -> int:
    cmd = ["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}",
           "--max-time", str(timeout), "-u", f"{U}:{P}", "-X", method]
    for h in (headers or []):
        cmd += ["-H", h]
    cmd.append(url)
    try:
        p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout + 10)
        return int(p.stdout.strip() or 0)
    except Exception:
        return 0


def exists(name: str) -> bool:
    """PROPFIND 父目录，看目标文件名是否出现在 href 中。"""
    p = subprocess.run(["curl", "-s", "--max-time", "30", "-u", f"{U}:{P}",
                        "-X", "PROPFIND", "-H", "Depth: 1", DIR_URL],
                       capture_output=True, text=True, timeout=40)
    return urllib.parse.quote(name) in p.stdout or name in urllib.parse.unquote(p.stdout)


def human_speed(bps: float) -> str:
    return f"{bps/1048576:.2f} MB/s" if bps else "-"


def bench_one(label: str, size_mb: float, name: str, local_path: str) -> dict:
    url = file_url(name)
    t0 = time.perf_counter()
    r = curl_put(local_path, url)
    wall = time.perf_counter() - t0
    print(f"\n  [{label}] {size_mb}MB  name={name}")
    print(f"    PUT     : HTTP {r['status']}  用时 {r['total']:.2f}s  "
          f"上传 {r['uploaded']/1048576:.2f}MB  curl速度 {human_speed(r['speed'])}")
    present = exists(name)
    print(f"    PROPFIND: 文件存在={'是' if present else '否'}")
    print(f"    DELETE  : HTTP {curl_simple(url, 'DELETE')}  "
          f"清理后存在={'是' if exists(name) else '否'}")
    return {"label": label, "size_mb": size_mb, "status": r["status"],
            "total": r["total"], "wall": wall, "uploaded": r["uploaded"],
            "speed": r["speed"], "present": present}


def main() -> int:
    print("=" * 78)
    print(f"写入(上传)测速 — 光鸭 DAV {B}/dav  v1.0.16")
    print(f"目录: /dav/{DIR}  (与读测速同一目录)")
    print("=" * 78)

    conn = curl_simple(B + "/dav/", method="PROPFIND", headers=["Depth: 0"])
    print(f"连通性: HTTP {conn}")
    if conn not in (200, 207):
        print("!! 源不可用")
        return 1

    stamp = str(int(time.time()))
    tmpdir = tempfile.mkdtemp(prefix="dav_bench_")
    results = []

    # 1) 小文件单次 PUT
    small = os.path.join(tmpdir, "small.bin")
    make_random(small, 1)
    try:
        results.append(bench_one("小文件单次PUT", 1, f"__dav_bench_s_{stamp}.bin", small))
        # 3) 秒传：重复上传同一内容（md5 命中）
        results.append(bench_one("秒传(同md5)", 1, f"__dav_bench_d_{stamp}.bin", small))
    finally:
        # 兜底清理（含异常路径）
        curl_simple(file_url(f"__dav_bench_s_{stamp}.bin"), "DELETE")
        curl_simple(file_url(f"__dav_bench_d_{stamp}.bin"), "DELETE")

    # 2) 大文件分片 PUT
    for mb in (5, 10):
        big = os.path.join(tmpdir, f"big{mb}.bin")
        make_random(big, mb)
        name = f"__dav_bench_b{mb}_{stamp}.bin"
        try:
            results.append(bench_one(f"大文件分片PUT", mb, name, big))
        finally:
            curl_simple(file_url(name), "DELETE")

    # 清理本地临时文件
    for f in os.listdir(tmpdir):
        try:
            os.unlink(os.path.join(tmpdir, f))
        except OSError:
            pass
    try:
        os.rmdir(tmpdir)
    except OSError:
        pass

    print("\n" + "=" * 78)
    print("写入测速汇总")
    print("=" * 78)
    print(f"{'场景':<18}{'大小':>8}{'HTTP':>7}{'用时s':>10}{'写吞吐':>14}{'PUT确认':>10}")
    for r in results:
        print(f"{r['label']:<18}{r['size_mb']:>7}MB{r['status']:>7}{r['total']:>10.2f}"
              f"{human_speed(r['speed']):>14}{('是' if r['present'] else '否'):>10}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
