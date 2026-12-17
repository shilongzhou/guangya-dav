#!/usr/bin/env python3
"""按飞牛 fnOS FPK 官方产物结构打包「光鸭云盘 DAV 挂载」应用。

复刻 fnpack 的产物格式（与柠檬音乐 build_lemon_fpk.py 同一套方法，已在飞牛验证）：
  外层 gzip tar: app.tgz, cmd/, config/, wizard/, ICON.PNG, ICON_256.PNG, manifest
  app.tgz:  app/src/*.js + app/package.json + app/ui/
  manifest: 键名对齐、CRLF、checksum = MD5(app.tgz)

用法：
  python3 build_fpk.py            # 生成 platform=all 通用包到 dist/

飞牛官方 manifest 文档：platform 支持 x86 / arm / all。
本应用包内只有 JS/HTML/CSS/PNG，无架构专属二进制，按官方规范使用 all 单包通用。
如需回退为分架构包，把 PLATFORMS 改成 ("x86", "arm") 即可。
"""
from __future__ import annotations

import gzip
import hashlib
import io
import os
from pathlib import Path
import re
import shutil
import tarfile

ROOT = Path(__file__).resolve().parent
FPK_DIR = ROOT / "fpk" / "app.guangyadav"
OUT = ROOT / "dist"
STAGE = ROOT / (os.environ.get("GY_STAGE_DIR") or ".gy_stage")

MTIME = 1796131797
# 官方 platform=all：同时支持 x86 与 ARM，仅当包内不含架构专属二进制时使用。
PLATFORMS = ("all",)
# 只对这些文本后缀做换行归一化；其他后缀（尤其 .png）必须逐字节保留，
# 否则 PNG 数据里的 0x0D 0x0A 会被误改，图标直接损坏（飞牛 serviceicon 返回 404）。
TEXT_EXTS = {".json", ".md", ".js", ".mjs", ".html", ".css", ".txt", ".sh", ".yml", ".yaml"}
CRLF_EXTS = {".json", ".md"}
CRLF_NAMES = {"config", "resource", "privilege"}


def read_version() -> str:
    """唯一版本真源：项目根目录 package.json 的 version 字段。

    其它位置（manifest / app package.json / README / FPK_INSTALL 的包名）
    全部由 sync_version_files() 在打包时自动同步，禁止手工各处修改。
    """
    import json
    p = ROOT / "package.json"
    try:
        v = json.loads(p.read_text(encoding="utf-8")).get("version", "")
    except Exception as e:
        raise SystemExit(f"读取 {p} 的 version 失败: {e}")
    if not v or not re.fullmatch(r"\d+\.\d+\.\d+", v):
        raise SystemExit(f"package.json 的 version 非法: {v!r}（应为 x.y.z）")
    return v


def sync_version_files(version: str) -> None:
    """把根 package.json 的版本同步到所有"当前版本"位置。

    只改当前值标记，不动历史记录（TROUBLESHOOTING 版本表、
    FPK_INSTALL 变更说明、DAV_BENCH_REPORT 的历史描述保持原样）。
    """
    # 1) app/package.json（运行实例通过它显示版本）
    app_pkg = FPK_DIR / "app" / "package.json"
    if app_pkg.is_file():
        txt = app_pkg.read_text(encoding="utf-8")
        new = re.sub(r'("version"\s*:\s*")\d+\.\d+\.\d+(")', rf"\g<1>{version}\g<2>", txt, count=1)
        if new != txt:
            app_pkg.write_text(new, encoding="utf-8")

    # 2) manifest 源文件（manifest_bytes 也会注入，这里同步源文件保持一致）
    mf = FPK_DIR / "manifest"
    if mf.is_file():
        txt = mf.read_text(encoding="utf-8")
        new = re.sub(r"(?m)^(version\s*=\s*)\d+\.\d+\.\d+\s*$", rf"\g<1>{version}", txt, count=1)
        if new != txt:
            mf.write_text(new, encoding="utf-8")

    # 3) README「当前版本」行 + 两处包名
    readme = ROOT / "README.md"
    if readme.is_file():
        txt = readme.read_text(encoding="utf-8")
        new = re.sub(r"(\*\*当前版本\*\*：)\d+\.\d+\.\d+", rf"\g<1>{version}", txt)
        new = re.sub(r"guangya-dav-\d+\.\d+\.\d+-all\.fpk", f"guangya-dav-{version}-all.fpk", new)
        if new != txt:
            readme.write_text(new, encoding="utf-8")

    # 4) FPK_INSTALL 的包名/文件名（仅形如 guangya-dav-x.y.z-all.fpk 的当前包名）
    inst = ROOT / "FPK_INSTALL.md"
    if inst.is_file():
        txt = inst.read_text(encoding="utf-8")
        new = re.sub(r"guangya-dav-\d+\.\d+\.\d+-all\.fpk", f"guangya-dav-{version}-all.fpk", txt)
        if new != txt:
            inst.write_text(new, encoding="utf-8")


