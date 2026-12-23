# Real response shapes

Sanitised examples of what the Anypoint Platform APIs actually return. `test/contract/shapes.test.js` checks two things for each fixture:

- the fixture and `lib/mock.js` both have every field the code reads;
- for `exchange.json`, the mock emits exactly the fixture's keys.

Fields that the fixture has and the mock doesn't are printed as drift notes, not failures. Use them to keep the mock close to the real platform.

| Fixture | Real endpoint | What it pins down |
|---|---|---|
| `apim-policies.json` | `GET /apimanager/api/v1/organizations/{bg}/environments/{env}/apis/{id}/policies` | The body is `{ total, policies: [...] }`, not an array (PR-007). Each policy keeps its asset coordinates under `template` (seen in the 2026-11-09 cross-org run; other keys assumed) |
| `apim-api-instance.json` | `GET /apimanager/api/v1/organizations/{bg}/environments/{env}/apis/{id}` | Instance detail with a full `endpoint` object, including `proxyUri` (PR-011) |
| `exchange-json-with-organizationId.json` | `exchange.json` inside a Design Center OAS package | Packages carry `organizationId` as well as `groupId` (PR-010) |

## Adding a fixture from a real run

1. Capture the response body from a run you made yourself through the app.
2. **Sanitise before saving.** Replace every org, business group and environment ID, every name, host, client ID and user with placeholders such as `ORG_ID_SOURCE`, `BG_RETAIL_ID`, `ENV_PROD_ID`, `API_INSTANCE_LABEL`, or `*.example.invalid` hosts. Drop secrets and tokens entirely; don't mask them. Trim long arrays to one or two representative items.
3. Keep every **key**: the key structure is what the test compares. Values only need the right type.
4. Name the file `<area>-<thing>.json`, add a row to the table above, and add a check to `test/contract/shapes.test.js` listing the fields the code reads.
5. If the mock lacks a field the code needs, update `lib/mock.js` first. The test should fail before the mock change and pass after it.

Check by hand that a fixture holds no real name or ID. Review the diff before committing.
