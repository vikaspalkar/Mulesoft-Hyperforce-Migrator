'use strict';
/**
 * Redeploy CloudHub 1.0 / CloudHub 2.0 (Mule 4) apps to CloudHub 2.0 in the Hyperforce region.
 *
 *   prepare()  read the source app (settings, properties, artifact) and propose a CloudHub 2.0 plan
 *   run()      per app: republish the jar to the target Exchange, then create the CloudHub 2.0 deployment
 *   script()   the same plan as an Anypoint CLI v4 bash script (secrets referenced as env vars, never written)
 *
 * Secure property values are entered by the user, held in server memory only, and never returned or exported.
 */
const { resolveBg, resolveEnv, listOf, isDry } = require('./adapters');
const exchange = require('./exchange');
const { whenConnected } = require('./connection');

const SIZES = [0.1, 0.2, 0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4];
const JAVA_VERSIONS = ['8', '17'];
const JAVA8_DEFAULT_RUNTIME = '4.6.37';
const MASKED = /^\*{3,}$|^<hidden>$|^\[secure\]$/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const sizeFor = (w) => { const n = Number(w) || 0.1; return SIZES.find((s) => s >= n - 1e-9) || 4; };
function detectJavaVersion(runtimeVersion) {
  const parts = String(runtimeVersion || '').split('.').map(Number);
  if (parts.length < 2 || isNaN(parts[0])) return '17';
  return (parts[0] === 4 && parts[1] < 6) ? '8' : '17';
}
function parseJarName(fn) {
  const m = /^(.+?)-(\d+\.\d+\.\d+(?:-[\w.]+)?)-mule-application\.jar$/.exec(fn || '');
  return m ? { assetId: m[1], version: m[2] } : null;
}

function splitProps(plan, props, secure) {
  const secureNames = new Set(Array.isArray(secure) ? secure : Object.keys(secure || {}));
  for (const [k, v] of Object.entries(props || {})) {
    if (secureNames.has(k) || MASKED.test(String(v))) secureNames.add(k);
    else plan.properties[k] = String(v);
  }
  // Platform credentials must be the target environment's credentials, so ask for them
  for (const k of Object.keys(plan.properties)) {
    if (/^anypoint\.platform\.client_(id|secret)$/.test(k)) { delete plan.properties[k]; secureNames.add(k); }
  }
  plan.secureNames = [...secureNames].sort();
}

// Replace API instance IDs (autodiscovery) with the IDs created in the target
function rewriteApiIds(ctx, plan) {
  const map = ctx.idmap.api || {};
  plan.warnings = plan.warnings.filter((w) => !w.startsWith('API ID '));
  for (const [k, v] of Object.entries(plan.properties)) {
    if (map[v] && !isDry(map[v])) {
      plan.properties[k] = map[v];
      if (!plan.rewrites.some((r) => r.key === k)) plan.rewrites.push({ key: k, from: v, to: map[v] });
    } else if (/(^|\.)api[._-]?id$|autodiscovery/i.test(k) && /^\d+$/.test(v) && !plan.rewrites.some((r) => r.key === k)) {
      plan.warnings.push(`API ID ${k}=${v} has not been migrated yet. Migrate that API instance first, or edit the value.`);
    }
  }
}

