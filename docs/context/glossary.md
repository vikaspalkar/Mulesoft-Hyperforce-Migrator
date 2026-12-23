# Anypoint glossary

The terms this codebase uses, with what they mean here.

## Platform and orgs
| Term | Meaning |
|---|---|
| **Control plane** | Anypoint Platform's management side: Access Management, Exchange, API Manager, Runtime Manager, MQ admin, Secrets Manager. This tool migrates control-plane configuration. |
| **Runtime plane** | Where Mule apps and gateways actually run: CloudHub, Hybrid servers, Runtime Fabric, Omni Gateway. |
| **US cloud** | The source control plane (`anypoint.mulesoft.com`; the UI label says "US/EU cloud"). |
| **Hyperforce region** | The target control plane in a specific region. Never name the region in UI copy or docs. Its URL per region is open question OQ-001. |
| **Dual-org period** | The temporary window in which a customer has both a US cloud org and a Hyperforce region org, and migrates between them. |
| **Root org / organization** | The top of the hierarchy. Here, the source root maps to the target root (`mapped`). |
| **Business group (BG)** | A sub-organization with its own environments, assets and entitlement allocations. IDs differ between orgs, so everything that references a BG ID is remapped through the ID map. |
| **Environment** | Sandbox or production, inside a BG (for example Dev, QA, Prod). |
| **Entitlements / allocations** | Capacity (vCores production and sandbox, static IPs, …) assigned from a parent org to a BG. Copied when the target parent has room; otherwise the BG is created without them (`partial`). |

## Identity and access
| Term | Meaning |
|---|---|
| **Connected App** | An OAuth client for API access. The tool signs in with one per side (client_credentials). Connected Apps in the source are recreated in the target with new secrets. |
| **Scopes / context_params** | Connected App and role permissions, bound to an org and environment (`context_params: { org, envId }`). Remapped to target IDs. |
| **Team** | A group of users with roles. It has a hierarchy, members and IdP group mappings. |
| **Role catalogue** | The target org's roles. Roles are matched by **name**, because IDs differ. |
| **Identity provider (IdP)** | SAML/OIDC federation for user login. Reported, not migrated: the new org must be registered with the IdP. |
| **Client provider** | An external OIDC provider for API client credentials. Reported only. |

## Exchange
| Term | Meaning |
|---|---|
| **Asset** | `groupId:assetId:version`. The `groupId` is the owning org or BG ID, so it changes in the target. |
| **Asset types** | `rest-api`, `http-api`, `raml-fragment`, `policy`, `connector`, `app`, `template`, `custom`, and others. Spec types publish properties plus a package; jar types publish files plus a POM. |
| **Classifier / packaging** | Identify an asset file, for example `raml` + `zip`, `oas` + `zip`, `mule-application` + `jar`, `pom`. |
| **exchange.json** | The metadata file inside a spec package (groupId, organizationId, assetId, version, main, apiVersion, classifier, dependencies). It must match what is sent at publication (PR-009, PR-010). |
| **exchange_modules/** | The folder in a spec package that holds dependency fragments, by group ID. Its paths are rewritten to target groups. |
| **Generated packages** | `fat-raml`, `fat-oas` and others flagged `isGenerated`, or converted formats. Exchange builds these itself; they are never uploaded. |
| **Maven facade** | Exchange's Maven repository endpoint (`maven.<control plane host>`). Used read-only, for POMs. |

## API Manager and gateways
| Term | Meaning |
|---|---|
| **API instance** | A managed API in an environment: `instanceLabel`, `spec` (Exchange asset), `endpoint` (type, uri, proxyUri, deploymentType), `technology` (`mule4`, `flexGateway`). |
| **api.id / autodiscovery** | The API instance ID that a Mule app uses to attach to its API instance. New IDs come from the ID map; redeploy rewrites the `api.id` property. |
| **Policy** | A rule applied to an API instance (client ID enforcement, rate limiting, custom policies). MuleSoft's own policies use group `68ef9520-…`, which is kept as-is; custom policy groups are remapped. |
| **Contracts / client applications / SLA tiers** | API consumer access. Not migrated yet (backlog); consumers get new credentials. |
| **Omni Gateway (Flex Gateway)** | A managed or self-managed API gateway. Self-managed gateways get a registration kit; the token step is manual (OQ-002). |

## Runtimes
| Term | Meaning |
|---|---|
| **CloudHub 1.0 (CH1)** | Legacy iPaaS: an app is a `domain` with workers (count + size) in a region. Source only. |
| **CloudHub 2.0 (CH2)** | Container-based: deployments with replicas and replica sizes (vCores 0.1, 0.2, 0.5, 1 … 4) in a Private Space or shared space. Managed through AMC (`/amc/application-manager`). The redeploy target. |
| **Private Space** | A dedicated CloudHub 2.0 network (VPC-like). Reported; networking is set up by you. |
| **Hybrid server (HSA)** | A customer-managed Mule runtime registered with Runtime Manager through a registration token. |
| **Runtime Fabric (RTF)** | A customer-managed Kubernetes runtime. It's created in the target, and its activation data goes to the credential store. |
| **Mule 3 / Mule 4** | Runtime generations. Only Mule 4 apps are redeployed. |
| **Object Store v2 (OSv2)** | Key-value persistence for apps. The setting is kept, but data isn't copied (checklist). |

## Messaging and secrets
| Term | Meaning |
|---|---|
| **Anypoint MQ** | Queues (standard and FIFO), dead-letter queues (DLQ), exchanges and bindings, per region. Region IDs differ in the target. |
| **Secrets Manager / secret group** | Holds keystores, truststores, certificates and shared secrets per environment. Groups are created empty; values are loaded by you. |
| **TLS context** | References secret group material for HTTPS / mTLS. It must be re-linked in the target. |

## This tool
| Term | Meaning |
|---|---|
| **Inventory item** | One scanned thing. Its `id` prefix encodes the kind. |
| **ID map** | Old → new IDs per kind (`bg`, `env`, `team`, `asset`, `api`, `mq`, `capp`, `sg`, `rtf`), persisted without secrets. |
| **Advisory** | An item that is reported with next steps and not copied. |
| **Kit** | A generated bash script section that registers a Hybrid server, RTF or gateway with the target. Tokens are referenced as env vars. |
| **Cutover / wave** | Switching an app (or a batch of apps) from source to target: stop the source, start the target, health-check, roll back on failure. |
| **Routes A–D** | A = this utility; B = integrations; C = infrastructure as code; D = CI/CD (the `RECOMMENDATIONS` table). |
