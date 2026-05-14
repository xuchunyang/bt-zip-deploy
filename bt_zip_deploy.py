#!/usr/bin/env python3
import argparse
import hashlib
import json
import mimetypes
import os
import posixpath
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import zipfile
from pathlib import Path


DEFAULT_IGNORES = {
    ".DS_Store",
    ".git",
    ".idea",
    ".vscode",
    "__pycache__",
    "node_modules",
}


class BtZipDeployError(RuntimeError):
    pass


class ChineseArgumentParser(argparse.ArgumentParser):
    def format_help(self):
        text = super().format_help()
        text = text.replace("show this help message and exit", "显示此帮助信息并退出")
        return text


class Report:
    COLORS = {
        "计划": "\033[36m",
        "文件": "\033[90m",
        "成功": "\033[32m",
        "跳过": "\033[33m",
        "信息": "\033[34m",
        "预演": "\033[35m",
        "错误": "\033[31m",
    }
    RESET = "\033[0m"

    def __init__(self, color=True):
        self.steps = []
        self.color = color

    def add(self, status, message):
        self.steps.append((status, message))
        label = f"[{status}]"
        if self.color:
            label = f"{self.COLORS.get(status, '')}{label}{self.RESET}"
        print(f"{label} {message}")


class BtPanelClient:
    def __init__(self, panel_url, api_key, timeout=120):
        self.panel_url = panel_url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout

    def _sign(self):
        request_time = str(int(time.time()))
        key_md5 = hashlib.md5(self.api_key.encode("utf-8")).hexdigest()
        request_token = hashlib.md5((request_time + key_md5).encode("utf-8")).hexdigest()
        return {
            "request_time": request_time,
            "request_token": request_token,
        }

    def post_form(self, path, fields):
        data = self._sign()
        data.update(fields)
        body = urllib.parse.urlencode(data).encode("utf-8")
        request = urllib.request.Request(
            self.panel_url + path,
            data=body,
            method="POST",
            headers={"Content-Type": "application/x-www-form-urlencoded"},
        )
        return self._request_json(request)

    def post_multipart(self, path, fields, file_field, file_path):
        data = self._sign()
        data.update(fields)
        body, content_type = encode_multipart(data, file_field, file_path)
        request = urllib.request.Request(
            self.panel_url + path,
            data=body,
            method="POST",
            headers={"Content-Type": content_type},
        )
        return self._request_json(request)

    def _request_json(self, request):
        try:
            with urllib.request.urlopen(request, timeout=self.timeout) as response:
                text = response.read().decode("utf-8", "replace")
        except urllib.error.HTTPError as exc:
            detail = exc.read().decode("utf-8", "replace")
            raise BtZipDeployError(f"HTTP {exc.code}: {detail[:500]}") from exc
        except urllib.error.URLError as exc:
            raise BtZipDeployError(f"Request failed: {exc}") from exc

        try:
            return json.loads(text)
        except json.JSONDecodeError as exc:
            raise BtZipDeployError(f"Invalid JSON response: {text[:500]}") from exc


def encode_multipart(fields, file_field, file_path):
    boundary = "----btzipdeploy-" + uuid.uuid4().hex
    chunks = []

    for name, value in fields.items():
        chunks.append(f"--{boundary}\r\n".encode("utf-8"))
        chunks.append(f'Content-Disposition: form-data; name="{name}"\r\n\r\n'.encode("utf-8"))
        chunks.append(str(value).encode("utf-8"))
        chunks.append(b"\r\n")

    file_name = file_path.name
    content_type = mimetypes.guess_type(file_name)[0] or "application/octet-stream"
    chunks.append(f"--{boundary}\r\n".encode("utf-8"))
    chunks.append(
        (
            f'Content-Disposition: form-data; name="{file_field}"; filename="{file_name}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n"
        ).encode("utf-8")
    )
    chunks.append(file_path.read_bytes())
    chunks.append(b"\r\n")
    chunks.append(f"--{boundary}--\r\n".encode("utf-8"))

    return b"".join(chunks), f"multipart/form-data; boundary={boundary}"


