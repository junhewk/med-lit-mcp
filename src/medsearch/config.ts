import { CORE_SOURCES } from "./models.ts";
import { pyLen, pyStrip } from "../compat/py.ts";

export class Credentials {
  readonly ncbi_email: string | null;
  readonly ncbi_api_key: string | null;
  readonly openalex_api_key: string | null;
  readonly semantic_scholar_api_key: string | null;
  readonly scopus_api_key: string | null;
  readonly scopus_insttoken: string | null;

  constructor(data: Partial<Pick<Credentials, "ncbi_email" | "ncbi_api_key" | "openalex_api_key" | "semantic_scholar_api_key" | "scopus_api_key" | "scopus_insttoken">> = {}) {
    this.ncbi_email = data.ncbi_email ?? null;
    this.ncbi_api_key = data.ncbi_api_key ?? null;
    this.openalex_api_key = data.openalex_api_key ?? null;
    this.semantic_scholar_api_key = data.semantic_scholar_api_key ?? null;
    this.scopus_api_key = data.scopus_api_key ?? null;
    this.scopus_insttoken = data.scopus_insttoken ?? null;
  }

  static fromEnv(env: Record<string, string | undefined> | null = null): Credentials {
    const values = env ?? process.env;
    const clean = (value: string | undefined) => pyStrip(value || "") || null;
    return new Credentials({ ncbi_email: clean(values.NCBI_EMAIL), ncbi_api_key: clean(values.NCBI_API_KEY), openalex_api_key: clean(values.OPENALEX_API_KEY), semantic_scholar_api_key: clean(values.SEMANTIC_SCHOLAR_API_KEY || values.S2_API_KEY), scopus_api_key: clean(values.SCOPUS_API_KEY), scopus_insttoken: clean(values.SCOPUS_INSTTOKEN) });
  }

  configuredSources(): string[] { return [...CORE_SOURCES, ...(this.scopus_api_key ? ["scopus"] : [])]; }
  configurationStatus(): Record<string, Record<string, unknown>> {
    return {
      pubmed: { configured: Boolean(this.ncbi_email), required: ["NCBI_EMAIL"], optional_configured: Boolean(this.ncbi_api_key) },
      pmc: { configured: Boolean(this.ncbi_email), required: ["NCBI_EMAIL"], optional_configured: Boolean(this.ncbi_api_key) },
      openalex: { configured: true, required: [], optional_configured: Boolean(this.openalex_api_key) },
      "semantic-scholar": { configured: true, required: [], optional_configured: Boolean(this.semantic_scholar_api_key) },
      scopus: { configured: Boolean(this.scopus_api_key), required: ["SCOPUS_API_KEY"], optional_configured: Boolean(this.scopus_insttoken) },
    };
  }

  redact(text: string): string {
    let cleaned = text;
    for (const secret of [this.ncbi_api_key, this.openalex_api_key, this.semantic_scholar_api_key, this.scopus_api_key, this.scopus_insttoken, this.ncbi_email]) {
      if (secret && pyLen(secret) >= 8) cleaned = cleaned.replaceAll(secret, "[redacted]");
    }
    return cleaned;
  }

  redacted(): Record<string, boolean> {
    return { ncbi_email_configured: Boolean(this.ncbi_email), ncbi_api_key_configured: Boolean(this.ncbi_api_key), openalex_api_key_configured: Boolean(this.openalex_api_key), semantic_scholar_api_key_configured: Boolean(this.semantic_scholar_api_key), scopus_api_key_configured: Boolean(this.scopus_api_key), scopus_insttoken_configured: Boolean(this.scopus_insttoken) };
  }
}
