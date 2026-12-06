---
"faucet-server": minor
---

The `faucet` CLI loads its `.env` files with ldenv 0.10 (was 0.7), so a `.env` names its extra files in `LDENV_EXTRA_FILES` (a dev stack's ports file, say) and a `${PORT_X}` reference from one of them expands to its value. Breaking for an env file written for ldenv 0.7: `ENV_EXTRA_FILES` is refused (renamed `LDENV_EXTRA_FILES`), so is `ENV_ROOT_FOLDER` (replaced by `LDENV_OVERRIDE_FOLDER` or `LDENV_BASE_FOLDER`), `.root.env` and `MODE_ENV` are no longer read, `${X}` resolves to X's final value whichever file sets it, and a reference cycle is an error. An env file ldenv refuses stops the CLI with `faucet: <reason>`, the reason naming the file, exit 1. The process env still wins over every file, and `.env.default` still sits below `.env`.
