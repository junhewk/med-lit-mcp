/**
 * Durable run manifests, file locks, and the per-project SQLite database (store.py).
 *
 * Files are written as Python wrote them (json.dumps(..., ensure_ascii=False, sort_keys=True,
 * indent=2) + "\n", atomically), and the database is the same file with the same migrations, so
 * projects made by Python med-lit-mcp 0.4.0 open and continue here.
 *
 * Locks. Python held portalocker's flock() on a lock file, across threads and processes. Node
 * cannot flock, so a lock here is (1) an in-process queue per lock file, since tool calls run
 * concurrently on one event loop, and (2) an exclusive SQLite transaction on the same lock file,
 * which other processes of this port respect and which the operating system releases if the
 * process dies (an empty lock file is an empty database to SQLite; nothing is written to it).
 * The two kinds do not exclude each other: a Python 0.4.0 server and this one must not work on
 * the same state at the same time (the upgrade re-registers every client at once).
 */
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { protect } from "./platforms.ts";
import { dumps, loads } from "./compat/json.ts";
import { ValueError, now as pyNow } from "./compat/py.ts";

let sqliteModule: typeof import("node:sqlite") | undefined;
/**
 * node:sqlite, loaded on first use with its ExperimentalWarning kept off stderr (Node 22 and 23
 * print one; other warnings are untouched).
 */
export function sqlite(): typeof import("node:sqlite") {
  if (!sqliteModule) {
    const emit = process.emitWarning;
    process.emitWarning = ((warning: string | Error, ...rest: any[]) => {
      const text = typeof warning === "string" ? warning : warning?.message;
      if (/SQLite is an experimental feature/.test(text ?? "")) return;
      return (emit as any).call(process, warning, ...rest);
    }) as typeof process.emitWarning;
    try {
      // A static import would print the warning before any code runs; require keeps it lazy.
      sqliteModule = (globalThis as any).__medLitRequire("node:sqlite");
    } finally {
      process.emitWarning = emit;
    }
  }
  return sqliteModule!;
}

// ESM has no require; the bundle's banner defines one, and under tsx this module makes one.
import { createRequire } from "node:module";
(globalThis as any).__medLitRequire ??= createRequire(import.meta.url);

export const RUN_ID = /^[0-9a-f]{32}$/;
export const RUN_FILE = "run.json";
export const MANIFEST_VERSION = 1;

export const now = pyNow;

export function readJson(file: string): any {
  return loads(fs.readFileSync(file, "utf8"));
}

/** json.dumps(value, ensure_ascii=False, sort_keys=True, indent=2) + "\n", written atomically. */
export function atomicJson(file: string, value: unknown): void {
  atomicText(file, dumps(value, { ensureAscii: false, sortKeys: true, indent: 2 }) + "\n");
}