async function prepare(ctx, item) {
  const m = item.meta;
  const plan = {
    id: item.id, kind: item.type, sourceName: item.name, location: item.location, sourceSummary: item.summary,
    bgId: m.bgId, envId: m.envId, name: item.name, targetId: '', runtimeVersion: '', javaVersion: '17', replicas: 1, replicaSize: 0.1,
    objectStoreV2: false, start: false, properties: {}, secureNames: [], rewrites: [], warnings: [], blocked: null,
    artifact: { source: 'missing' },
    sourceStatus: m.status || '', // as scanned in the US cloud org (STARTED, RUNNING, STOPPED, UNDEPLOYED, …)
  };
  // Hybrid and Runtime Fabric apps are listed with their status so the whole estate can be reviewed here, but the tool
  // only redeploys to CloudHub 2.0 today (backlog item 5).
  if (item.type === 'hybridApp' || item.type === 'rtfApp') {
    plan.blocked = item.type === 'hybridApp'
      ? 'Hybrid app: not redeployed by the tool yet. Register the server in the target with its runtime kit, then deploy through Runtime Manager in the Hyperforce region.'
      : 'Runtime Fabric app: not redeployed by the tool yet. Attach the fabric to the target with its runtime kit, then deploy through Runtime Manager in the Hyperforce region.';
    return plan;
  }
  if (item.type === 'ch1App') {
    const hdr = { 'X-ANYPNT-ORG-ID': m.bgId, 'X-ANYPNT-ENV-ID': m.envId };
    const d = await ctx.src.request('GET', `/cloudhub/api/applications/${encodeURIComponent(m.domain || item.name)}`, { headers: hdr });
    const mv = String((d.muleVersion && (d.muleVersion.version || d.muleVersion)) || m.muleVersion || '');
    if (mv.startsWith('3')) plan.blocked = 'Mule 3 app: out of scope for redeploy';
    plan.javaVersion = detectJavaVersion(mv);
    plan.runtimeVersion = plan.javaVersion === '8' ? JAVA8_DEFAULT_RUNTIME : mv;
    plan.replicas = (d.workers && d.workers.amount) || 1;
    plan.replicaSize = sizeFor(d.workers && d.workers.type && d.workers.type.weight);
    plan.objectStoreV2 = d.objectStoreV1 === false;
    splitProps(plan, d.properties, d.secureProperties);
    if (d.persistentQueues) plan.warnings.push('Uses persistent VM queues, which CloudHub 2.0 does not offer. Review the design before cutover.');
    if (d.staticIPsEnabled) plan.warnings.push('Uses a static IP. Egress now comes from the Private Space IPs, so update downstream allowlists.');
    if (plan.replicas > 1) plan.warnings.push('Runs on more than one worker. In CloudHub 2.0 schedulers run on every replica unless the app guards them.');
    plan.warnings.push('Confirm this Mule runtime version is offered by CloudHub 2.0 in your region.');
    if (plan.javaVersion === '8') plan.warnings.push(`This app ran on Mule ${mv} (Java 8). It will deploy with Java 8 on runtime ${plan.runtimeVersion}, but you should upgrade to Java 17 before going to production on Hyperforce.`);
    const parsed = parseJarName(d.fileName);
    if (parsed && await exchange.assetExists(ctx.src, m.bgId, parsed.assetId, parsed.version)) {
      plan.artifact = { source: 'exchange', groupId: m.bgId, assetId: parsed.assetId, version: parsed.version };
    } else {
      plan.artifact = { source: 'missing', fileName: d.fileName || '', assetId: parsed ? parsed.assetId : item.name, version: parsed ? parsed.version : '1.0.0' };
    }
  } else {
    const d = await ctx.src.request('GET', `/amc/application-manager/api/v2/organizations/${m.bgId}/environments/${m.envId}/deployments/${m.deploymentId}`);
    const app = d.application || {};
    const t = d.target || {};
    const ch2Rt = (t.deploymentSettings && t.deploymentSettings.runtimeVersion) || '';
    plan.javaVersion = (t.deploymentSettings && t.deploymentSettings.javaVersion) ? String(t.deploymentSettings.javaVersion) : detectJavaVersion(ch2Rt);
    plan.runtimeVersion = plan.javaVersion === '8' && ch2Rt ? ch2Rt : (ch2Rt || '');
    plan.replicas = t.replicas || 1;
    plan.replicaSize = sizeFor(app.vCores);
    plan.objectStoreV2 = !!(app.integrations && app.integrations.services && app.integrations.services.objectStoreV2 && app.integrations.services.objectStoreV2.enabled);
    const conf = (app.configuration && app.configuration['mule.agent.application.properties.service']) || {};
    splitProps(plan, conf.properties, conf.secureProperties);
    const ref = app.ref || {};
    plan.artifact = ref.artifactId ? { source: 'exchange', groupId: ref.groupId, assetId: ref.artifactId, version: ref.version } : { source: 'missing', assetId: item.name, version: '1.0.0' };
    plan.sourceDeploymentId = m.deploymentId;
  }
  rewriteApiIds(ctx, plan);
  return plan;
}

const realBgMap = (ctx) => Object.fromEntries(Object.entries(ctx.idmap.bg || {}).filter(([, v]) => !isDry(v)));
const ok = (status, message, extra = {}) => ({ status, message, ...extra });

