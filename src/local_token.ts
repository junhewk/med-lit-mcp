import fs from "node:fs";
import path from "node:path";
import { ValueError } from "./compat/py.ts";
import { configDir } from "./keys.ts";
import { protect } from "./platforms.ts";

export const SHUTDOWN_GRACE_MS = 10_000;
/** Installations from before the port was recorded in work-service.json used this fixed port. */
export const PORT = 47853;
/** Ports a new installation binds, the first free one winning. */
export const NEW_PORTS = [17853, 18853, 19853, 27853];
/** Every port med-lit may listen on, including the legacy one. */
export const KNOWN_PORTS = [...NEW_PORTS, PORT];
export const endpoint = (port: number) => "http://127.0.0.1:" + port + "/mcp";
export const tokenPath = () => path.join(configDir(), "http.token");

export function readToken(): string | null {
  const file = tokenPath();
  if (!fs.existsSync(file)) return null;
  if (!fs.lstatSync(file).isFile()) throw new ValueError("Expected a regular med-lit token file.");
  protect(file);
  const token = fs.readFileSync(file, "utf8").trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new ValueError("Invalid med-lit access token file.");
  return token;
}

export const instancePath = () => path.join(configDir(), "work-instance");
