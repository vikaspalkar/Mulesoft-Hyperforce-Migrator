# Migration SOP summary

This summary is derived from `SEQUENCE` in `lib/capabilities.js` (the source of truth for the overview page) and the SOP concepts recorded in the original handoff notes. The full migration SOP and the customer readiness playbook are separate deliverables kept outside this repo. If they disagree with this file, the SOP wins; update `capabilities.js` first, then this file.

## Two routes of work
- **Part 1: control plane only.** Move the configuration (org structure, identity, Exchange, API Manager, MQ, secrets). Customer-managed runtimes (Hybrid servers, Runtime Fabric, self-managed gateways) stay where they are and are re-registered to the target with kits.
- **Part 2: control plane and runtime.** Part 1, plus moving apps: CloudHub 1.0/2.0 → CloudHub 2.0 in the Hyperforce region (the Redeploy step); Hybrid and RTF re-registration.

## Principles
1. **Non-production first.** Run the whole sequence for non-prod environments, then for production.
2. **API Manager before apps.** Each app needs the new `api.id` of its API instance, which the redeploy takes from the ID map.
3. **Deploy stopped, start at cutover.** Target apps are created stopped and started one wave at a time at cutover (ADR-003).
4. **Dual-run.** The US cloud app keeps serving until its wave is cut over. A parallel run (both up) is only for apps that are safe to run twice.
5. **Additive, idempotent, dry run first.** Re-runs are safe; nothing in the target is removed (ADR-004).

## Start in week one, in parallel
- **Target org and entitlements:** MuleSoft provisions the org for the dual-org period. Confirm vCores, static IPs, Private Spaces and feature availability in the region.
- **Network change requests:** VPN or Transit Gateway, downstream IP allowlists, outbound access to the new control plane, DNS plans.
- **Certificates:** TLS and mutual TLS certificates for vanity domains, issued by the PKI team.
- **IdP change request:** register the new org as a service provider with its new entity ID and ACS URL.
- **Partner and consumer notice:** tell B2B partners and external API consumers about new endpoints and credentials.

## The sequence
| # | Step | Who | Where in the tool |
|---|---|---|---|
| 1 | Org structure: business groups with allocations, then environments | tool | Run |
| 2 | Identity and access: IdP federation; teams with roles, members and group mappings; Connected Apps | both | Run |
| 3 | Secrets and security: secret groups, then keystores, truststores and TLS contexts | both | Run |
| 4 | Networking: Private Spaces, VPN or Transit Gateway, static IPs, ingress TLS; test every backend | you | |
| 5 | Exchange: fragments, specs, custom policies, connectors, templates, app jars, rulesets | tool | Run |
| 6 | Gateways: register self-managed gateways with the kits; provision managed gateways | both | Run (kits) |
| 7 | API Manager: instances and policies; then contracts, client apps, SLA tiers and alerts | both | Run |
| 8 | Messaging: dead-letter queues, queues, exchanges and bindings; MQ client apps | tool | Run |
| 9 | Object Store: per app, start empty or export and import; reset watermarks | you | |
| 10 | Runtimes: register Hybrid servers and RTF with the kits; redeploy CloudHub apps, stopped | both | Run (kits), Redeploy |
| 11 | AI and B2B: Model Proxies, semantic services and wallets; IDP actions; Partner Manager | you | |
| 12 | Observability: alerts, dashboards and log forwarding to the SIEM | you | |
| 13 | Consumers: portals, new client credentials, API products | you | |
| 14 | Cutover per wave: start the target apps (by hand, CI/CD or the tool), stop the US apps whose target is Running, roll back only on request or a reported failure; switch DNS | both | Cutover |
| 15 | Decommission: export history, revoke credentials, close the US org with MuleSoft | you | |

## Cutover gate
The tool's Cutover button stays disabled until four manual checks are ticked:
- downstream allowlists include the target egress IPs;
- DNS or API consumers are ready to switch;
- source MQ queues are drained, or a bridge is ready;
- the business owner approved the wave.

Then, per app, the tool reads the live state of both apps. In the default mode (verify and switch) it stops the US app only where the Hyperforce app is `RUNNING` and leaves the rest as waiting; you start the Hyperforce apps by hand or from CI/CD. In the other mode it stops the US app, starts the Hyperforce app and waits up to a time you set. A slow start is never rolled back; only an app the platform reports failed is.