def md5(data: bytes) -> str:
    return hashlib.md5(data).hexdigest()


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def normalize(data: bytes, name: str) -> bytes:
    suffix = Path(name).suffix.lower()
    # 有后缀但不在白名单（PNG/字体等二进制）→ 原样写入，绝不改动字节。
    if suffix and suffix not in TEXT_EXTS:
        return data
    base = Path(name).name
    if suffix in CRLF_EXTS or base in CRLF_NAMES:
        return data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
    return data.replace(b"\r\n", b"\n")


def add_member(tar: tarfile.TarFile, name: str, data: bytes = b"", *, is_dir: bool = False) -> None:
    info = tarfile.TarInfo(name)
    info.mode = 0o777 if is_dir else 0o644
    info.mtime = MTIME
    info.uid = info.gid = 0
    info.uname = info.gname = ""
    if is_dir:
        info.type = tarfile.DIRTYPE
        info.size = 0
        tar.addfile(info)
        return
    info.type = tarfile.REGTYPE
    info.size = len(data)
    tar.addfile(info, io.BytesIO(data))


def gzip_tar(entries: list[tuple[str, bytes | None]]) -> bytes:
    buf = io.BytesIO()
    with gzip.GzipFile(fileobj=buf, mode="wb", mtime=0, filename="") as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.GNU_FORMAT) as tar:
            for name, data in entries:
                add_member(tar, name, data or b"", is_dir=data is None)
    return buf.getvalue()


def collect_tree(base: Path, rel_root: str = "") -> list[tuple[str, bytes | None]]:
    out: list[tuple[str, bytes | None]] = []
    if rel_root:
        out.append((rel_root, None))
    for path in sorted(base.rglob("*"), key=lambda p: str(p.relative_to(base)).replace("\\", "/")):
        rel = path.relative_to(base).as_posix()
        name = f"{rel_root}/{rel}" if rel_root else rel
        if path.is_dir():
            out.append((name, None))
        elif path.is_file():
            if path.name == ".DS_Store":
                continue
            out.append((name, normalize(path.read_bytes(), name)))
    return out


def stage_app() -> Path:
    if STAGE.exists():
        shutil.rmtree(STAGE)
    STAGE.mkdir(parents=True)
    # app/ 下的全部内容（src + package.json + ui）进入 app.tgz 根
    src = FPK_DIR / "app"
    if not (src / "src" / "server.js").is_file():
        raise SystemExit("缺少 app/src/server.js，无法打包")
    for path in sorted(src.rglob("*")):
        rel = path.relative_to(src)
        dst = STAGE / rel
        if path.is_dir():
            dst.mkdir(parents=True, exist_ok=True)
        elif path.is_file() and path.name != ".DS_Store":
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(path, dst)
    return STAGE


def manifest_bytes(platform: str, checksum: str, version: str) -> bytes:
    raw = (FPK_DIR / "manifest").read_text(encoding="utf-8")
    lines: list[str] = []
    for line in raw.splitlines():
        if not line.strip():
            continue
        key, _, value = line.partition("=")
        key, value = key.strip(), value.strip()
        if key == "version":
            value = version
        elif key == "platform":
            value = platform
        elif key == "checksum":
            continue
        lines.append(f"{key:<26} = {value}")
    lines.append(f"{'checksum':<26} = {checksum}")
    return ("\r\n".join(lines) + "\r\n").encode("utf-8")


