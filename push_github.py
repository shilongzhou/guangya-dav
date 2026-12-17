#!/usr/bin/env python3
"""把本源码仓库推送到 GitHub（照柠檬音乐 cloud_git_push.py 的方式）。

安全要点（与柠檬音乐一致）：
  - token 通过 GIT_CONFIG_* 环境变量注入 http.extraHeader，
    不出现在命令行、不写进 remote URL、不写入任何文件。
  - 支持自动创建仓库（POST /user/repos，已存在则跳过）。
  - 推送后用 git ls-remote 回读校验，确认远端 HEAD == 本地 HEAD。

凭据优先级：
  --token > GITHUB_TOKEN / GH_TOKEN > 同目录 .pat.txt > gh auth token

用法：
  python push_github.py --dry-run                      # 只检查本地仓库，不推送
  python push_github.py --token github_pat_xxx         # 直接给 token
  GITHUB_TOKEN=xxx python push_github.py               # 环境变量
  python push_github.py --token-file /path/.pat.txt    # 从文件读
"""
from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
DEFAULT_REPO = "shilongzhou/guangya-dav"
DEFAULT_BRANCH = "main"
API = "https://api.github.com"


def log(msg: str) -> None:
    print(msg, flush=True)


def resolve_token(args: argparse.Namespace) -> str | None:
    if args.token:
        return args.token.strip()
    for key in ("GITHUB_TOKEN", "GH_TOKEN"):
        val = os.environ.get(key, "").strip()
        if val:
            return val
    token_file = Path(args.token_file) if args.token_file else HERE / ".pat.txt"
    if token_file.is_file():
        first = token_file.read_text(encoding="utf-8", errors="replace").strip().splitlines()
        if first and first[0].strip():
            return first[0].strip()
    try:
        res = subprocess.run(["gh", "auth", "token"], capture_output=True, text=True, timeout=20)
        if res.returncode == 0 and res.stdout.strip():
            return res.stdout.strip()
    except (FileNotFoundError, subprocess.TimeoutExpired):
        pass
    return None


def _auth_env(token: str) -> dict:
    """把 token 以 basic extraHeader 形式注入环境变量，不落盘。"""
    env = os.environ.copy()
    encoded = base64.b64encode(f"x-access-token:{token}".encode("utf-8")).decode("ascii")
    idx = int(env.get("GIT_CONFIG_COUNT", "0") or "0")
    env[f"GIT_CONFIG_KEY_{idx}"] = "http.extraHeader"
    env[f"GIT_CONFIG_VALUE_{idx}"] = f"Authorization: basic {encoded}"
    env["GIT_CONFIG_COUNT"] = str(idx + 1)
    return env


def git(argv: list[str], token: str | None = None, check: bool = True) -> subprocess.CompletedProcess:
    env = _auth_env(token) if token else os.environ.copy()
    return subprocess.run(
        ["git", "-C", str(HERE), *argv], env=env,
        capture_output=True, text=True, check=check,
    )


def api(path: str, token: str, method: str = "GET", payload: dict | None = None):
    data = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(f"{API}{path}", data=data, method=method)
    req.add_header("Authorization", f"Bearer {token}")
    req.add_header("Accept", "application/vnd.github+json")
    req.add_header("X-GitHub-Api-Version", "2022-11-28")
    req.add_header("User-Agent", "guangya-dav-push")
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            body = r.read().decode("utf-8")
            return json.loads(body) if body else {}
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="replace")
        raise RuntimeError(f"GitHub API {method} {path} 失败: HTTP {e.code} {detail[:300]}")


def ensure_repo(repo: str, token: str) -> None:
    owner, name = repo.split("/", 1)
    try:
        api(f"/repos/{owner}/{name}", token)
        log(f"[2/5] 仓库 {repo} 已存在，跳过创建。")
    except RuntimeError:
        log(f"[2/5] 仓库 {repo} 不存在，尝试创建...")
        api("/user/repos", token, method="POST", payload={
            "name": name,
            "description": "光鸭云盘 WebDAV 挂载服务（飞牛 NAS 专用，302 直链解决 I/O 慢）",
            "homepage": f"https://github.com/{repo}",
            "private": False,
            "auto_init": False,
        })
        log(f"[2/5] 已创建公开仓库 {repo}。")


def main() -> int:
    ap = argparse.ArgumentParser(description="推送源码到 GitHub")
    ap.add_argument("--repo", default=DEFAULT_REPO, help="目标仓库 owner/name")
    ap.add_argument("--branch", default=DEFAULT_BRANCH, help="目标分支")
    ap.add_argument("--token", default="", help="PAT")
    ap.add_argument("--token-file", default="", help="存放 PAT 的文件路径")
    ap.add_argument("--dry-run", action="store_true", help="只检查本地仓库，不推送")
    ap.add_argument("--force", action="store_true", help="强制推送（用于抹除远端历史，仅允许 main 分支）")
    args = ap.parse_args()
    if args.force and args.branch != "main":
        log("[错误] --force 仅允许用于 main 分支，防止误覆盖其它分支。")
        return 2

    log("[1/5] 检查本地仓库...")
    head = git(["rev-parse", "HEAD"]).stdout.strip()
    subject = git(["log", "-1", "--format=%s"]).stdout.strip()
    dirty = git(["status", "--porcelain"]).stdout.strip()
    log(f"       HEAD={head[:12]}  {subject}")
    if dirty:
        log("       [提示] 工作区有未提交改动，本次 push 不包含它们")
    if args.dry_run:
        log("[dry-run] 本地检查完成，未连接 GitHub。")
        return 0

    token = resolve_token(args)
    if not token:
        log("[错误] 没有找到 Git 凭据。请用 --token / GITHUB_TOKEN / .pat.txt / gh 登录。")
        return 2
    log(f"[3/5] 已取得 Git 凭据（长度 {len(token)}，不写入任何文件）")

    try:
        ensure_repo(args.repo, token)
    except RuntimeError as e:
        log(f"[错误] {e}")
        return 2

    remote_url = f"https://github.com/{args.repo}.git"
    existing = git(["remote"], check=False)
    if "origin" in existing.stdout.split():
        git(["remote", "set-url", "origin", remote_url], check=False)
    else:
        git(["remote", "add", "origin", remote_url], check=False)
    log(f"[4/5] 推送到 {remote_url} 的 {args.branch} 分支...")
    push_cmd = ["push", "-u", "origin", args.branch]
    if args.force:
        push_cmd.insert(1, "--force")
        log("       [强推模式] 将用本地历史覆盖远端 main 的全部提交记录。")
    pushed = git(push_cmd, token=token, check=False)
    if pushed.returncode != 0:
        log("[错误] push 失败：")
        log((pushed.stderr.strip() or pushed.stdout.strip())[:1000])
        return pushed.returncode

    log("[5/5] 回读远端校验...")
    ls = subprocess.run(
        ["git", "ls-remote", remote_url, f"refs/heads/{args.branch}"],
        capture_output=True, text=True, env=_auth_env(token),
    )
    remote_head = ls.stdout.split()[0] if ls.stdout.strip() else ""
    if remote_head == head:
        log(f"[完成] 远端 {args.branch} = {head[:12]}，与本地一致。")
        log(f"提交地址: https://github.com/{args.repo}/commit/{head}")
        return 0
    log(f"[警告] 远端 HEAD={remote_head[:12] or '未知'}，与本地 {head[:12]} 不一致，请人工检查。")
    return 1


if __name__ == "__main__":
    sys.exit(main())
