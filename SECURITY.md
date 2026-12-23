# Security

Hyperforce Migrator handles credentials for two Anypoint orgs, and it creates new secrets in the target: Connected App secrets, registration tokens and Runtime Fabric activation data. This file covers how those are protected.

## The rule: secrets live in memory only, and are revealed once

- Credentials, secure property values, new secrets, tokens and jars are held **in server memory only**.
- They are never written to disk, logs, reports, kits, scripts or the ID map (`data/idmap.json`), and never returned to the browser. The one exception is `POST /api/credentials/:id/reveal`, which returns a value once and then wipes it (`lib/credentials.js`).
- Generated scripts and runtime kits reference secrets as `${ENV_VAR}`.
- `test/smoke.js` asserts this: kits, plans and the CLI script never contain secret values, and a credential can be revealed only once. Do not remove those assertions.

## Threat model

| Asset | Threat | Controls |
|---|---|---|
| Source and target Connected App secrets | Written to disk, logs or the browser by the app | Memory-only store; smoke assertions; secrets come only from the Connect page or `SRC_*` / `DST_*` env vars |
| New secrets, tokens, activation data | Leaked through reports, kits, scripts or a second reveal | Credential store with a single reveal; `${ENV_VAR}` references; smoke assertions |
| Real org IDs, business group and customer names | Committed to the repository, or pasted into an issue, a fixture or a screenshot | `.gitignore`; placeholders such as `ORG_ID_SOURCE`, `BG_RETAIL`, `ENV_PROD`; `CONTRIBUTING.md` |
| The sign-in | A stolen or leaked token | Authorization code flow with PKCE and `state`; tokens kept in server memory, refreshed there, never sent to the page; a redactor removes tokens and secrets from every message |
| The network | A man in the middle | TLS is always verified; the app refuses real calls while `NODE_TLS_REJECT_UNAUTHORIZED=0` |

**This app binds to 127.0.0.1 and has no login,** so it is for one person on their own computer. It refuses to start on another address unless you set `HM_ALLOW_REMOTE_LOCAL=1`. Do not expose it to a network.

- The scan only reads. Every write supports a dry run.
- Client application credentials are read from the source when an application is migrated, sent straight to the target and never kept.
- The page has no inline event handlers and no `eval`.
- Tests never call a real org.

## If a secret leaks

1. Rotate it now: regenerate the Connected App secret in Access Management, or reset the registration token in Runtime Manager.
2. If it was committed, rewrite the history before pushing, or treat the remote as exposed. Rotation is still required.
3. Add a test case if a check should have caught it.

## Reporting a security issue

Please report security issues privately: use this repository's **Security** tab ("Report a vulnerability"), or contact the maintainer directly. Don't put the details, or any real secret, org ID or customer name, in a public issue. Include what you saw, where (file and line, or the screen), and how to reproduce it in demo mode if you can.