def outer_fpk(app_tgz: bytes, platform: str, version: str) -> bytes:
    entries: list[tuple[str, bytes | None]] = [("app.tgz", app_tgz)]
    for folder in ("cmd", "config", "wizard"):
        entries.append((folder, None))
        base = FPK_DIR / folder
        for path in sorted(base.rglob("*"), key=lambda p: p.relative_to(base).as_posix()):
            rel = path.relative_to(base).as_posix()
            name = f"{folder}/{rel}"
            if path.is_dir():
                entries.append((name, None))
            elif path.is_file() and path.name != ".DS_Store":
                entries.append((name, normalize(path.read_bytes(), name)))
    for icon in ("ICON.PNG", "ICON_256.PNG"):
        entries.append((icon, (FPK_DIR / icon).read_bytes()))
    entries.append(("manifest", manifest_bytes(platform, md5(app_tgz), version)))
    return gzip_tar(entries)


def assert_png(data: bytes, label: str) -> None:
    """飞牛 serviceicon 要求 sRGB 色彩空间；同时防止二进制被换行归一化损坏。"""
    if not data.startswith(b"\x89PNG\r\n\x1a\n"):
        raise SystemExit(f"{label}: PNG 签名损坏")
    chunks: list[str] = []
    pos = 8
    while pos + 8 <= len(data):
        length = int.from_bytes(data[pos:pos + 4], "big")
        typ = data[pos + 4:pos + 8].decode("latin-1")
        chunks.append(typ)
        pos += 12 + length
        if typ == "IEND":
            break
    missing = {"sRGB", "gAMA"} - set(chunks)
    if missing:
        raise SystemExit(f"{label}: PNG 缺少 {sorted(missing)}（疑似被换行归一化破坏）")


def verify(fp: Path, platform: str, version: str) -> dict:
    raw = fp.read_bytes()
    with tarfile.open(fileobj=io.BytesIO(raw), mode="r:*") as tar:
        names = set(tar.getnames())
        required = {"app.tgz", "manifest", "cmd/main", "ICON.PNG", "ICON_256.PNG", "wizard/install"}
        missing = required - names
        if missing:
            raise SystemExit(f"{fp.name}: 外层缺少 {sorted(missing)}")
        app = tar.extractfile("app.tgz").read()
        mf = tar.extractfile("manifest").read().decode("utf-8")
        for name in sorted(n for n in names if n.upper().endswith(".PNG")):
            assert_png(tar.extractfile(name).read(), name)
    got = re.search(r"(?mi)^\s*checksum\s*=\s*(\w+)", mf)
    if not got or got.group(1) != md5(app):
        raise SystemExit(f"{fp.name}: checksum 不匹配")
    if not re.search(r"(?mi)^\s*platform\s*=\s*" + platform + r"\s*$", mf):
        raise SystemExit(f"{fp.name}: platform 错误")
    if not re.search(r"(?mi)^\s*version\s*=\s*" + re.escape(version) + r"\s*$", mf):
        raise SystemExit(f"{fp.name}: version 错误")
    with tarfile.open(fileobj=io.BytesIO(app), mode="r:*") as inner:
        inner_names = set(inner.getnames())
        for needed in ("src/server.js", "src/guangya.js", "src/cache.js", "src/webdav.js", "ui/config"):
            if needed not in inner_names:
                raise SystemExit(f"{fp.name}: app.tgz 缺少 {needed}")
        for name in sorted(n for n in inner_names if n.lower().endswith(".png")):
            assert_png(inner.extractfile(name).read(), f"app.tgz/{name}")
    return {"fpk_sha256": sha256(raw), "app_md5": md5(app), "size": len(raw)}


def main() -> None:
    # 唯一真源：根 package.json；打包时自动同步到所有"当前版本"位置
    version = read_version()
    sync_version_files(version)
    print(f"[version] 单一来源 package.json = {version}，已同步 manifest / app package.json / README / FPK_INSTALL")

    stage = stage_app()
    app_tgz = gzip_tar(collect_tree(stage))
    OUT.mkdir(parents=True, exist_ok=True)

    built = []
    for platform in PLATFORMS:
        name = f"guangya-dav-{version}-{platform}.fpk"
        fp = OUT / name
        fp.write_bytes(outer_fpk(app_tgz, platform, version))
        info = verify(fp, platform, version)
        (OUT / f"{name}.sha256").write_text(f"{info['fpk_sha256']}  {name}\n", encoding="utf-8")
        print(f"{name}: {info['size']/1024:.1f} KB, sha256={info['fpk_sha256'][:16]}…")
        built.append(fp)
    shutil.rmtree(STAGE, ignore_errors=True)
    print("FPK 校验通过（platform / version / checksum / 关键文件）")
    for b in built:
        print(f"  -> {b}")


if __name__ == "__main__":
    main()
