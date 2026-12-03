import assert from "node:assert/strict";
import { test } from "node:test";
import { Credentials } from "../../src/medsearch/config.ts";
import { pyCall } from "../oracle.ts";
import { pyExpression, useSearchCase } from "./helpers.ts";
import { repr } from "../../src/compat/py.ts";

useSearchCase();
test("test_credentials_are_redacted", () => {
  const credentials = Credentials.fromEnv({ NCBI_EMAIL: "researcher@example.org", NCBI_API_KEY: "ncbi-secret", OPENALEX_API_KEY: "openalex-secret", S2_API_KEY: "s2-secret", SCOPUS_API_KEY: "scopus-secret", SCOPUS_INSTTOKEN: "inst-secret" });
  assert.ok(!JSON.stringify(credentials.redacted()).includes("secret"));
  assert.equal(credentials.configuredSources().at(-1), "scopus");
  assert.ok(Object.values(credentials.redacted()).every(Boolean));
});

test("test_credentials_python_comparisons", () => {
  for (const env of [{}, { NCBI_EMAIL: "  a@example.org\u001c", S2_API_KEY: "secret-long-value" }, { SEMANTIC_SCHOLAR_API_KEY: " ", S2_API_KEY: "fallback", SCOPUS_API_KEY: "configured", SCOPUS_INSTTOKEN: "token" }]) {
    const credentials = Credentials.fromEnv(env);
    const module = "__import__('med_lit_mcp.medsearch.config', fromlist=['Credentials']).Credentials";
    const expression = `(lambda c: [c.configuration_status(), c.redacted(), c.configured_sources(), c.redact('a@example.org secret-long-value configured token')])(${module}.from_env(${repr(env)}))`;
    assert.deepEqual({ value: [credentials.configurationStatus(), credentials.redacted(), credentials.configuredSources(), credentials.redact("a@example.org secret-long-value configured token")] }, pyCall([pyExpression(expression)])[0]);
  }
});