def should_skip(path):
    return any(part in DEFAULT_IGNORES for part in path.parts)


def format_bytes(size):
    units = ["B", "KB", "MB", "GB"]
    value = float(size)
    for unit in units:
        if value < 1024 or unit == units[-1]:
            if unit == "B":
                return f"{int(value)} {unit}"
            return f"{value:.1f} {unit}"
        value /= 1024


def collect_files(source_dir):
    source_dir = source_dir.resolve()
    if not source_dir.is_dir():
        raise BtZipDeployError(f"Local source is not a directory: {source_dir}")

    files = []
    for file_path in sorted(source_dir.rglob("*")):
        relative = file_path.relative_to(source_dir)
        if should_skip(relative) or not file_path.is_file():
            continue
        files.append((file_path, relative.as_posix(), file_path.stat().st_size))

    if not files:
        raise BtZipDeployError(f"No files to deploy in: {source_dir}")

    return source_dir, files


def make_zip(source_dir):
    source_dir, files = collect_files(source_dir)
    tmp = tempfile.NamedTemporaryFile(prefix="bt-zip-deploy-", suffix=".zip", delete=False)
    tmp_path = Path(tmp.name)
    tmp.close()

    with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for file_path, archive_name, _size in files:
            archive.write(file_path, archive_name)

    return tmp_path, files


def ensure_ok(result, action):
    if isinstance(result, dict) and result.get("status") is False:
        raise BtZipDeployError(f"{action} failed: {result.get('msg', result)}")
    return result


def deploy(args):
    report = Report(color=use_color(args.color))
    api_key = args.key or os.environ.get(args.key_env)
    if not api_key and not args.dry_run:
        raise BtZipDeployError(f"缺少宝塔 API 密钥。请设置环境变量 {args.key_env}，或传入 --key。")

    remote_dir = args.remote.rstrip("/")
    if not remote_dir.startswith("/"):
        raise BtZipDeployError("远端目录必须是绝对路径，例如 /www/wwwroot/example.com")

    archive_path, files = make_zip(Path(args.source))
    archive_name = f".bt-zip-deploy-{int(time.time())}.zip"
    remote_zip = posixpath.join(remote_dir, archive_name)
    client = BtPanelClient(args.panel, api_key, timeout=args.timeout) if not args.dry_run else None
    total_size = sum(size for _path, _name, size in files)
    archive_size = archive_path.stat().st_size

    try:
        report.add(
            "计划",
            f"{'预演部署' if args.dry_run else '准备部署'} {len(files)} 个文件"
            f"（压缩前 {format_bytes(total_size)}，压缩后 {format_bytes(archive_size)}）",
        )
        report.add("计划", f"本地目录：{Path(args.source).resolve()}")
        report.add("计划", f"远端目录：{remote_dir}")
        report.add("计划", "远端同名文件会被宝塔解压逻辑直接覆盖")
        if args.report_files or args.dry_run:
            for _path, archive_name_in_zip, size in files:
                report.add("文件", f"{archive_name_in_zip}（{format_bytes(size)}）")

        if args.dry_run:
            report.add("预演", "已跳过创建目录、上传、解压和远端临时压缩包清理")
            return

        if not args.no_create_dir:
            result = client.post_form("/files?action=CreateDir", {"path": remote_dir})
            if isinstance(result, dict) and result.get("status") is False:
                msg = str(result.get("msg", ""))
                if "存在" not in msg and "exist" not in msg.lower():
                    raise BtZipDeployError(f"创建远端目录失败：{msg or result}")
            report.add("成功", f"已确认远端目录存在：{remote_dir}")
        else:
            report.add("跳过", "已跳过远端目录创建")

        upload_fields = {
            "f_path": remote_dir,
            "f_name": archive_name,
            "f_size": str(archive_size),
            "f_start": "0",
        }
        result = client.post_multipart("/files?action=upload", upload_fields, "blob", archive_path)
        ensure_ok(result, "Upload")
        report.add("成功", f"已上传压缩包：{remote_zip}")

        unzip_fields = {
            "sfile": remote_zip,
            "dfile": remote_dir,
            "type": "zip",
            "password": "undefined",
            "coding": "UTF-8",
        }
        result = client.post_form("/files?action=UnZip", unzip_fields)
        ensure_ok(result, "UnZip")
        report.add("成功", f"已解压到远端目录：{remote_dir}")
        report.add("信息", "宝塔 UnZip 接口不返回逐文件覆盖明细")

        if not args.keep_zip:
            result = client.post_form("/files?action=DeleteFile", {"path": remote_zip})
            ensure_ok(result, "Delete archive")
            report.add("成功", "已删除远端临时压缩包")
        else:
            report.add("跳过", f"已保留远端压缩包：{remote_zip}")
    finally:
        if args.keep_local_zip:
            report.add("跳过", f"已保留本地临时压缩包：{archive_path}")
        else:
            archive_path.unlink(missing_ok=True)
            report.add("成功", "已删除本地临时压缩包")


