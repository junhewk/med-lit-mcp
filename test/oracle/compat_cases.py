"""Python's answers for the compat layer's cases (called through call.py)."""

import json
import urllib.parse


def dumps(text: str, **options):
    return json.dumps(json.loads(text), **options)


def split(text: str):
    return text.split()


def squash(text: str):
    return " ".join(text.split())


def strip(text: str, chars=None):
    return text.strip(chars)


def quote(text: str, safe: str = "/"):
    return urllib.parse.quote(text, safe=safe)


def quote_plus(text: str):
    return urllib.parse.quote_plus(text)


def urlencode(pairs: list):
    return urllib.parse.urlencode([tuple(pair) for pair in pairs])


def length(text: str):
    return len(text)


def sort(texts: list):
    return sorted(texts)


def unescape(text: str):
    import html

    return html.unescape(text)
