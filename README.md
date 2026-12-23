# Hyperforce Migrator

Selective migration of **Anypoint control-plane configuration and CloudHub apps** from a US cloud org to a **Hyperforce region** org.
Read the overview (it includes the recommended migration sequence), connect both orgs, scan the US org, choose what to move, dry-run it, migrate, redeploy your CloudHub apps to CloudHub 2.0, then cut over app by app with automatic rollback.

## About this project

MuleSoft offers no tool to move an organization from one control plane to another. This utility fills that gap during the temporary period in which an organization runs on both: it reads a **source** org (the US/EU cloud), and recreates its configuration and CloudHub apps in a **target** org (a Hyperforce region), through the public Anypoint Platform APIs.

- **Read-only scan, then your choice.** Nothing is written until you select items and start a run.
- **Every write has a dry run.** A dry run shows what would be created, and saves nothing.
- **Safe to repeat.** Items that already exist in the target are left alone (matched by name), dependencies are created first, and an ID map (old ID to new ID) makes a stopped run resumable.
- **Secrets stay in server memory.** They are never written to disk, logs, reports or scripts, and a newly created secret is shown once.
- **A demo mode** simulates both orgs and enforces the platform rules learned from real runs, so you can walk the whole flow without credentials.

> **Independent, unofficial project.** It is not affiliated with, endorsed by or supported by any software vendor, and it is provided as is, with no warranty. Endpoint shapes follow the documented Platform APIs but have not all been validated against every region: see [Known limitations and open issues](#known-limitations-and-open-issues), and rehearse in a sandbox before a real run.

### Contents

[Requirements](#requirements) · [Run it](#run-it) · [Signing in](#signing-in) · [What is automated and what is manual](#what-is-automated-and-what-is-manual) · [Redeploy details](#redeploy-details) · [Validate before the first real run](#validate-before-the-first-real-run) · [Configuration reference](#configuration-reference) · [Project layout](#project-layout) · [How it works](#how-it-works) · [Security model](#security-model) · [Known limitations and open issues](#known-limitations-and-open-issues) · [Development](#development) · [Contributing](#contributing) · [License](#license)

## Requirements

- **Node.js 26.x** (`engines` pins it; it is what the tests run on). `.nvmrc` is provided: `nvm use`.
- npm 10 or newer.
- A modern browser. The page was checked in jsdom; do a visual pass in your own browser.
- For a real run: a **Connected App** in each org (see [Signing in](#signing-in)), and one named migration admin account (an Organization Administrator) on each side.
- No credentials are needed for demo mode.

## Run it

```bash
npm install
npm start            # http://127.0.0.1:3000   (Node 26 is what the tests run on; npm warns on another major)
```

1. **Overview:** what the utility does, the **recommended migration sequence** (15 steps plus the work to start in week one), automated vs. manual at a glance, **recommendations** for automating the rest with infrastructure as code, CI/CD and integrations, the capability matrix, and the limitations to plan for. **How to use** (next to it in the sidebar) shows the README sections on signing in, creating the Connected App (with this server's exact redirect URIs) and the redeploy mapping.
2. **Try it first:** click **Try it with demo orgs** (or the Demo mode switch). Simulated orgs let you walk the whole flow without credentials.
3. **Connect:** connect the source org first, scan it, and only then connect the Hyperforce region org (the scan needs only the source). For each side, the control plane from the list and **Sign in with Anypoint** as one named migration admin (see [Signing in](#signing-in)). The utility then shows who signed in, their root org, roles and the scopes granted, and loads the business groups and environments. For headless or CI runs, switch a side to a **service credential**. **Check permissions** shows, read-only, what each credential may do.
4. **Scan** the US org. The scan report shows, per capability, what was found and what couldn't be read.
5. **Select** items, **dry run**, review, then **migrate**. The run screen animates every item from the US cloud org to the Hyperforce region org, colour-coded by result.
6. **Redeploy apps:** CloudHub 1.0 and 2.0 Mule 4 apps are planned for CloudHub 2.0 in the target. Pick a target (bulk or per app), enter secure property values, upload jars that were never published to Exchange, dry run, then redeploy. Or **export the same plan as an Anypoint CLI v4 script** (see `docs/sample-redeploy.sh`).
7. **Credentials:** new Connected App secrets, registration tokens and Runtime Fabric activation data appear on the run screen. Each can be revealed once, then it is wiped.
8. **Runtime kits:** one script with a section per Hybrid server, Runtime Fabric and gateway (`docs/sample-runtime-kits.sh`). Tokens are referenced as variables.
9. **Cutover:** tick the four pre-cutover checks, select apps, and cut over. The page shows the live state of each US app and each Hyperforce app. **Verify and switch** (the default) stops the US app of every selected app whose Hyperforce app is Running and leaves the others alone: you start the Hyperforce apps, by hand or from CI/CD, and run it again for the rest. **Start the Hyperforce apps for me** stops the US app, starts the Hyperforce app and waits up to a time you set. A slow start is never rolled back: only an app the platform reports Failed is. Rollback is one click.
10. Download the **report (CSV)**, **ID map (JSON)**, **inventory (JSON)**, **CLI script** and **runtime kits**.

Behind a corporate proxy: `HTTPS_PROXY=http://proxy:8080 npm start` (`NO_PROXY` is honoured). If the proxy inspects TLS, add its CA with `NODE_EXTRA_CA_CERTS=/path/to/corp-ca.pem`.

Optional prefill via environment variables: `SRC_BASE_URL SRC_ORG_ID SRC_CLIENT_ID SRC_CLIENT_SECRET SRC_MQ_REGION`
and `DST_BASE_URL DST_ORG_ID DST_CLIENT_ID DST_CLIENT_SECRET DST_MQ_REGION DST_OWNER_ID`.
The Connected App that acts on behalf of a user (see below): `SRC_USER_CLIENT_ID SRC_USER_CLIENT_SECRET DST_USER_CLIENT_ID DST_USER_CLIENT_SECRET`. A side with `*_CLIENT_ID` and `*_CLIENT_SECRET` set and no `*_USER_CLIENT_ID` starts in service credential mode.
`MOCK_LATENCY_MS` (default 45) sets the simulated API latency in demo mode; `0` makes demo runs instant.

## Signing in

Each side (the US cloud org and the Hyperforce region org) is connected in one of two ways:

| Mode | What it is | Use it for |
|---|---|---|
| **Sign in with Anypoint** (default) | A Connected App that **acts on behalf of a user**, with the authorization code flow, PKCE and `state`. The signed-in user is the only credential, for every call. | Interactive runs: the scan, the migration, redeploy and cutover all run as one named migration admin |
| **Service credential** | A client-credentials Connected App | Headless or CI runs. Some Access Management steps are refused to any Connected App (Connected App create, entitlements; PR-020), so in this mode they are `skipped` with "Needs an admin session for …: sign in on the Connect page" unless you also use the optional admin sign-in |

**What a user-mode run may do** is the overlap of the Connected App's scopes and the signed-in user's roles. Use one named migration admin account: an Organization Administrator of the org, not a personal account, ideally with no other use. A user who is not an organization administrator can't set business group entitlements, and does not reach business groups and environments created during the run until they are given roles there. The run pauses and names the roles to ask for.

**Each control plane needs its own account and its own Connected App.** Create them in the US cloud org and again in the Hyperforce region org.

### The control plane URL
Each side has a list to choose from: the source is preset to the US cloud (the EU cloud is in the list), and for the Hyperforce region you pick yours; the URL is filled in for you. If your region or control plane is not in the list, choose **Other / custom URL** and type its https address (your MuleSoft account team can confirm it). The root organization ID is optional: left empty, it is taken from the user who signs in; if you enter it, the user must belong to it.

### Create the Connected App that acts on behalf of a user (in each org)
1. Access Management › Connected Apps › Create app. Choose **App acts on behalf of a user**.
2. Grant types: **Authorization Code** and **Refresh Token**.
3. Redirect URI: register one address on each org's app, written exactly as shown (same scheme, host, port and path, no trailing slash). With the default port (3000): `http://127.0.0.1:3000/oauth/callback/source` on the US cloud org's app, and `http://127.0.0.1:3000/oauth/callback/target` on the Hyperforce region org's app. If you start the app on another port (for example `PORT=3100 npm start`), use that port in both. The How to use page of a running app lists the two exact addresses.
4. Scopes: the utility requests `full profile` by default, the pair that worked against a real org: `full` is the signed-in user's permissions and `profile` lets the utility see who signed in. What the run may do is the overlap of the app's scopes and the user's roles. `offline_access` is what returns a refresh token (documented): without it the session ends when the access token expires (60 minutes by default) and a long run stops to ask you to sign in again, and the Connect page says so. Add `offline_access` to the app and to the Scopes field if your app allows it. An admin may need to approve scopes added later.

**If the sign-in works but the organization can't be loaded (a 401 or 403 right after signing in):** the token is valid but carries no permission scopes (`offline_access` alone grants none). Open **Token details** in the sign-in panel: it shows the scopes requested, the scopes the control plane reported (many report none), whether the token is a JWT with a scope claim, and the fields of the token response. Then put the scopes your Connected App has (Access Management › Connected Apps › your app › Scopes) into the Scopes field, space-separated, and sign in again. The token itself is never shown.

If the control plane issues the token but refuses it on `/accounts/api/me` (usually a missing `profile`-type scope), the sign-in still goes ahead when the root organization ID is set; the Connect page then says the user could not be identified and lists the scopes the token has.
5. Copy the client ID and secret into the sign-in panel on the Connect page and choose **Sign in with Anypoint**. A window opens on the control plane; sign in as the migration admin.

**Why a Connected App at all?** The login and the consent happen in the pop-up window, on the Anypoint page: you enter your Anypoint credentials there, never in this utility. But every OAuth sign-in has to say which application is asking, and MuleSoft offers no shared application for third-party tools, so the one-time Connected App (client ID, and secret) is unavoidable. You can set them once with `SRC_USER_CLIENT_ID` / `SRC_USER_CLIENT_SECRET` (and `DST_`) instead of typing them. With PKCE on, the secret can be left empty to try a public-client flow; the control plane decides whether it accepts that.

If the window comes back with an error, the page says what the control plane returned (an error, a missing `state`, or nothing at all) and which redirect URI to check.

The code is exchanged on the server and the tokens stay in server memory. The token refreshes itself before it expires and once if the platform answers 401. If it can't be refreshed, a running migration pauses with "sign in again" and carries on, retrying the item, once you have signed in on the Connect page.

**Other ways to sign in** (under "Other ways" in the same panel):
- **Paste an access token:** short-lived and not refreshed. When it expires, the run pauses with "sign in again".
- **Username and password:** off by default. Turn it on only for a dedicated, MFA-exempt migration account. The UI warns about this. The password is used once to get a token, then discarded. Accounts with MFA can't sign in this way.

**Checks on every sign-in:**
- The user is read from `/accounts/api/me` and shown with the root org, roles and granted scopes.
- The utility checks that the user belongs to the configured root org.
- It warns if the user isn't an Organization Administrator.
- It then loads the business group hierarchy and the environments, as the scan does.

**Signing out** disconnects the side. Switching a side between the two modes disconnects it too; switching back to user mode only needs **Refresh connection**, because the sign-in is kept.

**Check permissions** (read-only, every check is a GET) shows what each credential may do, per capability, business group and environment. With a user sign-in it shows the effective permissions. In service mode it shows the Connected App and the admin sign-in side by side.

### Service credential mode
Create a client-credentials Connected App with the scopes in the note on the Connect page, switch the side to **Service credential** and enter its client ID and secret. The optional **Admin sign-in** under it is the same sign-in as above, used only for the steps a Connected App can't do.

## What is automated and what is manual

The full matrix lives in `lib/capabilities.js` and is rendered on the overview page.

**The utility does**
- Business groups (their **entitlements**, meaning vCore and static IP allocations and sub-group and environment permissions, are listed for an org admin to set: only an admin of the parent can set them, not a Connected App), environments
- Teams with **roles** (matched by role name, scopes remapped), **members** (matched by username, then email) and **federation group mappings** (when the same IdP exists in the target)
- **Connected Apps** with the same grant types and remapped scopes, created with the admin session; new secrets held in memory to reveal once. The utility's own Connected Apps are skipped
- **Users**, invited with the admin session **into the teams they were in**: their memberships are mapped to the new team IDs, keeping member or maintainer, so users are migrated after teams. Invitations go to the root organization of the target, up to 25 users per call. A user already in the target is "already a member" and is added to the teams they lack. Emails are masked in the results and logs. An open invitation is reported as **pending acceptance** (not a failure); an expired one (they last 7 days) is sent again on a re-run; once a user has joined, a re-run adds their team memberships
- **Legacy role groups**, recreated by name with the admin session (roles matched by name, scopes remapped, additive). Direct user role assignments and organization security settings are scanned and reported, with a recommendation to use teams
- **Secret groups**, created with the same names (material is loaded by you)
- Exchange assets of every type, republished with group IDs rewritten
- API Manager instances and their **policies**, at the exact asset version each uses:
  - Policies keep their order and disabled state. Configuration is read from `configurationData` or `configuration`; a policy returned without any is reported by name and not sent.
  - Into an instance that already exists only the **missing** policies are added: matched by asset and pointcut, never duplicated, never deleted. Policies only in the target are named and left alone.
  - Values the API returns masked (for example `********`) are applied as returned and listed as **re-enter in target**, by key name only.
  - A custom policy whose Exchange asset is missing in the target says "policy asset not found in the target Exchange" and names the asset to migrate first.
  - **Automated (environment-level) policies** are migrated too (experimental; their create body is not documented).
  - After a real run, a **Policy check** compares the policy count and names per API instance, source against target: in the activity log, on the Run page and in the report CSV. It never shows a configuration value
- **SLA tiers, client applications and contracts** (experimental; they need a signed-in user, see [Signing in](#signing-in)):
  - **SLA tiers** are created by name in each API instance before the contracts that use them.
  - **Client applications** keep their **client ID and secret** by default (a setting on the Select page: keep the same, or issue new ones). The credentials are read from the source only when an application is migrated, go straight to the target, and are never shown, stored or logged. New secrets are held in memory to reveal once.
  - **Client IDs must be unique across accounts**, so keeping them can be refused while the source application still exists during the dual-run. By default that is reported with the platform's reason; tick "If the same credentials are refused, create it with new ones" to fall back. The result and the report say which applications kept their credentials.
  - **Contracts** are created on the API Manager side. An approved contract is created and approved (if its tier needs approval); a pending one stays pending; revoked, rejected and API Group contracts are reported, not copied.
  - After a real run, a **Client applications** table (and a section in the report CSV) shows per application whether its credentials were preserved, new or existing, and how many contracts were created, approved, existing, pending, skipped or failed.
- Anypoint MQ queues, FIFO and dead-letter queues, exchanges and bindings
- **Runtime Fabric** instances created in the target (activation data held in memory) and **registration kits** for Hybrid servers (with a target token) and self-managed gateways
- CloudHub 1.0 and 2.0 Mule 4 apps redeployed to CloudHub 2.0, plus a CLI script of the same plan
- **Cutover** per app from the live state of both apps (verify and switch, or start and wait), with an explicit rollback
- The ID map (old → new IDs), CSV report, dry runs and safe re-runs

**You do**
- Registering the new org with your IdP, client providers, putting new Connected App secrets into CI/CD; users accepting their invitations
- Organization security settings (MFA policy, session timeout, IP allowlist): no documented API sets them
- Salesforce connections and trusted organizations: no API; listed on the Cutover page with who has to do each
- Secret values: keystores, truststores, certificates and secure application properties
- Private Space networking, DNS and downstream allowlists
- Running the registration kits on hosts and clusters; gateway registration tokens
- API alerts; API Group and revoked contracts; new credentials for the consumers of any client application that could not keep its client ID and secret
- Object Store data, in-flight MQ messages, watermark re-baselining
- Monitoring dashboards, alerts and log forwarding
- Agent Fabric, IDP document actions, Partner Manager, Experience Hub
- Testing, switching DNS or consumers at cutover, decommissioning the US org

The overview's **Recommendations** table lists how to automate most of the "You do" list outside the utility.

## Redeploy details

| CloudHub 1.0 / 2.0 | CloudHub 2.0 in the target |
|---|---|
| Worker count / replicas | Replicas |
| Worker size / vCores | Replica size (next size up: 0.1, 0.2, 0.5, 1 … 4) |
| Mule version | Runtime version (editable; confirm it is offered in your region) |
| Region / target | Private Space or shared space you choose (bulk or per app) |
| Plain properties | Copied; API instance IDs replaced with the new IDs from the ID map |
| Secure properties, `anypoint.platform.client_id/secret` | Values entered by you, held in server memory only |
| Object Store v2 | Kept |
| Jar | From the source Exchange (CloudHub 2.0 apps, or CloudHub 1.0 apps whose jar name matches an Exchange asset), or uploaded by you |

Apps that already exist in the target environment are left unchanged. Mule 3 apps are skipped.

## Validate before the first real run

Endpoint shapes follow the documented Platform APIs but could not be tested against every Hyperforce region. In a **sandbox**, check:

1. The control plane URL for your region, and that `/accounts/api/v2/oauth2/token` works with your Connected App.
1. Sign in with Anypoint: that the authorize page accepts the `http://127.0.0.1` redirect URI and PKCE, that the code exchange and the refresh work (form-encoded, with the admin app secret), that `offline_access` returns a refresh token, and what `/accounts/api/me` returns for an organization administrator (`lib/auth/oauth.js` `parseMe`).
2. The **Exchange Maven host** (Advanced settings). The default is `maven.<control plane host>`.
3. API Manager create-instance body for your deployment types (HY / CH2 / RTF / Omni). See `lib/adapters.js → apiInstance`.
4. Exchange publishing (`lib/exchange.js`): one asset of each type you use, especially custom policies and templates.
5. The CloudHub 2.0 deployment body and the runtime version format your region expects (`lib/redeploy.js → redeployOne`), the deployment targets endpoint, and the CloudHub 1.0 application detail fields (properties, file name).
6. Access Management: team `roles`, `members` and `groupmappings` endpoints, the role catalogue (`/organizations/{org}/roles`), and the entitlement fields accepted when creating a business group (`lib/adapters.js → syncTeamAccess, sourceEntitlements`).
7. Connected Apps: create and `scopes` endpoints and the scope names your org uses.
8. Secret group creation, the Hybrid `registrationToken` endpoint and Runtime Fabric creation (`activationData` in the response).
9. Cutover: CloudHub 1.0 `status` start/stop and CloudHub 2.0 `PATCH` of `desiredState` (`lib/cutover.js`).
10. Anypoint MQ region IDs in the target, and that MQ is enabled there.
11. Business-group creation entitlement fields in your org.
12. Users and role groups (`lib/adapters.js → user, roleGroup`): the invites list and create bodies and their statuses (`/accounts/api/organizations/{org}/invites`), whether a team can be given with an invitation, the role group endpoints and whether role names come back with the roles, `/users/{id}/rolegroups`, and which fields the organization record returns for MFA and session timeout (`ORG_SETTINGS`).
13. Policies (`lib/adapters.js → applyPolicies, fixOrder, automatedPolicy`): that `PATCH …/policies/{id}` with `{ order }` sets the order, that `POST …/xapi/v1/…/policies/{id}/disable` disables a policy, the exact error for a policy POST with an empty `configurationData` (the next real run should settle PR-025), whether the read returns `configuration` or `configurationData`, and the automated policy create body and whether `ruleOfApplication.environmentId` is one ID or a list.
14. SLA tiers, client applications and contracts (`lib/adapters.js → slaTier, clientApp, contract`): the tier and contract list and create bodies; how a contract list says which API a contract is for; that `POST /exchange/api/v1/organizations/{org}/applications` accepts `clientId` and `clientSecret` and what it answers when the client ID is taken (400 or 409); that a user can read the credentials with `targetAdminSite=true`; the `apiVersionId` of a tier; and that approving a pending contract works. The Exchange-side contract body from the brief was not found in the documentation and is not used.
15. The read-only collectors added for the report: identity providers, client providers, Connected Apps, Secrets Manager groups, self-managed gateways and Runtime Fabric. A collector that gets 403/404 shows as "Not available" in the scan report instead of failing the scan, so a wrong endpoint never looks like "nothing found".

## Extending

Each resource type is two functions in `lib/adapters.js`: a collector in `buildInventory` (tagged with its capability) and a migrator in `migrators`.
Add the type to `TYPES` and `CAP_OF`, then update the capability text in `lib/capabilities.js` so the overview stays accurate.
Next candidates (Route A): API contracts and client applications with credential delivery, SLA tiers and alerts, Object Store v2 copy, an Anypoint MQ bridge for in-flight messages, a source/target parity check, scripted decommissioning, and the Partner Manager v2 Partners API.

## Tests

```bash
npm test                  # backend in demo mode + sign-in + how-to page + UI (jsdom) + contract + golden tests
```

- **Contract tests** (`test/contract/`): one per platform rule learned from real runs. The old request must be rejected by the mock; the current code must be accepted.
- **Golden tests** (`test/golden/`): compare the generated CLI script and runtime kits with snapshots, and fail if any secret appears. Run `npm run golden:update` after an intended change.

## Configuration reference

Everything can be entered on the Connect page; environment variables only prefill it. A local copy reads these:

| Variable | Effect |
|---|---|
| `PORT`, `HOST` | Port (default 3000) and bind address (default `127.0.0.1`). A local copy refuses another address unless `HM_ALLOW_REMOTE_LOCAL=1`, because it has no login. |
| `SRC_*`, `DST_*` | Prefill each side: `BASE_URL`, `ORG_ID`, `CLIENT_ID`, `CLIENT_SECRET`, `MQ_REGION`, and `DST_OWNER_ID`. `SRC_USER_*` and `DST_USER_*` prefill the Connected App that signs a user in. |
| `HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS` | Corporate proxy and its CA. TLS is always verified; the app refuses real calls while `NODE_TLS_REJECT_UNAUTHORIZED=0`. |
| `HM_REQUEST_TIMEOUT_MS`, `HM_UPLOAD_TIMEOUT_MS`, `HM_NET_PROBE_MS`, `HM_NET_OFFLINE_MS`, `HM_STALL_MS` | How long a call may take before it counts as lost (60 s; 5 min for a file), how often a paused run checks the org (15 s), how long a run may stay offline before it stops itself (30 min), and how long it may do nothing before the watchdog stops it (15 min). |
| `MOCK_LATENCY_MS` | Simulated latency in demo mode (default 45; `0` is instant). |
| `MOCK_*` | Switches that make the demo orgs misbehave on purpose (a failing start, a slow start, denied secrets…), used by the tests. |

The only file a local copy writes is under `data/` (the ID map); it holds no secret.

## Project layout

```
server.js                 Express app and every /api/* route
lib/
  adapters.js             core: collectors (the scan) and migrators (one per resource type)
  engine.js               plan, dependency order, dry run, the ID map store, failure text
  client.js, wire.js      the Anypoint HTTP client, deadlines, retries, cancel
  connection.js, jobctx.js  lost-connection handling: pause, check, continue by itself
  cutover.js, redeploy.js CloudHub 1.0/2.0 to CloudHub 2.0, and the switch from US to target
  exchange.js             Exchange asset publishing
  auth/                   Sign in with Anypoint (authorization code + PKCE), sessions, redaction
  credentials.js          the reveal-once secret store (memory only)
  kits.js                 runtime registration kits
  capabilities.js         what is automated (the Overview page reads it)
  regions.js              the one list of control planes and regions
  mock.js                 the demo orgs, with the platform's real rules
public/                   the page: index.html, app.js, mirror.js, styles.css
test/                     smoke, auth, UI (jsdom), contract and golden tests
docs/                     sample scripts, the glossary and the migration summary
data/                     what a local copy writes at run time (git-ignored)
```

## How it works

- **Flow:** Overview, Connect, Scan, Select, Run, Redeploy apps, Cutover. Connect the source first and scan it; connect the Hyperforce region org afterwards.
- **Inventory, then plan.** The scan builds an inventory of typed items (business groups, environments, teams, Exchange assets, API instances, policies, MQ, secret groups, client applications…). A plan adds the parents of what you select and orders everything so parents come first. The dependants of a failed item are `skipped`, not attempted.
- **Migrators are idempotent.** Each looks the item up by name in the target first (`exists`), so a re-run adds only what is missing. Access sync is additive and never removes anything.
- **Two sign-in modes.** *Sign in with Anypoint* acts on behalf of one named user (authorization code flow with PKCE and `state`); *service credential* uses a client-credentials Connected App for headless runs, with an optional admin sign-in for the few operations the platform refuses to a Connected App.
- **A lost connection pauses a run,** it does not fail it. The run checks the org every 15 seconds, continues by itself with the same item, and stops by itself after 30 minutes offline.
- **Cutover decides from the live state of both apps.** The default verifies that the Hyperforce app is Running and then stops the US app; it never starts an app and never rolls back on its own. Start-and-wait is an option, and a slow start is never treated as a failure.
- **Demo mode** routes every call to `lib/mock.js`, which enforces the same rules the real platform did in earlier runs, so the tests can reproduce a real error without a real org.

## Security model

- Client secrets, tokens, new secrets and registration tokens live **in server memory only**. They are never written to disk, logs, reports, the ID map, generated scripts or the browser. A new secret is revealed once and then wiped. Generated scripts refer to secrets as `${ENV_VAR}`.
- The scan only reads. Every write supports a dry run.
- Client applications keep their credentials by default: they are read from the source when an application is migrated, sent straight to the target and never kept. Reports show only whether they were preserved.
- Errors and logs go through a redactor that removes tokens and every secret the app has seen.
- The page has no inline event handlers.
- The app listens on `127.0.0.1` only. Do not expose a local copy to a network: it has no login.
- Tests never call a real org, and assert that no secret reaches any result, log, report or kit.

Details and the threat model are in [`SECURITY.md`](SECURITY.md). To report a vulnerability, see the same file.

## Known limitations and open issues

**Plan for these before a real run:**

- **Endpoints not yet validated in a sandbox.** Many request shapes follow the documented Platform APIs but have not been confirmed against every Hyperforce region (see [Validate before the first real run](#validate-before-the-first-real-run)). Rehearse with a sandbox org first, and paste any error into an issue (with IDs and names replaced).
- **A few platform behaviours are hypotheses** built from error text: how Exchange names asset files and agent assets, how an Anypoint MQ exchange reports its identifier, and what a Runtime Fabric deployment reports in the target. They are marked as such in the code and should be confirmed by a real run.
- **Several things are manual by design:** secret values (keystores, certificates, secure properties), organization security settings, Salesforce connections, IdP registration, DNS, and Private Space networking. The Overview lists them with who does each.
- **Business groups are created without entitlements,** because a Connected App may not set them: an organization administrator does that step.
- **Only CloudHub apps are redeployed.** Hybrid and Runtime Fabric apps are listed, not moved. In-flight MQ messages and Object Store data are not copied.

**Open improvements:**

- The Select page chooses one business group at a time; choosing several at once is not built.
- The Redeploy page can filter by search text, runtime and status, but not by business group.
- The scan reports a warning, `Teams of <business group>: 405 Only allowed on master organizations`, for business groups that are not the root: a read the platform refuses outside the master organization. It is harmless to the migration, and the warning wording is still to be improved.
- The permission check on Connect probes reads only; a credential with view-only scopes can pass it and then be refused on every write.
- Run results are not kept between server restarts (a run can be resumed from the ID map, but the run history is gone).
- The "US cloud" and "US/EU cloud" wording is not yet uniform in the page.
- Terraform starters for Private Spaces, networks and DNS are wanted but not written.

## Development

```bash
git clone <your-fork-url> hyperforce-migrator
cd hyperforce-migrator
nvm use              # Node 26
npm ci
npm start            # demo mode needs no credentials
npm run lint         # ESLint
npm test             # the whole suite, in demo mode (about 40 seconds)
```

Continuous integration (`.github/workflows/ci.yml`) runs the lint and the tests on every push and pull request.

**Adding a resource type:** a collector in `buildInventory` and a migrator in `migrators` (both in `lib/adapters.js`), the type in `TYPES` and `CAP_OF`, mock routes in `lib/mock.js`, and the capability text in `lib/capabilities.js`. **Fixing a real-run error:** make `lib/mock.js` reproduce it first, add a contract test in `test/contract/` that shows the old request being refused and the current code accepted, then fix the code.

## Contributing

Issues and pull requests are welcome: see [`CONTRIBUTING.md`](CONTRIBUTING.md). Never paste real org IDs, business group names, tokens or secrets into an issue or a pull request: use placeholders such as `ORG_ID_SOURCE`, `BG_RETAIL` and `APP_1`.

## License

[MIT](LICENSE).

