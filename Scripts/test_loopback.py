"""Run OpenProxyman's loopback regression against a local fixture HTTP server.

The script starts a self-contained fixture origin, then exercises the proxy
engine (default http://127.0.0.1:9090) with plain HTTP requests:

  python Scripts/test_loopback.py                 # basic suite through the proxy
  python Scripts/test_loopback.py --full          # basic + concurrency + direct
  python Scripts/test_loopback.py --concurrency   # add the 20-thread burst suite
  python Scripts/test_loopback.py --direct        # add the no-proxy control suite

Exit code 0 means every executed case passed; 1 means at least one failure.
Requires only the Python 3 standard library; Windows compatible.
"""

import argparse
import json
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

EXPECTED_JSON = {"ok": True, "items": [1, 2, 3]}
HTML_BODY = (
    "<!DOCTYPE html><html><head><title>OpenProxyman fixture</title></head>"
    "<body><h1>loopback fixture</h1></body></html>"
)
ECHO_BODY = '{"ping":"pong","n":42}'
ECHO_MARKER = "loopback-echo"
MAX_BYTES = 100 * 1024 * 1024

CONNECTION_HINT = (
    "提示:连接代理失败,引擎可能没有启动。请先在 OpenProxyman 中启动监听"
    "(默认 127.0.0.1:9090),或用 --proxy 指向正确地址;"
    "也可以加 --direct 先验证夹具本身可用。"
)