/** Write a text file atomically: a temporary file in the same folder, flushed, then renamed over. */
export function atomicText(file: string, value: string, options: { private?: boolean } = {}): void {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const temporary = path.join(dir, `.${path.basename(file)}.${randomBytes(6).toString("hex")}`);
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    try {
      if (options.private) protect(temporary);
      fs.writeFileSync(fd, value, "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // mkstemp creates 0600 and Python keeps it; os.replace keeps the temporary file's mode.
    renameOver(temporary, file);
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
  }
}

/** os.replace, retried briefly on Windows where a reader can hold the target open. */
function renameOver(from: string, to: string): void {
  for (let attempt = 0; ; attempt++) {
    try { fs.renameSync(from, to); return; }
    catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 20 || (code !== "EPERM" && code !== "EACCES" && code !== "EBUSY")) throw e;
      const until = Date.now() + 25;
      while (Date.now() < until) { /* brief wait, as the rename must stay synchronous */ }
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Locks

const queues = new Map<string, Promise<void>>();

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Hold the lock file `file` while `body` runs (store.file_lock). Waits for other holders in this
 * process and in other processes of this port.
 */
export async function withFileLock<T>(file: string, body: () => T | Promise<T>): Promise<T> {
  const key = path.resolve(file);
  const previous = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => mine);
  queues.set(key, tail);
  await previous;
  let db: import("node:sqlite").DatabaseSync | undefined;
  try {
    db = await acquire(key);
    return await body();
  } finally {
    if (db) {
      try { db.exec("COMMIT"); } catch { /* already released */ }
      try { db.close(); } catch { /* closed */ }
    }
    release();
    if (queues.get(key) === tail) queues.delete(key);
  }
}

async function acquire(file: string): Promise<import("node:sqlite").DatabaseSync | undefined> {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Python's open(path, "a+") creates the lock file; keep that, so either version finds it.
  fs.closeSync(fs.openSync(file, "a"));
  let db: import("node:sqlite").DatabaseSync;
  try {
    db = new (sqlite().DatabaseSync)(file);
    db.exec("PRAGMA busy_timeout=0");
  } catch (error) {
    // A lock file SQLite cannot open (not a database: someone wrote to it): fall back to the
    // in-process queue alone rather than refusing to work.
    process.stderr.write(`med-lit: lock ${file} unavailable across processes: ${(error as Error).message}\n`);
    return undefined;
  }
  for (let wait = 10; ; wait = Math.min(wait * 2, 200)) {
    try {
      db.exec("BEGIN EXCLUSIVE");
      return db;
    } catch (error) {
      const message = (error as Error).message ?? "";
      if (!/locked|busy/i.test(message)) {
        db.close();
        process.stderr.write(`med-lit: lock ${file} unavailable across processes: ${message}\n`);
        return undefined;
      }
      await sleep(wait);
    }
  }
}

/** Hold the run lock (store.locked_run); writers call saveRun themselves. */
export async function lockedRun<T>(runPath: string, body: (manifest: any) => T | Promise<T>, options: { write?: boolean } = {}): Promise<T> {
  const write = options.write ?? true;
  return withFileLock(path.join(runPath, ".lock"), () => {
    const manifest = readJson(path.join(runPath, RUN_FILE));
    if (write && manifest.schema_version !== MANIFEST_VERSION) {
      throw new ValueError(`Run ${manifest.run_id ?? "None"} uses an unsupported format and is read-only`);
    }
    return body(manifest);
  });
}

export function saveRun(runPath: string, manifest: any): void {
  manifest.updated_at = now();
  atomicJson(path.join(runPath, RUN_FILE), manifest);
}

export function questionText(runPath: string): string | null {
  try {
    return readJson(path.join(runPath, "question.json")).question ?? null;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------------------------
// Database

export const MIGRATIONS = [
  `
    CREATE TABLE articles (
      uid TEXT PRIMARY KEY, title TEXT, authors_json TEXT, first_author TEXT, journal TEXT,
      pub_date TEXT, doi TEXT, url TEXT, abstract TEXT, full_text TEXT NOT NULL,
      content_type TEXT NOT NULL CHECK (content_type IN ('full_text', 'abstract_only')),
      content_sha256 TEXT NOT NULL, source_url TEXT, fetch_method TEXT, fetched_at TEXT,
      kg_sha256 TEXT, kg_page_count INTEGER, kg_completed_at TEXT,
      page_name TEXT UNIQUE COLLATE NOCASE, updated_at TEXT NOT NULL);
    CREATE TABLE source_snapshots (
      run_id TEXT NOT NULL, article_uid TEXT NOT NULL REFERENCES articles(uid) ON DELETE CASCADE,
      source_url TEXT, content_type TEXT NOT NULL, content_sha256 TEXT NOT NULL,
      fetched_at TEXT NOT NULL, search_record_json TEXT NOT NULL,
      PRIMARY KEY (run_id, article_uid));
    CREATE TABLE kg_entities (
      id INTEGER PRIMARY KEY, canonical_name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
      entity_type TEXT NOT NULL CHECK (entity_type IN ('CONDITION', 'INTERVENTION', 'TECHNOLOGY',
        'METHOD', 'GUIDELINE', 'DATASET', 'CONCEPT', 'PERSON', 'ORGANIZATION', 'PLACE')),
      description TEXT, page_name TEXT UNIQUE COLLATE NOCASE,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE kg_aliases (
      alias_key TEXT PRIMARY KEY, alias TEXT NOT NULL,
      entity_id INTEGER NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK (source IN ('canonical', 'mention', 'acronym', 'merge', 'agent')),
      created_at TEXT NOT NULL);
    CREATE INDEX kg_aliases_entity ON kg_aliases(entity_id);
    CREATE TABLE kg_extraction_pages (
      article_uid TEXT NOT NULL REFERENCES articles(uid) ON DELETE CASCADE,
      content_sha256 TEXT NOT NULL, page_index INTEGER NOT NULL, page_count INTEGER NOT NULL,
      payload_json TEXT NOT NULL, client TEXT, recorded_at TEXT NOT NULL,
      PRIMARY KEY (article_uid, content_sha256, page_index));
    CREATE TABLE kg_mentions (
      id INTEGER PRIMARY KEY,
      article_uid TEXT NOT NULL REFERENCES articles(uid) ON DELETE CASCADE,
      entity_id INTEGER NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
      page_index INTEGER NOT NULL, mention_text TEXT NOT NULL, context TEXT NOT NULL,
      description TEXT, role TEXT CHECK (role IN ('population', 'intervention', 'comparator',
        'outcome', 'concept', 'context')),
      UNIQUE (article_uid, entity_id, page_index, mention_text));
    CREATE INDEX kg_mentions_entity ON kg_mentions(entity_id);
    CREATE TABLE kg_relationships (
      id INTEGER PRIMARY KEY,
      source_entity_id INTEGER NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
      target_entity_id INTEGER NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
      relationship_type TEXT NOT NULL, detail TEXT,
      UNIQUE (source_entity_id, target_entity_id, relationship_type));
    CREATE TABLE kg_relationship_evidence (
      relationship_id INTEGER NOT NULL REFERENCES kg_relationships(id) ON DELETE CASCADE,
      article_uid TEXT NOT NULL REFERENCES articles(uid) ON DELETE CASCADE,
      page_index INTEGER NOT NULL, evidence TEXT NOT NULL, detail TEXT,
      PRIMARY KEY (relationship_id, article_uid, page_index));
    CREATE TABLE kg_syntheses (
      entity_id INTEGER PRIMARY KEY REFERENCES kg_entities(id) ON DELETE CASCADE,
      summary TEXT NOT NULL, synthesis TEXT NOT NULL, key_aspects_json TEXT NOT NULL,
      related_entities_json TEXT NOT NULL, input_digest TEXT NOT NULL,
      source_article_count INTEGER NOT NULL, stale INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL, client TEXT, compiled_at TEXT NOT NULL);
    CREATE TABLE kg_duplicate_candidates (
      entity_id INTEGER NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
      candidate_id INTEGER NOT NULL REFERENCES kg_entities(id) ON DELETE CASCADE,
      score REAL NOT NULL, reasons_json TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'merged', 'distinct')),
      created_at TEXT NOT NULL, PRIMARY KEY (entity_id, candidate_id));
    CREATE TABLE kg_distinct_pairs (
      a INTEGER NOT NULL, b INTEGER NOT NULL, reason TEXT, decided_at TEXT NOT NULL,
      PRIMARY KEY (a, b), CHECK (a < b));
    CREATE TABLE kg_merge_log (
      id INTEGER PRIMARY KEY, kept_id INTEGER NOT NULL, merged_id INTEGER NOT NULL,
      merged_name TEXT NOT NULL, reason TEXT, merged_at TEXT NOT NULL);
    CREATE VIEW kg_entity_stats AS
      SELECT e.id AS entity_id, COUNT(m.id) AS mention_count,
             COUNT(DISTINCT m.article_uid) AS source_count
      FROM kg_entities e LEFT JOIN kg_mentions m ON m.entity_id = e.id GROUP BY e.id;
    `,
  // Entity pages are updated with new evidence instead of rewritten: record which mentions and
  // sources each page covers. Existing pages cover what was extracted before they were written.
  `
    CREATE TABLE kg_synthesis_mentions (
      entity_id INTEGER NOT NULL REFERENCES kg_syntheses(entity_id) ON DELETE CASCADE,
      mention_id INTEGER NOT NULL REFERENCES kg_mentions(id) ON DELETE CASCADE,
      PRIMARY KEY (entity_id, mention_id));
    ALTER TABLE kg_syntheses ADD COLUMN sources_json TEXT;
    INSERT OR IGNORE INTO kg_synthesis_mentions (entity_id, mention_id)
      SELECT y.entity_id, m.id FROM kg_syntheses y
      JOIN kg_mentions m ON m.entity_id = y.entity_id
      JOIN articles a ON a.uid = m.article_uid
      JOIN kg_extraction_pages p ON p.article_uid = m.article_uid AND p.page_index = m.page_index
        AND p.content_sha256 = a.content_sha256
      WHERE p.recorded_at <= y.compiled_at;
    UPDATE kg_syntheses SET sources_json = (
      SELECT json_group_array(DISTINCT m.article_uid) FROM kg_synthesis_mentions c
      JOIN kg_mentions m ON m.id = c.mention_id WHERE c.entity_id = kg_syntheses.entity_id);
    `,
];

export type SqlValue = null | number | bigint | string | Uint8Array;
export type Params = SqlValue[] | Record<string, SqlValue>;
/** A result row, by column name (sqlite3.Row by name; use the names, not positions). */
export type Row = Record<string, any>;

/** The part of a sqlite3 cursor the port uses. */
export class Cursor {
  constructor(private readonly rows: Row[], readonly lastrowid: number | null, readonly rowcount: number) {}
  private index = 0;
  fetchone(): Row | null { return this.index < this.rows.length ? this.rows[this.index++] : null; }
  fetchall(): Row[] { const rest = this.rows.slice(this.index); this.index = this.rows.length; return rest; }
  /** The first column of the first row (cursor.fetchone()[0]); null without a row. */
  scalar(): any { const row = this.fetchone(); return row ? Object.values(row)[0] : null; }
  [Symbol.iterator](): Iterator<Row> { return this.fetchall()[Symbol.iterator](); }
}

/** Per SQL text, whether its program emits rows: the answer on Node before 22.16 (see returnsRows). */
const emitsRows = new Map<string, boolean>();

/**
 * Whether a statement returns rows, as sqlite3_column_count tells Python's sqlite3. Node 22.16
 * added StatementSync.columns(); before it (22.13 is the oldest Node supported), SQLite's own
 * EXPLAIN listing shows whether the compiled program has a ResultRow instruction.
 */
function returnsRows(db: import("node:sqlite").DatabaseSync, statement: import("node:sqlite").StatementSync, sql: string): boolean {
  if (typeof statement.columns === "function") return statement.columns().length > 0;
  let known = emitsRows.get(sql);
  if (known === undefined) {
    known = db.prepare(`EXPLAIN ${sql}`).all().some(step => (step as Row).opcode === "ResultRow");
    emitsRows.set(sql, known);
  }
  return known;
}

/**
 * A connection with sqlite3's execute API: conn.execute(sql, params) for any statement, rows by
 * column name. Autocommit (isolation_level=None) as in Python; use transaction() for writes.
 */
export class Connection {
  constructor(readonly db: import("node:sqlite").DatabaseSync, readonly path: string) {}
  execute(sql: string, params: Params = []): Cursor {
    const statement = this.db.prepare(sql);
    const args = Array.isArray(params) ? params : [params];
    if (returnsRows(this.db, statement, sql)) {
      const rows = statement.all(...(args as any[])) as Row[];
      return new Cursor(rows, null, -1);
    }
    const info = statement.run(...(args as any[]));
    return new Cursor([], Number(info.lastInsertRowid), Number(info.changes));
  }
  executemany(sql: string, seq: Iterable<Params>): Cursor {
    const statement = this.db.prepare(sql);
    let changes = 0;
    for (const params of seq) changes += Number(statement.run(...((Array.isArray(params) ? params : [params]) as any[])).changes);
    return new Cursor([], null, changes);
  }
  executescript(sql: string): void { this.db.exec(sql); }
  close(): void { this.db.close(); }
}

export function connect(file: string): Connection {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new (sqlite().DatabaseSync)(file);
  const conn = new Connection(db, file);
  // sqlite3.connect(timeout=30): wait up to 30 s for another writer.
  conn.execute("PRAGMA busy_timeout=30000");
  conn.execute("PRAGMA journal_mode=WAL");
  conn.execute("PRAGMA busy_timeout=30000");
  // Table rebuilds in migrations need foreign keys off; the setting cannot change mid-transaction.
  conn.execute("PRAGMA foreign_keys=OFF");
  const version = Number(conn.execute("PRAGMA user_version").scalar());
  for (let index = version; index < MIGRATIONS.length; index++) {
    conn.execute("BEGIN IMMEDIATE");
    try {
      // Another process may have migrated while this one waited for the lock.
      if (Number(conn.execute("PRAGMA user_version").scalar()) > index) {
        conn.execute("COMMIT");
        continue;
      }
      for (const statement of MIGRATIONS[index].split(";")) {
        if (statement.trim()) conn.execute(statement);
      }
      if (conn.execute("PRAGMA foreign_key_check").fetchone()) {
        throw new Error(`Migration ${index + 1} left dangling references`);
      }
      conn.execute(`PRAGMA user_version=${index + 1}`);
      conn.execute("COMMIT");
    } catch (error) {
      conn.execute("ROLLBACK");
      throw error;
    }
  }
  conn.execute("PRAGMA foreign_keys=ON");
  return conn;
}

/** BEGIN IMMEDIATE … COMMIT around body; ROLLBACK if it throws (store.transaction). */
export function transaction<T>(conn: Connection, body: (conn: Connection) => T): T {
  conn.execute("BEGIN IMMEDIATE");
  let result: T;
  try {
    result = body(conn);
  } catch (error) {
    conn.execute("ROLLBACK");
    throw error;
  }
  conn.execute("COMMIT");
  return result;
}

/** Open a project database (pass project.db), run body, close it (store.database). */
export function database<T>(file: string, body: (conn: Connection) => T): T {
  const conn = connect(file);
  try {
    const result = body(conn);
    if (result instanceof Promise) throw new Error("database(): body must be synchronous; use openDatabase for async work");
    return result;
  } finally {
    conn.close();
  }
}

/** Like database(), for a body that awaits (the connection stays open until it settles). */
export async function databaseAsync<T>(file: string, body: (conn: Connection) => Promise<T>): Promise<T> {
  const conn = connect(file);
  try {
    return await body(conn);
  } finally {
    conn.close();
  }
}