async function redeployOne(ctx, plan, secrets, artifacts) {
  if (plan.blocked) return ok('skipped', plan.blocked);
  if (!plan.targetId) return ok('failed', 'Choose a deployment target (a Private Space or shared space in the target)');
  if (!plan.runtimeVersion) return ok('failed', 'Enter the Mule runtime version to deploy');
  const missing = plan.secureNames.filter((n) => !secrets[n]);
  if (missing.length) return ok('failed', `Enter values for the secure properties: ${missing.join(', ')}`);
  const art = plan.artifact;
  if (art.source === 'missing') return ok('failed', 'No artifact found. Upload the app jar, or enter its Exchange coordinates.');
  if (art.source === 'upload' && !artifacts.has(plan.id)) return ok('failed', 'The uploaded jar is no longer in memory. Upload it again.');

  const bg = await resolveBg(ctx, plan.bgId);
  const env = await resolveEnv(ctx, plan.envId);
  if (!bg || !env || isDry(bg) || isDry(env)) return ok('failed', 'Its business group or environment is not in the target yet. Run the control-plane migration first.');

  const deployPath = `/amc/application-manager/api/v2/organizations/${bg}/environments/${env}/deployments`;
  const existing = listOf(await ctx.dst.request('GET', deployPath)).find((d) => d.name === plan.name);
  if (existing) return ok('exists', `An app named ${plan.name} already exists in the target environment; it was left unchanged`, { newId: existing.id, targetRef: { bgId: bg, envId: env, deploymentId: existing.id } });

  rewriteApiIds(ctx, plan);
  const props = { ...plan.properties };
  const sizeTxt = `${plan.replicas} × ${plan.replicaSize} vCore`;
  if (ctx.dryRun) {
    return ok('would-create', `Would ${art.source === 'upload' ? 'publish the uploaded jar' : `republish ${art.assetId} ${art.version}`} to the target Exchange and deploy ${sizeTxt}, ${plan.start ? 'started' : 'stopped until cutover'}, with ${Object.keys(props).length} properties and ${plan.secureNames.length} secure ones${plan.rewrites.length ? `; api.id rewritten for ${plan.rewrites.map((r) => r.key).join(', ')}` : ''}`);
  }

  // 1. Artifact in the target Exchange
  let published = 'artifact already in the target Exchange';
  if (!(await exchange.assetExists(ctx.dst, bg, art.assetId, art.version))) {
    let jar; let pom = null;
    if (art.source === 'exchange') {
      const src = await exchange.collectSource(ctx.src, art.groupId, art.assetId, art.version);
      const f = src.files.find((x) => x.packaging === 'jar');
      if (!f) return ok('failed', `No jar found for ${art.assetId} ${art.version} in the source Exchange`);
      jar = f.buf; pom = src.pom;
    } else jar = artifacts.get(plan.id).buf;
    let pomText = pom ? exchange.rewriteGroups(pom, realBgMap(ctx)) : null;
    if (pomText && !pomText.includes(`<groupId>${bg}</groupId>`)) pomText = null; // fall back to a clean POM under the target group
    await exchange.publish(ctx.dst, { groupId: bg, assetId: art.assetId, version: art.version, type: 'app', name: art.assetId, files: [{ classifier: 'mule-application', packaging: 'jar', buf: jar }], pom: pomText });
    published = 'artifact published to the target Exchange';
  }

  // 2. CloudHub 2.0 deployment
  const secure = Object.fromEntries(plan.secureNames.map((n) => [n, secrets[n]]));
  const body = {
    name: plan.name,
    target: {
      provider: 'MC', targetId: plan.targetId, replicas: Number(plan.replicas),
      deploymentSettings: { runtimeVersion: plan.runtimeVersion, javaVersion: plan.javaVersion || '17', updateStrategy: 'rolling', clustered: false, generateDefaultPublicUrl: true, http: { inbound: { lastMileSecurity: false, forwardSslSession: false } } },
    },
    application: {
      ref: { groupId: bg, artifactId: art.assetId, version: art.version, packaging: 'jar' },
      desiredState: plan.start ? 'STARTED' : 'STOPPED',
      vCores: String(plan.replicaSize),
      configuration: { 'mule.agent.application.properties.service': { applicationName: plan.name, properties: props, secureProperties: secure } },
      integrations: { services: { objectStoreV2: { enabled: !!plan.objectStoreV2 } } },
    },
  };
  const created = await ctx.dst.request('POST', deployPath, { body });
  let status = String(created.status || '');
  for (let i = 0; i < 4 && !/APPLIED|FAILED|RUNNING|STARTED|STOPPED/i.test(status); i++) {
    await sleep(ctx.pollMs ?? 3000);
    const d = await ctx.dst.request('GET', `${deployPath}/${created.id}`);
    status = String(d.status || (d.application && d.application.status) || '');
  }
  const targetRef = { bgId: bg, envId: env, deploymentId: created.id };
  if (/FAILED/i.test(status)) return ok('failed', `The deployment was created but failed to apply; check its logs in the target (deployment ${created.id})`, { newId: created.id, targetRef });
  return ok('created', `Deployed: ${published}; ${sizeTxt}; ${plan.start ? 'started' : 'stopped until cutover'}. Status ${status || 'applying'}.${plan.rewrites.length ? ` api.id rewritten for ${plan.rewrites.map((r) => r.key).join(', ')}.` : ''}`, { newId: created.id, targetRef });
}

