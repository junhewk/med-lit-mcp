"""HTTP record and replay for the differential test (loaded through PYTHONPATH by every Python
process of the run, the background search included).

MED_LIT_CASSETTE=<folder> with MED_LIT_CASSETTE_MODE=record calls the real network and appends each
exchange to <folder>/py-<pid>.jsonl; with MED_LIT_CASSETTE_MODE=replay it answers from every
*.jsonl in the folder, keyed by method and URL (in order, the last answer repeating), and logs a
request it has no answer for to <folder>/misses-python.jsonl. Recorded: httpx.AsyncClient.send
(the search engine and identifier lookups) and urllib.request.urlopen (full text, key tests), each
as the caller sees it, redirects followed.
"""

import base64
import json
import os

FOLDER = os.environ.get("MED_LIT_CASSETTE")
MODE = os.environ.get("MED_LIT_CASSETTE_MODE")


def _entries():
    answers = {}
    for name in sorted(os.listdir(FOLDER)):
        if name.endswith(".jsonl") and not name.startswith("misses"):
            with open(os.path.join(FOLDER, name), encoding="utf-8") as handle:
                for line in handle:
                    entry = json.loads(line)
                    answers.setdefault(f"{entry['method']} {entry['url']}", []).append(entry)
    return answers


def _write(name, entry):
    with open(os.path.join(FOLDER, name), "a", encoding="utf-8") as handle:
        handle.write(json.dumps(entry, ensure_ascii=False) + "\n")


if FOLDER and MODE in ("record", "replay"):
    import email.message
    import urllib.error
    import urllib.request

    import httpx

    _answers = _entries() if MODE == "replay" else {}
    _served = {}

    def _answer(method, url):
        key = f"{method} {url}"
        options = _answers.get(key)
        if not options:
            _write("misses-python.jsonl", {"method": method, "url": url})
            return None
        index = _served.get(key, 0)
        _served[key] = index + 1
        return options[min(index, len(options) - 1)]

    def _body(entry):
        return base64.b64decode(entry["body_b64"]) if "body_b64" in entry else entry.get("body", "").encode()

    def _record(method, url, status, headers, body, error=None):
        entry = {"method": method, "url": url, "status": status, "headers": headers}
        if error is not None:
            entry["error"] = error
        try:
            entry["body"] = body.decode("utf-8")
        except UnicodeDecodeError:
            entry["body_b64"] = base64.b64encode(body).decode()
        _write(f"py-{os.getpid()}.jsonl", entry)

    KEPT = ("content-type", "retry-after", "location")
    _send = httpx.AsyncClient.send

    async def send(self, request, **kwargs):
        method, url = request.method, str(request.url)
        if MODE == "replay":
            entry = _answer(method, url)
            if entry is None or entry.get("error"):
                raise httpx.ConnectError(entry["error"] if entry else "not in the cassette", request=request)
            return httpx.Response(entry["status"], headers=entry["headers"], content=_body(entry), request=request)
        try:
            response = await _send(self, request, **kwargs)
        except httpx.HTTPError as exc:
            _record(method, url, 0, {}, b"", error=str(exc))
            raise
        await response.aread()
        _record(method, url, response.status_code, {k: v for k, v in response.headers.items() if k in KEPT}, response.content)
        return response

    httpx.AsyncClient.send = send

    class _Reply:
        def __init__(self, url, status, headers, body):
            self.url, self.status, self.headers, self._body = url, status, headers, body

        def read(self, size=-1):
            data = self._body if size is None or size < 0 else self._body[:size]
            self._body = self._body[len(data):]
            return data

        def geturl(self):
            return self.url

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

    def _message(headers):
        message = email.message.Message()
        for key, value in headers.items():
            message[key] = value
        return message

    _urlopen = urllib.request.urlopen

    def urlopen(request, *args, **kwargs):
        url = request.full_url if isinstance(request, urllib.request.Request) else str(request)
        method = request.get_method() if isinstance(request, urllib.request.Request) else "GET"
        if MODE == "replay":
            entry = _answer(method, url)
            if entry is None:
                raise urllib.error.URLError("not in the cassette")
            if entry.get("error"):
                raise urllib.error.URLError(entry["error"])
            if entry["status"] >= 400:
                raise urllib.error.HTTPError(url, entry["status"], "recorded", _message(entry["headers"]), None)
            return _Reply(url, entry["status"], _message(entry["headers"]), _body(entry))
        try:
            with _urlopen(request, *args, **kwargs) as response:
                body = response.read()
                headers = {k.lower(): v for k, v in response.headers.items() if k.lower() in KEPT}
                _record(method, url, response.status, headers, body)
                return _Reply(url, response.status, _message(headers), body)
        except urllib.error.HTTPError as exc:
            _record(method, url, exc.code, {k.lower(): v for k, v in exc.headers.items() if k.lower() in KEPT}, b"")
            raise
        except (urllib.error.URLError, OSError) as exc:
            _record(method, url, 0, {}, b"", error=str(exc))
            raise

    urllib.request.urlopen = urlopen
