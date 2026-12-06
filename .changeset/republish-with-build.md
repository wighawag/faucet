---
"faucet-server": patch
---

0.4.0 was published without its build (no `dist/`, no `static/`), so its `faucet` bin could not start. 0.4.1 is the same code, built. The package's `prepublishOnly` now refuses to publish when `dist/cli.js` or `static/index.html` is missing.
