/** pathlib behaviour the port needs: Path.resolve() (symlinks resolved as far as the path exists) and glob. */
import fs from "node:fs";
import path from "node:path";

/** Path(p).resolve(): absolute, with symlinks resolved for the part of the path that exists. */
export function resolvePath(p: string): string {
  let current = path.resolve(p);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = fs.realpathSync.native(current);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(p);
      rest.push(path.basename(current));
      current = parent;
    }
  }
}

/** Path.is_file() */
export const isFile = (p: string): boolean => { try { return fs.statSync(p).isFile(); } catch { return false; } };
/** Path.is_dir() */
export const isDir = (p: string): boolean => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
/** Path.exists() */
export const exists = (p: string): boolean => { try { fs.statSync(p); return true; } catch { return false; } };

/** dir.glob("*" + "/" + name): files called `name` one folder down, in directory order. */
export function globChildFiles(dir: string, name: string): string[] {
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  const out: string[] = [];
  for (const entry of entries) {
    const candidate = path.join(dir, entry.name, name);
    if (exists(candidate)) out.push(candidate);
  }
  return out;
}

/** Path.read_text(encoding="utf-8") */
export const readText = (p: string): string => fs.readFileSync(p, "utf8");