def use_color(mode):
    if mode == "always":
        return True
    if mode == "never":
        return False
    if os.environ.get("NO_COLOR"):
        return False
    return sys.stdout.isatty()


def parse_args(argv):
    parser = ChineseArgumentParser(
        description="通过宝塔 API 部署本地目录：先打包成 zip，上传到远端目录，再解压覆盖。",
        epilog=(
            "Examples:\n"
            "  预演部署，不连接宝塔：\n"
            "    python3 bt_zip_deploy.py ./site-demo --panel http://1.2.3.4:8888 "
            "--remote /www/wwwroot/example.com --dry-run\n\n"
            "  真实部署，密钥从 BT_KEY 读取：\n"
            "    BT_KEY='your-api-key' python3 bt_zip_deploy.py ./site-demo "
            "--panel http://1.2.3.4:8888 --remote /www/wwwroot/example.com --report-files"
        ),
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument("source", metavar="SOURCE_DIR", help="要部署的本地目录")
    parser.add_argument("--panel", required=True, metavar="PANEL_URL", help="宝塔面板地址，例如 http://1.2.3.4:8888")
    parser.add_argument("--remote", required=True, metavar="REMOTE_DIR", help="远端目标目录，例如 /www/wwwroot/example.com")
    parser.add_argument("--key", metavar="API_KEY", help="宝塔 API 密钥；更推荐使用 --key-env 从环境变量读取")
    parser.add_argument("--key-env", default="BT_KEY", metavar="ENV_NAME", help="保存宝塔 API 密钥的环境变量名，默认 BT_KEY")
    parser.add_argument("--timeout", type=int, default=120, metavar="SECONDS", help="HTTP 请求超时时间，默认 120 秒")
    parser.add_argument("--keep-zip", action="store_true", help="保留远端上传后的临时 zip 包")
    parser.add_argument("--keep-local-zip", action="store_true", help="保留本地生成的临时 zip 包")
    parser.add_argument("--no-create-dir", action="store_true", help="上传前不调用 CreateDir 创建远端目录")
    parser.add_argument("--dry-run", action="store_true", help="只显示部署计划，不连接宝塔、不上传、不解压")
    parser.add_argument("--report-files", action="store_true", help="真实部署时也列出 zip 中包含的所有文件")
    parser.add_argument(
        "--color",
        choices=("auto", "always", "never"),
        default="auto",
        metavar="MODE",
        help="输出颜色模式：auto 自动、always 总是启用、never 禁用，默认 auto",
    )
    return parser.parse_args(argv)


def main(argv=None):
    args = parse_args(argv or sys.argv[1:])
    try:
        deploy(args)
    except BtZipDeployError as exc:
        color = use_color(getattr(args, "color", "auto"))
        label = "[错误]"
        if color:
            label = f"{Report.COLORS['错误']}{label}{Report.RESET}"
        print(f"{label} {exc}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
