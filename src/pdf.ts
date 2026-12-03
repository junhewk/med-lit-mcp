/**
 * Raw text of a PDF's pages with pdf.js, for fetch.ts's pdfText (Python read it with pypdf's
 * page.extract_text(); fetch.ts keeps Python's post-processing of that text).
 *
 * pdf.js reads only the file's bytes: character maps, standard fonts and decoders come from the
 * `pdfjs-dist/` folder beside the bundle (the build copies cmaps/, standard_fonts/ and wasm/ there),
 * else from the installed package, or from a folder set with setPdfjsDataRoot; never a URL. No
 * worker script is fetched: the worker's module is imported here and pdf.js runs it in-process
 * ("fake" worker). Fonts are not handed to a renderer. (Adapted from article-review's
 * src/core/pdf.ts, MIT, same author.)
 */
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

let loaded: Promise<{ pdfjs: any; Data: unknown }> | null = null;

/**
 * pdf.js's Node build and its worker module, imported once. Its notices about rendering support
 * ("Warning: …") are not printed: stdout carries the MCP protocol.
 */
function pdfjsLib(): Promise<{ pdfjs: any; Data: unknown }> {
  loaded ??= (async () => {
    const log = console.log, warn = console.warn;
    const quiet = (out: (...a: unknown[]) => void) => (...a: unknown[]) => {
      if (!(typeof a[0] === "string" && a[0].startsWith("Warning: "))) out(...a);
    };
    console.log = quiet(log);
    console.warn = quiet(warn);
    try {
      const pdfjs: any = await import("pdfjs-dist/legacy/build/pdf.mjs");
      // @ts-expect-error the worker module has no type declarations
      (globalThis as { pdfjsWorker?: unknown }).pdfjsWorker = await import("pdfjs-dist/legacy/build/pdf.worker.mjs");
      return { pdfjs, Data: binaryData() };
    } finally {
      console.log = log;
      console.warn = warn;
    }
  })();
  loaded.catch(() => { loaded = null; });
  return loaded;
}

let dataRoot: string | null = null;
let defaultRoot: string | undefined;

/**
 * The folder holding pdf.js's cmaps/, standard_fonts/ and wasm/ folders. null (the default) means
 * the `pdfjs-dist/` folder beside this module when there is one (the bundle), else the installed
 * pdfjs-dist package.
 */
export function setPdfjsDataRoot(root: string | null): void {
  dataRoot = root;
}

function root(): string {
  if (dataRoot) return dataRoot;
  if (defaultRoot === undefined) {
    let beside: string | null = null;
    try {
      beside = fileURLToPath(new URL("./pdfjs-dist/", import.meta.url));
    } catch {
      beside = null;
    }
    defaultRoot = beside && fs.existsSync(path.join(beside, "cmaps"))
      ? beside
      : path.dirname(createRequire(import.meta.url).resolve("pdfjs-dist/package.json"));
  }
  return defaultRoot;
}

const DATA_DIRS: Record<string, string> = { cMapUrl: "cmaps", standardFontDataUrl: "standard_fonts", wasmUrl: "wasm" };

/** pdf.js's binary-data reader, reading each file from the data root; the URLs it is given are only names. */
function binaryData(): unknown {
  return class {
    constructor(_options: unknown) { /* the data files are found by name, not URL */ }
    async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
      const dir = DATA_DIRS[kind];
      if (!dir) throw new Error(`Not implemented: ${kind}`);
      try {
        return new Uint8Array(fs.readFileSync(path.join(root(), dir, filename)));
      } catch {
        throw new Error(`Unable to load ${kind === "cMapUrl" ? "CMap" : kind === "wasmUrl" ? "wasm" : "font"} data at: ${dir}/${filename}`);
      }
    }
  };
}

/**
 * The text of the first `maxPages` pages: each page's text items in content order, a line break
 * after an item that ends a line (pdf.js's hasEOL). pdf.js has already put a space between items
 * where the gap between them is wide enough to be one. Unlike pypdf it drops a space glyph at the
 * end of a line, so a real hyphen that a typesetter followed by a space there ("clinician- " /
 * "patient") is joined like a soft one by pdfText; it splits fewer words at kerning gaps and puts
 * no space before superscript citation numbers.
 */
export async function pdfPageTexts(data: Uint8Array, maxPages: number): Promise<string[]> {
  const { pdfjs, Data } = await pdfjsLib();
  // pdf.js may detach the buffer it is given; it gets a copy.
  const task = pdfjs.getDocument({
    data: new Uint8Array(data), BinaryDataFactory: Data, cMapUrl: "cmaps/", cMapPacked: true,
    standardFontDataUrl: "standard_fonts/", wasmUrl: "wasm/", useSystemFonts: false, disableFontFace: true,
    isEvalSupported: false, isOffscreenCanvasSupported: false, isImageDecoderSupported: false,
    useWorkerFetch: false, stopAtErrors: false, verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const texts: string[] = [];
    for (let n = 1; n <= Math.min(doc.numPages, maxPages); n++) {
      const page = await doc.getPage(n);
      // Ligatures stay as the file maps them ("ﬁ"), as pypdf leaves them.
      const content = await page.getTextContent({ disableNormalization: true });
      let raw = "";
      for (const item of content.items as any[]) {
        if (typeof item.str !== "string") continue; // marked-content boundaries
        raw += item.str;
        if (item.hasEOL) raw += "\n";
      }
      texts.push(raw);
      page.cleanup();
    }
    return texts;
  } finally {
    await task.destroy().catch(() => {});
  }
}
