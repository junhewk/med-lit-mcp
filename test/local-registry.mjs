// A one-package npm registry for testing an unpublished release exactly as users will run it:
// `npx -y med-lit-mcp ...` resolves med-lit-mcp from the packed tarball; every other package is
// redirected to registry.npmjs.org. Usage: node test/local-registry.mjs <tarball> [port], then put
// `registry=http://127.0.0.1:<port>/` in the .npmrc of a temporary HOME (never your own).
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import { gunzipSync } from "node:zlib";

const [tarball, portArg] = process.argv.slice(2);
const port = Number(portArg ?? 4873);
const bytes = fs.readFileSync(tarball);

// package/package.json from the tarball (ustar: 512-byte headers, name at 0, size in octal at 124).
const tar = gunzipSync(bytes);
let manifest = null;
for (let offset = 0; offset + 512 <= tar.length && !manifest;) {
  const name = tar.subarray(offset, offset + 100).toString("utf8").replace(/\0.*$/s, "");
  const size = parseInt(tar.subarray(offset + 124, offset + 136).toString("utf8").replace(/\0.*$/s, "").trim() || "0", 8);
  if (name === "package/package.json") manifest = JSON.parse(tar.subarray(offset + 512, offset + 512 + size).toString("utf8"));
  offset += 512 + Math.ceil(size / 512) * 512;
}
if (!manifest) throw new Error("no package/package.json in the tarball");

const base = `http://127.0.0.1:${port}`;
const file = `${manifest.name}-${manifest.version}.tgz`;
const packument = {
  name: manifest.name,
  "dist-tags": { latest: manifest.version },
  versions: {
    [manifest.version]: {
      ...manifest,
      _id: `${manifest.name}@${manifest.version}`,
      dist: {
        tarball: `${base}/${manifest.name}/-/${file}`,
        shasum: createHash("sha1").update(bytes).digest("hex"),
        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      },
    },
  },
};

http.createServer((request, response) => {
  const url = decodeURIComponent(request.url ?? "/");
  console.log(new Date().toISOString(), request.method, url);
  if (url === `/${manifest.name}`) {
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify(packument));
  } else if (url === `/${manifest.name}/-/${file}`) {
    response.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length });
    response.end(bytes);
  } else {
    response.writeHead(302, { location: `https://registry.npmjs.org${request.url}` });
    response.end();
  }
}).listen(port, "127.0.0.1", () => console.log(`serving ${manifest.name}@${manifest.version} at ${base}/`));