async function run(ctx, plans, secretsById, artifacts, job) {
  job.total = plans.length;
  job.log('info', `${ctx.dryRun ? 'Redeploy dry run' : 'Redeploy'} started: ${plans.length} app(s)`);
  for (const plan of plans) {
    if (job.cancelled) { job.log('warn', job.cancelReason === 'session' ? 'Stopped: the session was ended' : 'Stopped.'); break; }
    const t0 = Date.now();
    let r; let stop = false;
    try {
      // A lost connection pauses the run and does this app again when the org answers (lib/connection.js): the deployment checks what is already there
      const out = await whenConnected(job, { source: ctx.src, target: ctx.dst }, () => redeployOne(ctx, plan, secretsById.get(plan.id) || {}, artifacts), ctx.net);
      if (out.value) r = out.value;
      else { r = { status: 'failed', message: `${out.error.message}${out.action === 'skip' ? ' (skipped while the connection was down)' : ''}` }; stop = out.action !== 'skip'; }
    } catch (e) {
      if (e && e.cancelled) { job.log('warn', job.cancelReason === 'session' ? 'Stopped: the session was ended' : 'Stopped. Apps that were deployed before are kept: run again and they are reported as existing.'); break; }
      r = { status: 'failed', message: `${e.message}${e.body ? ' — ' + String(e.body).slice(0, 220) : ''}` };
    }
    if (r.targetRef && !ctx.dryRun) plan.targetRef = r.targetRef;
    job.results.push({ id: plan.id, type: plan.kind, name: plan.name, location: plan.location, status: r.status, message: r.message, newId: r.newId || '', ms: Date.now() - t0, dryRun: !!ctx.dryRun });
    job.done++;
    job.log(r.status === 'failed' ? 'error' : r.status === 'skipped' ? 'warn' : 'info', `App “${plan.name}” → ${r.status}${r.status === 'failed' ? ': ' + r.message : ''}`);
    if (stop) { job.log('warn', 'Stopped: the connection to the org was lost. Run it again when it is back; apps that were deployed are reported as existing.'); break; }
  }
  const sum = job.results.reduce((a, x) => ((a[x.status] = (a[x.status] || 0) + 1), a), {});
  job.log('info', `Finished: ${Object.entries(sum).map(([k, v]) => `${v} ${k}`).join(', ')}`);
}

/* ------------------------------ CLI script export ------------------------------ */
const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
const envVar = (...parts) => parts.join('_').toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');

