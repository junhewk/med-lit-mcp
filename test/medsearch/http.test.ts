import assert from "node:assert/strict";
import { test } from "node:test";
import { HTTPError, HttpSession, SourceError, hooks, retryDelay } from "../../src/medsearch/http.ts";
import { response, useSearchCase } from "./helpers.ts";

useSearchCase();
test("test_http_retries_rate_limit_then_succeeds", async () => {
  let calls = 0;
  hooks.request = async () => ++calls < 3 ? new Response("wait", { status: 429, headers: { "Retry-After": "0" } }) : response({ ok: true });
  const session = new HttpSession({ intervals: { test: 0 } });
  try { assert.deepEqual(await session.json("test", "https://example.test"), { ok: true }); }
  finally { await session.aclose(); }
  assert.equal(calls, 3);
});
test("test_http_serializes_terminal_provider_error", async () => {
  hooks.request = async () => new Response("denied", { status: 403 });
  const session = new HttpSession({ intervals: { test: 0 } });
  await assert.rejects(session.json("test", "https://example.test"), { name: "SourceError", message: /HTTP 403/ });
  await session.aclose();
});

test("test_http_retry_exhaustion_and_delays", async () => {
  const sleeps: number[] = [];
  hooks.sleep = async delay => { sleeps.push(delay); };
  let calls = 0;
  hooks.request = async () => { calls++; return new Response(" overloaded ", { status: 503 }); };
  const session = new HttpSession({ intervals: { test: 0 } });
  await assert.rejects(session.json("test", "https://example.test"), new SourceError("test failed after 4 attempts (HTTP 503): overloaded"));
  assert.equal(calls, 4);
  assert.deepEqual(sleeps, [1, 2, 4]);
  sleeps.length = 0;
  hooks.request = async () => { throw new HTTPError("disconnected"); };
  await assert.rejects(session.request("test", "GET", "https://example.test", { attempts: 3 }), new SourceError("test request failed: disconnected"));
  assert.deepEqual(sleeps, [1, 2]);
});
test("test_http_json_validation_and_request_parameters", async () => {
  const session = new HttpSession({ intervals: { test: 0 } });
  hooks.request = async request => {
    assert.equal(request.headers.get("x-test"), "value");
    assert.ok(request.headers.get("user-agent")?.startsWith("med-lit-mcp/"));
    assert.ok(request.url.endsWith("?query=a+~%2A&empty=&bool=true&list=1&list=2"));
    return new Response("bad JSON");
  };
  await assert.rejects(session.json("test", "https://example.test", { params: { query: "a ~*", empty: null, bool: true, list: [1, 2] }, headers: { "x-test": "value" } }), new SourceError("test returned invalid JSON"));
  hooks.request = async () => response([]);
  await assert.rejects(session.json("test", "https://example.test"), new SourceError("test returned an unexpected JSON value"));
});
test("test_http_retry_after_numeric_date_and_invalid", () => {
  hooks.now = () => Date.parse("2026-08-08T00:00:00Z");
  for (const [raw, expected] of [["-5", 0], ["90", 30], ["0.25", 0.25], ["NaN", 0], ["bad", 4], ["Sat, 08 Aug 2026 00:00:10 GMT", 10], ["", 4]] as const) assert.equal(retryDelay({ headers: new Headers({ "Retry-After": raw }) }, 2), expected);
});

test("test_http_decodes_json_bytes_independently_of_text_charset", async () => {
  const session = new HttpSession({ intervals: { test: 0 } });
  for (const body of [Buffer.from('\ufeff{"ok":true}', "utf8"), Buffer.from('\ufeff{"ok":true}', "utf16le")]) {
    hooks.request = async () => new Response(body, { headers: { "Content-Type": "application/json; charset=iso-8859-1" } });
    assert.deepEqual(await session.json("test", "https://example.test"), { ok: true });
  }
  hooks.request = async () => new Response(Buffer.from('{"word":"café"}', "latin1"), { headers: { "Content-Type": "application/json; charset=iso-8859-1" } });
  assert.equal(await session.text("test", "https://example.test"), '{"word":"café"}');
  await assert.rejects(session.json("test", "https://example.test"), new SourceError("test returned invalid JSON"));
});
