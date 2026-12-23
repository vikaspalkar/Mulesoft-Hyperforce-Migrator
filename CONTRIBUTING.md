# Contributing

Thanks for helping. This tool moves real organizations, so changes are held to a few rules.

## Before you start

- Open an issue first for anything larger than a small fix, so we can agree on the approach.
- **Never put real data in an issue, a commit or a pull request:** no org IDs, business group or app names, tokens, client secrets or screenshots that show them. Use placeholders: `ORG_ID_SOURCE`, `ORG_ID_TARGET`, `BG_RETAIL`, `ENV_PROD`, `APP_1`, `USER_1`, `*.example.invalid`.
- Report a security problem privately (see `SECURITY.md`), not in a public issue.

## Set up

```bash
nvm use          # Node 26 (see .nvmrc)
npm ci
npm start        # demo mode: simulated orgs, no credentials
```

## Rules for changes

1. **Secrets stay in server memory.** Never write one to disk, a log, a report, a script or the browser. New secrets go to `ctx.credentials.add(...)`. Keep the "never contains secrets" assertions in the tests.
2. **Mock first.** For a new platform behaviour, make `lib/mock.js` enforce it, add a contract test in `test/contract/pr-NNN-*.test.js` where the old request is refused and the current code is accepted, then fix the code. Do not weaken a mock rule or an assertion to make a test pass.
3. **Migrators are dry-run aware, idempotent and dependency aware.** Access sync is additive only: it never removes.
4. **Say what is confirmed.** An endpoint that was not checked against a real org is an assumption: say so in the pull request.
5. **Update what the Overview shows** (`lib/capabilities.js`) when what is automated changes, and the UI test counts with it.
6. **Do not rename the README headings** that the in-app "How to use" page reads (`lib/howto.js`); `npm test` fails if you do.
7. Plain, sentence-case copy. In the page and docs, name a region only in `lib/regions.js`.

## Before you open a pull request

```bash
npm run lint
npm test
```

Both must pass. Describe what you changed, why, and how you checked it (demo mode, a test, or a sandbox run). The tests never call a real org, and neither should anything you add.