function script(plans, info) {
  const lines = [];
  const L = (s = '') => lines.push(s);
  const usable = plans.filter((p) => !p.blocked);
  const needStop = usable.some((p) => !p.start);
  const secureVars = [];
  L('#!/usr/bin/env bash');
  L(`# Generated by Hyperforce Migrator on ${new Date().toISOString()}. Review before running.`);
  L(`# Redeploys ${usable.length} CloudHub app(s) to CloudHub 2.0 in the Hyperforce region with Anypoint CLI v4.`);
  L('# No secret is written to this file. Export the variables listed below before you run it.');
  L('set -euo pipefail');
  L();
  L('CLI="${CLI:-anypoint-cli-v4}"');
  L(`DST_HOST="\${DST_HOST:-${info.dstHost}}"   # control plane host of your Hyperforce region`);
  L(`SRC_MAVEN="\${SRC_MAVEN:-${info.srcMaven}}"   # Exchange Maven facade of the US cloud org`);
  L(': "${DST_CLIENT_ID:?Export DST_CLIENT_ID (target Connected App)}"');
  L(': "${DST_CLIENT_SECRET:?Export DST_CLIENT_SECRET (target Connected App)}"');
  if (usable.some((p) => p.artifact.source === 'exchange')) L(': "${SRC_TOKEN:?Export SRC_TOKEN, a bearer token for the US cloud org (used to download jars)}"');
  if (needStop) L('command -v jq >/dev/null || { echo "jq is required to stop apps after deploy"; exit 1; }');
  L('AUTH=(--host "$DST_HOST" --client_id "$DST_CLIENT_ID" --client_secret "$DST_CLIENT_SECRET")');
  L('mkdir -p artifacts');
  // Hybrid and Runtime Fabric apps are listed on the Redeploy page for review only; the script covers CloudHub apps
  for (const p of plans.filter((x) => x.kind === 'ch1App' || x.kind === 'ch2App')) {
    L();
    L(`# ───────────── ${p.name}  (${p.kind === 'ch1App' ? 'CloudHub 1.0' : 'CloudHub 2.0'}: ${p.location})`);
    if (p.blocked) { L(`# Skipped: ${p.blocked}`); continue; }
    const t = info.resolve(p);
    const a = p.artifact;
    const jar = `artifacts/${a.assetId}-${a.version}-mule-application.jar`;
    if (a.source === 'exchange') {
      L(`curl -sfL -H "Authorization: Bearer $SRC_TOKEN" -o ${sq(jar)} \\`);
      L(`  "$SRC_MAVEN/api/v3/organizations/${a.groupId}/maven/${a.groupId}/${a.assetId}/${a.version}/${a.assetId}-${a.version}-mule-application.jar"`);
    } else {
      L(`[ -f ${sq(jar)} ] || { echo "Place the jar for ${p.name} at ${jar}"; exit 1; }`);
    }
    L(`"$CLI" exchange:asset:upload ${sq(`${t.groupId}/${a.assetId}/${a.version}`)} --type=app \\`);
    L(`  --files=${sq(JSON.stringify({ 'mule-application.jar': jar }))} --organization ${sq(t.orgName)} "\${AUTH[@]}" \\`);
    L('  || echo "  (asset may already exist in the target Exchange; continuing)"');
    const args = [
      `"$CLI" runtime-mgr:application:deploy ${sq(p.name)} ${sq(p.targetId || '<TARGET_ID>')} ${sq(p.runtimeVersion || '<RUNTIME_VERSION>')} ${sq(a.assetId)}`,
      `--groupId ${sq(t.groupId)} --assetVersion ${sq(a.version)} --replicas ${Number(p.replicas)} --replicaSize ${Number(p.replicaSize)}${p.objectStoreV2 ? ' --objectStoreV2' : ''}`,
      ...Object.entries(p.properties).map(([k, v]) => `--property ${sq(`${k}:${v}`)}`),
      ...p.secureNames.map((k) => { const v = envVar('SECURE', p.name, k); secureVars.push(`${v}   # ${p.name}: ${k}`); return `--secureProperty "${k}:\${${v}:?Export ${v}}"`; }),
      `--organization ${sq(t.orgName)} --environment ${sq(t.envName)} "\${AUTH[@]}"${p.start ? '' : ' -o json'}`,
    ];
    if (p.start) L(args.join(' \\\n  '));
    else {
      L(`APP_ID=$(${args.join(' \\\n  ')} | jq -r '.id')`);
      L(`"$CLI" runtime-mgr:application:stop "$APP_ID" --organization ${sq(t.orgName)} --environment ${sq(t.envName)} "\${AUTH[@]}"   # keep stopped until cutover`);
    }
  }
  L();
  L('echo "Done."');
  if (secureVars.length) {
    const at = lines.findIndex((x) => x.startsWith('set -euo'));
    lines.splice(at, 0, '#', '# Secure property values to export first:', ...secureVars.map((v) => `#   ${v}`), '#');
  }
  return lines.join('\n') + '\n';
}

module.exports = { prepare, run, script, sizeFor, parseJarName, SIZES, JAVA_VERSIONS, detectJavaVersion };