class FixtureHandler(BaseHTTPRequestHandler):
    """Minimal origin server: /json /html /text /echo /bytes/{n} /redirect301 /slow."""

    protocol_version = "HTTP/1.1"
    server_version = "OpenProxymanFixture/1.0"

    def _send(self, status, content_type, body, extra_headers=None):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, fmt, *args):
        if getattr(self.server, "verbose", False):
            super().log_message(fmt, *args)

    def do_GET(self):
        parts = urllib.parse.urlsplit(self.path)
        route = parts.path
        if route == "/json":
            self._send(200, "application/json", json.dumps(EXPECTED_JSON).encode())
        elif route == "/html":
            self._send(200, "text/html; charset=utf-8", HTML_BODY.encode("utf-8"))
        elif route == "/text":
            self._send(200, "text/plain; charset=utf-8", b"plain text fixture\n")
        elif route.startswith("/bytes/"):
            try:
                count = int(route.rsplit("/", 1)[1])
            except ValueError:
                self._send(400, "text/plain", b"bad byte count\n")
                return
            if not 0 <= count <= MAX_BYTES:
                self._send(400, "text/plain", b"byte count out of range\n")
                return
            pattern = bytes(range(256))
            self._send(200, "application/octet-stream", (pattern * (count // 256 + 1))[:count])
        elif route == "/redirect301":
            self.send_response(301)
            self.send_header("Location", "/json")
            self.send_header("Content-Length", "0")
            self.end_headers()
        elif route == "/slow":
            try:
                ms = int(urllib.parse.parse_qs(parts.query).get("ms", ["0"])[0])
            except ValueError:
                ms = 0
            ms = max(0, min(ms, 60000))
            time.sleep(ms / 1000.0)
            self._send(200, "text/plain; charset=utf-8", f"slept {ms}ms\n".encode("utf-8"))
        else:
            self._send(404, "text/plain; charset=utf-8", "not found\n".encode("utf-8"))

    def do_POST(self):
        if urllib.parse.urlsplit(self.path).path != "/echo":
            self._send(404, "text/plain; charset=utf-8", "not found\n".encode("utf-8"))
            return
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length > 0 else b""
        # Mirror request headers back as x-echo-* response headers,
        # skipping hop-by-hop and proxy bookkeeping headers.
        skip = {
            "host", "content-length", "connection", "expect", "transfer-encoding",
            "accept-encoding", "proxy-connection", "proxy-authorization", "te", "upgrade",
        }
        echoed = {}
        for name, value in self.headers.items():
            lowered = name.lower()
            if lowered not in skip:
                echoed[f"x-echo-{lowered}"] = value
        payload = json.dumps({
            "method": self.command,
            "path": self.path,
            "body": body.decode("utf-8", "replace"),
            "headers": {k.lower(): v for k, v in self.headers.items()},
        }).encode("utf-8")
        self._send(200, "application/json", payload, echoed)


def normalize_proxy(value):
    """Accept 127.0.0.1:9090 as well as http://127.0.0.1:9090."""
    if "://" not in value:
        value = "http://" + value
    return value.rstrip("/")


def proxy_hostport(proxy_url):
    parts = urllib.parse.urlsplit(proxy_url)
    if parts.scheme not in ("http", ""):
        raise ValueError(f"仅支持 http:// 代理,收到: {proxy_url}")
    host = parts.hostname or "127.0.0.1"
    return f"{host}:{parts.port or 80}"


class ProxyPinnedRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Redirects create fresh Requests without a proxy; re-pin them to ours."""

    def __init__(self, hostport):
        self.hostport = hostport

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is not None:
            new.set_proxy(self.hostport, "http")
        return new


def make_opener(proxy):
    """Pin requests to our proxy deterministically.

    We call Request.set_proxy() ourselves instead of relying on
    ProxyHandler: on Windows, proxy_bypass() honours the registry
    ProxyOverride list ("<local>" and friends), which silently routes
    127.0.0.1 traffic direct and would defeat the whole test.
    ProxyHandler({}) neutralises system proxy environment/registry settings.
    """
    handlers = [urllib.request.ProxyHandler({})]
    if proxy:
        handlers.append(ProxyPinnedRedirectHandler(proxy_hostport(proxy)))
    return urllib.request.build_opener(*handlers)


def fetch(opener, url, timeout, via=None, data=None, headers=None, method=None):
    request = urllib.request.Request(url, data=data, headers=headers or {}, method=method)
    if via:
        # Absolute-URI form: the proxy must receive "GET http://host/path HTTP/1.1".
        request.set_proxy(via, "http")
    return opener.open(request, timeout=timeout)


def is_connection_error(error):
    candidates = [error, getattr(error, "reason", None), getattr(error, "__cause__", None)]
    for item in candidates:
        if isinstance(item, (ConnectionRefusedError, ConnectionResetError, ConnectionAbortedError,
                             BrokenPipeError, TimeoutError, socket.timeout)):
            return True
    return False


# ---------------------------------------------------------------- test cases

def case_json(opener, base, timeout, via):
    """1) GET /json through the proxy: 200 + exact JSON payload."""
    with fetch(opener, base + "/json", timeout, via=via) as response:
        assert response.status == 200, f"status {response.status}, 期望 200"
        content_type = response.headers.get("Content-Type", "")
        assert "application/json" in content_type, f"Content-Type 异常: {content_type}"
        payload = json.loads(response.read().decode("utf-8"))
    assert payload == EXPECTED_JSON, f"JSON 不相等: {payload!r}"


def case_html(opener, base, timeout, via):
    """2) GET /html through the proxy: 200 + contains <html."""
    with fetch(opener, base + "/html", timeout, via=via) as response:
        assert response.status == 200, f"status {response.status}, 期望 200"
        content_type = response.headers.get("Content-Type", "")
        assert "text/html" in content_type, f"Content-Type 异常: {content_type}"
        text = response.read().decode("utf-8", "replace")
    assert "<html" in text.lower(), "响应缺少 <html"


def case_echo(opener, base, timeout, via):
    """3) POST /echo through the proxy: body and request headers echoed back."""
    headers = {"Content-Type": "application/json", "X-Test-Marker": ECHO_MARKER}
    with fetch(opener, base + "/echo", timeout, via=via, data=ECHO_BODY.encode("utf-8"),
               headers=headers, method="POST") as response:
        assert response.status == 200, f"status {response.status}, 期望 200"
        echoed_marker = response.headers.get("x-echo-x-test-marker")
        payload = json.loads(response.read().decode("utf-8"))
    assert echoed_marker == ECHO_MARKER, f"x-echo 请求头回显不一致: {echoed_marker!r}"
    assert payload.get("method") == "POST", f"method 回显不一致: {payload.get('method')!r}"
    assert payload.get("body") == ECHO_BODY, f"body 回显不一致: {payload.get('body')!r}"


def case_bytes(opener, base, timeout, via, count=100000):
    """4) GET /bytes/{n} through the proxy: exact length and pattern prefix."""
    with fetch(opener, f"{base}/bytes/{count}", timeout, via=via) as response:
        assert response.status == 200, f"status {response.status}, 期望 200"
        body = response.read()
    assert len(body) == count, f"长度 {len(body)}, 期望 {count}"
    assert body[:256] == bytes(range(256)), "二进制前缀与夹具模式不符"


def case_redirect(opener, base, timeout, via):
    """5) GET /redirect301 through the proxy: follow to /json and verify payload."""
    with fetch(opener, base + "/redirect301", timeout, via=via) as response:
        assert response.status == 200, f"status {response.status}, 期望 200"
        final_url = response.geturl()
        payload = json.loads(response.read().decode("utf-8"))
    assert final_url.endswith("/json"), f"未跟随重定向到 /json, 最终 URL: {final_url}"
    assert payload == EXPECTED_JSON, f"重定向后 JSON 不相等: {payload!r}"


def case_concurrency(opener, base, timeout, via, threads):
    """6) N threads GET /json through the proxy at once: all must succeed."""
    barrier = threading.Barrier(threads)
    errors = []

    def worker():
        try:
            barrier.wait(timeout=10)
            with fetch(opener, base + "/json", timeout, via=via) as response:
                assert response.status == 200, f"status {response.status}"
                payload = json.loads(response.read().decode("utf-8"))
                assert payload == EXPECTED_JSON, f"JSON 不相等: {payload!r}"
        except Exception as error:  # collected, reported once below
            errors.append(error)

    workers = [threading.Thread(target=worker, daemon=True) for _ in range(threads)]
    for item in workers:
        item.start()
    for item in workers:
        item.join(timeout=timeout + 10)
    assert not errors, f"{len(errors)}/{threads} 个并发请求失败,首个错误: {errors[0]!r}"


def case_direct(base, timeout):
    """7) Control: hit the fixture without any proxy to prove the origin works."""
    opener = make_opener(None)
    with fetch(opener, base + "/json", timeout) as response:
        assert response.status == 200, f"status {response.status}, 期望 200"
        payload = json.loads(response.read().decode("utf-8"))
    assert payload == EXPECTED_JSON, f"直连 JSON 不相等: {payload!r}"


# ---------------------------------------------------------------------- main

def main():
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except (AttributeError, OSError):
            pass

    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--full", action="store_true",
                        help="run basic + concurrency + direct suites")
    parser.add_argument("--concurrency", action="store_true",
                        help="include the concurrent burst suite")
    parser.add_argument("--direct", action="store_true",
                        help="include the no-proxy control suite")
    parser.add_argument("--proxy", default="http://127.0.0.1:9090",
                        help="proxy under test (default: http://127.0.0.1:9090)")
    parser.add_argument("--fixture-port", type=int, default=18080,
                        help="fixture origin port (default: 18080, 0 = ephemeral)")
    parser.add_argument("--threads", type=int, default=20,
                        help="concurrent workers for the burst suite (default: 20)")
    parser.add_argument("--timeout", type=float, default=15.0,
                        help="per-request timeout in seconds (default: 15)")
    parser.add_argument("--verbose", action="store_true",
                        help="log fixture request lines to stderr")
    args = parser.parse_args()

    proxy = normalize_proxy(args.proxy)
    try:
        via = proxy_hostport(proxy)
    except ValueError as error:
        parser.error(str(error))
    try:
        server = ThreadingHTTPServer(("127.0.0.1", args.fixture_port), FixtureHandler)
    except OSError as error:
        print(f"FAIL  夹具端口 127.0.0.1:{args.fixture_port} 无法监听({error});"
              f"可用 --fixture-port 换一个端口。")
        return 1
    server.verbose = args.verbose
    base = f"http://127.0.0.1:{server.server_address[1]}"

    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    time.sleep(0.05)

    proxy_opener = make_opener(proxy)
    cases = [
        ("1. GET /json 经代理返回 200 与预期 JSON",
         lambda: case_json(proxy_opener, base, args.timeout, via)),
        ("2. GET /html 经代理返回 200 且包含 <html",
         lambda: case_html(proxy_opener, base, args.timeout, via)),
        ("3. POST /echo 经代理回显 body 与请求头",
         lambda: case_echo(proxy_opener, base, args.timeout, via)),
        ("4. GET /bytes/100000 经代理返回正确长度",
         lambda: case_bytes(proxy_opener, base, args.timeout, via)),
        ("5. GET /redirect301 经代理跟随重定向到 /json",
         lambda: case_redirect(proxy_opener, base, args.timeout, via)),
    ]
    if args.concurrency or args.full:
        cases.append((f"6. {args.threads} 线程并发 GET /json 全部成功",
                      lambda: case_concurrency(proxy_opener, base, args.timeout, via, args.threads)))
    if args.direct or args.full:
        cases.append(("7. 直连对照:不经代理访问夹具正常",
                      lambda: case_direct(base, args.timeout)))

    print(f"代理: {proxy}    夹具: {base}    用例数: {len(cases)}")
    failures = []
    connection_failure = False
    try:
        for name, func in cases:
            try:
                func()
                print(f"PASS  {name}")
            except AssertionError as error:
                failures.append(name)
                print(f"FAIL  {name}: {error}")
            except Exception as error:  # network / protocol level errors
                failures.append(name)
                print(f"FAIL  {name}: {type(error).__name__}: {error}")
                if is_connection_error(error):
                    connection_failure = True
    finally:
        server.shutdown()
        server.server_close()

    passed = len(cases) - len(failures)
    print()
    print(f"汇总: {passed}/{len(cases)} 通过")
    if connection_failure:
        print(CONNECTION_HINT)
    return 0 if not failures else 1


if __name__ == "__main__":
    sys.exit(main())
