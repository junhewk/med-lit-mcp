# med-lit-mcp (deprecated shim)

The package formerly published as **med-lit-mcp** is now published as
**[evidence-review](https://www.npmjs.com/package/evidence-review)** (display name:
Evidence Review). This package is a thin compatibility shim so that existing
`npx med-lit-mcp …` commands and the `med-lit-mcp` / `med-lit-viewer` bin
links keep working: it prints a one-line deprecation notice for the commands a
person types and otherwise forwards every invocation to `evidence-review`.

Please install `evidence-review` instead:

```sh
npx -y evidence-review setup
```

Settings, keys, reviews and the background service are shared unchanged: the
rename moves the package name, not the data folders (`~/.config/med-lit-mcp`,
`~/.local/share/med-lit-mcp`, `~/med-lit`).

This shim is published from the same repository
(<https://github.com/junhewk/evidence-review>, folder `packages/med-lit-mcp-shim`)
and tracks the `evidence-review` version exactly.