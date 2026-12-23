'use strict';
/**
 * Exchange publishing through the Exchange API v2 multipart endpoint:
 *   POST /exchange/api/v2/organizations/{org}/assets/{groupId}/{assetId}/{version}   (x-sync-publication: true)
 * Replaces direct Maven-facade PUTs, which fail with 412 "runId parameter is missing".
 *
 * - Files are downloaded from the source through `downloadURL` (authenticated), falling back to `externalLink`
 * - Packages Exchange generates itself (fat-raml, fat-oas, isGenerated) are never uploaded; Exchange rebuilds them
 * - Spec-like assets are published with properties (mainFile, apiVersion) and dependencies with groupIds remapped
 * - Jar-based assets (apps, connectors, templates, examples, custom policies) are published with their POM, groupIds rewritten
 */
const JSZip = require('jszip');
const { ApiError } = require('./errors');

const POM_TYPES = new Set(['app', 'connector', 'extension', 'template', 'example', 'policy', 'custom-policy', 'mule-plugin']);
const API_TYPES = new Set(['rest-api', 'soap-api', 'http-api', 'graphql-api', 'grpc-api', 'async-api']);
// Generated, or derived by Exchange from what is uploaded: not sent. `extension-model-4.1.1` (a connector's model for a Mule version) is derived from
// the jar, and a classifier with a dot can't be named in a form field at all (PR-030, hypothesis).
const isGenerated = (f) => f.isGenerated === true || /^fat-/.test(f.classifier || '') || /^extension-model/.test(f.classifier || '') || /\./.test(f.classifier || '');
const isDry = (id) => typeof id === 'string' && id.startsWith('DRYRUN:');

const TEXT_FILE = /\.(raml|ya?ml|json|xml|xsd|wsdl|graphql|gql|proto|md|txt)$/i;

/**
 * Spec packages carry their own exchange.json (groupId, assetId, version, main, apiVersion, dependencies)
 * and may reference fragments as exchange_modules/<groupId>/... Exchange rejects a publication whose
 * fields don't match exchange.json (INVALID_ASSET_METADATA), so rewrite the package to the target first.
 */
async function rewritePackage(buf, { dstGroup, assetId, version, bgMap }) {
  let zip;
  try { zip = await JSZip.loadAsync(buf); } catch { return { buf, meta: null }; } // not a zip: leave as is
  const pairs = Object.entries(bgMap || {}).filter(([o, n]) => n && !isDry(n) && o !== n);
  const mapG = (g) => (bgMap && bgMap[g] && !isDry(bgMap[g]) ? bgMap[g] : g);
  const swap = (t) => pairs.reduce((acc, [o, n]) => acc.split(`exchange_modules/${o}/`).join(`exchange_modules/${n}/`), t);
  const out = new JSZip();
  let meta = null;
  let changed = false;
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const newPath = swap(path);
    if (newPath !== path) changed = true;
    let data = await entry.async('nodebuffer');
    if (path === 'exchange.json') {
      let j = null;
      try { j = JSON.parse(data.toString('utf8')); } catch { j = null; }
      if (j) {
        Object.assign(j, { groupId: dstGroup, assetId, version });
        if ('organizationId' in j) j.organizationId = dstGroup;
        if (Array.isArray(j.dependencies)) j.dependencies = j.dependencies.map((d) => ({ ...d, groupId: mapG(d.groupId) }));
        meta = j;
        data = Buffer.from(JSON.stringify(j, null, 2));
        changed = true;
      }
    } else if (TEXT_FILE.test(path) && pairs.length) {
      const t = data.toString('utf8'); const t2 = swap(t);
      if (t2 !== t) { data = Buffer.from(t2); changed = true; }
    }
    out.file(newPath, data);
  }
  return { buf: changed ? await out.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }) : buf, meta };
}

async function stripExchangeJson(buf) {
  const zip = await JSZip.loadAsync(buf);
  if (!zip.file('exchange.json')) return buf;
  zip.remove('exchange.json');
  return zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

// Exchange puts the useful part in details.errors; show all of it instead of a truncated body
function exchangeErrorText(e) {
  let j = null;
  try { j = JSON.parse(e.body || ''); } catch { j = null; }
  if (!j) return null;
  const errs = (j.details && (j.details.errors || j.details.message)) || j.errors || [];
  const list = (Array.isArray(errs) ? errs : [errs]).map((x) => (typeof x === 'string' ? x : x.message || JSON.stringify(x)));
  return `${j.code || j.status || 'Error'}: ${j.message || ''}${list.length ? ' — ' + list.join(' | ') : ''}`;
}

function rewriteGroups(text, bgMap) {
  let out = text;
  for (const [oldId, newId] of Object.entries(bgMap || {})) if (!isDry(newId) && oldId !== newId) out = out.split(oldId).join(newId);
  return out;
}

async function assetExists(client, g, a, v) {
  try { await client.request('GET', `/exchange/api/v2/assets/${g}/${a}/${v}`); return true; } catch (e) {
    if (e.status === 404) return false;
    throw e;
  }
}

function minimalPom(g, a, v, packaging = 'mule-application', name) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<project xmlns="http://maven.apache.org/POM/4.0.0" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://maven.apache.org/POM/4.0.0 http://maven.apache.org/xsd/maven-4.0.0.xsd">
  <modelVersion>4.0.0</modelVersion>
  <groupId>${g}</groupId>
  <artifactId>${a}</artifactId>
  <version>${v}</version>
  <packaging>${packaging}</packaging>
  <name>${name || a}</name>
</project>
`;
}

/** The source asset's file list as the platform gave it, for a failure message: classifier.packaging and, in brackets, why it was not sent. No contents, no links. */
function describeFiles(files) {
  const list = (files || []).map((f) => {
    const why = [f.isGenerated === true ? 'generated' : '', f.classifier === 'icon' ? 'icon' : '', /^fat-/.test(f.classifier || '') ? 'generated' : '', isGenerated(f) && f.isGenerated !== true && !/^fat-/.test(f.classifier || '') ? 'derived' : '', !(f.downloadURL || f.externalLink) ? 'no link' : ''].filter(Boolean);
    return `${f.classifier ? `${f.classifier}.` : ''}${f.packaging}${why.length ? ` [${[...new Set(why)].join(', ')}]` : ''}`;
  });
  return list.length ? list.join(', ') : 'none listed';
}

/** Download everything needed to republish one source asset version. */
async function collectSource(src, g, a, v) {
  const detail = await src.request('GET', `/exchange/api/v2/assets/${g}/${a}/${v}`);
  const files = [];
  let pom = null;
  // Icons are listed as files but aren't part of a publication, and their download URL can 404 (PR-014)
  for (const f of (detail.files || []).filter((x) => !isGenerated(x) && x.classifier !== 'icon')) {
    const url = f.downloadURL || f.externalLink;
    if (!url) continue;
    const buf = await src.download(url);
    if (f.packaging === 'pom') pom = buf.toString('utf8');
    else files.push({ classifier: f.classifier || '', packaging: f.packaging, mainFile: f.mainFile, buf });
  }
  if (!pom && POM_TYPES.has(detail.type)) {
    try { pom = (await src.mavenGet(g, a, v, `${a}-${v}.pom`)).toString('utf8'); } catch { pom = null; }
  }
  return { detail, files, pom, listing: describeFiles(detail.files) };
}

/** Publish to the target. Returns a short description of what was sent. */
async function publish(dst, { groupId, assetId, version, type, name, description, apiVersion, mainFile, files, pom, dependencies, fromPackage }) {
  const form = new FormData();
  const usePom = POM_TYPES.has(type);
  const notes = [];
  // Jar-based assets: Exchange reads every property from the POM and rejects any extra field
  // (POM_VALIDATION_ERROR "Cannot specify asset's property, if a pom file was attached").
  if (!usePom) {
    if (name) form.append('name', name);
    if (description) form.append('description', description.slice(0, 2000));
    if (type) form.append('type', type);
    const main = mainFile || (files.find((f) => f.mainFile) || {}).mainFile;
    // The mainFile must be inside the uploaded package (PR-015): don't name a file the zip doesn't contain
    const zips = files.filter((f) => f.packaging === 'zip');
    if (main && zips.length && !(await anyZipHas(zips, main))) notes.push(`mainFile ${main} isn't inside the package, so it was not sent; check the asset in the target`);
    else if (main) form.append('properties.mainFile', main);
    const av = apiVersion || (!fromPackage && API_TYPES.has(type) ? 'v1' : null); // never invent a version the package doesn't declare
    if (av) form.append('properties.apiVersion', av);
    for (const d of dependencies || []) form.append('dependencies', `${d.groupId}:${d.assetId}:${d.version}`);
  }
  for (const f of files) {
    const fname = `${assetId}-${version}${f.classifier ? '-' + f.classifier : ''}.${f.packaging}`;
    form.append(`files.${f.classifier || 'main'}.${f.packaging}`, new Blob([f.buf]), fname);
  }
  // What was sent, with values for metadata fields (never file content), so an Exchange 400 without details can be diagnosed
  const keys = [...new Set([...form.keys()].filter((k) => !k.startsWith('files.')))];
  const fields = keys.map((k) => (k === 'dependencies' ? `dependencies (${form.getAll(k).length})` : k === 'description' ? 'description' : `${k}=${JSON.stringify(String(form.get(k)).slice(0, 80))}`));
  if (usePom) form.append('files.pom.xml', new Blob([pom || minimalPom(groupId, assetId, version, type === 'app' ? 'mule-application' : 'jar', name)]), 'pom.xml');
  if (!files.length && !API_TYPES.has(type) && type !== 'custom') throw new ApiError(0, `No publishable files found for ${assetId} ${version} (type ${type})`);

  let r;
  try {
    r = await dst.requestForm('POST', `/exchange/api/v2/organizations/${groupId}/assets/${groupId}/${assetId}/${version}`, form, { headers: { 'x-sync-publication': 'true' } });
  } catch (e) {
    const t = exchangeErrorText(e);
    if (t) {
      const j = JSON.parse(e.body || '{}');
      const err = new ApiError(e.status, `Exchange rejected ${assetId} ${version}. ${t}. Sent fields: ${fields.join(', ') || 'none'}; files: ${files.map((f) => `${f.classifier}.${f.packaging}`).join(', ')}`);
      err.code = j.code; err.noDetails = !j.details && !j.errors && !j.code; // a bare "400: Bad Request" (PR-018)
      throw err;
    }
    throw e;
  }
  // Async fallback: follow the status link if the server did not complete synchronously
  for (let i = 0; r && r.publicationStatusLink && !/completed|error|failed/i.test(r.status || '') && i < 30; i++) {
    await new Promise((res) => setTimeout(res, 2000));
    r = await dst.requestUrl(r.publicationStatusLink);
  }
  if (r && /error|failed/i.test(r.status || '')) {
    const why = (r.errors || r.details || []).map((x) => x.message || JSON.stringify(x)).join('; ') || JSON.stringify(r).slice(0, 300);
    throw new ApiError(400, `Exchange rejected the publication: ${why}`);
  }
  return `${files.length} file(s)${usePom ? ' + POM' : ''}${dependencies && dependencies.length ? `, ${dependencies.length} dependenc${dependencies.length === 1 ? 'y' : 'ies'}` : ''}${notes.length ? `; ${notes.join('; ')}` : ''}`;
}

// "api (3).raml" → "api-3.raml": letters, digits, dot, underscore, slash and hyphen only
function safeName(name) {
  const dot = name.lastIndexOf('.');
  const stem = (dot > 0 ? name.slice(0, dot) : name).replace(/[^A-Za-z0-9._/-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'api';
  return stem + (dot > 0 ? name.slice(dot) : '');
}
async function renameInZip(buf, from, to) {
  let zip; try { zip = await JSZip.loadAsync(buf); } catch { return buf; }
  if (!zip.file(from)) return buf;
  const out = new JSZip();
  for (const [p, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    let data = await entry.async('nodebuffer');
    if (p === 'exchange.json') { try { const j = JSON.parse(data.toString('utf8')); if (j.main === from) { j.main = to; data = Buffer.from(JSON.stringify(j, null, 2)); } } catch { /* keep */ } }
    out.file(p === from ? to : p, data);
  }
  return out.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
}

async function anyZipHas(zips, name) {
  for (const z of zips) {
    try { if ((await JSZip.loadAsync(z.buf)).file(name)) return true; } catch { /* not a zip: can't contain it */ }
  }
  return false;
}

// Dependencies outside this org (MuleSoft public assets, other orgs) must already exist in the target Exchange, or
// Exchange rejects the publication with DEPENDENCIES_RETRIEVER_ERROR (PR-016). Internal dependencies are created first
// by the plan (they are scan-time dependencies), so only external ones are checked here.
async function checkExternalDependencies(dst, deps, bgMap) {
  const internal = new Set([...Object.keys(bgMap || {}), ...Object.values(bgMap || {})]);
  for (const d of deps) {
    if (internal.has(d.groupId)) continue;
    if (await assetExists(dst, d.groupId, d.assetId, d.version)) continue;
    const ref = `${d.groupId}:${d.assetId}:${d.version}`;
    const isPublic = !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(d.groupId);
    throw new ApiError(400, isPublic
      ? `Dependency ${ref} is a public asset that isn't available in the Hyperforce region's Exchange. Publish it to your org first (then use that version), or remove the dependency from the spec, then run again`
      : `Dependency ${ref} belongs to another organization and isn't visible to the Hyperforce region org. Publish it to this org first, or remove the dependency from the spec, then run again`);
  }
}

/** Republish one source asset version under a new group ID. */
async function republish(src, dst, args) {
  const seen = {};
  try { return await republishOne(src, dst, args, seen); } catch (e) {
    // What the source listed, so a refusal can be read against it (the files that were not sent, and why)
    if (seen.listing && e && typeof e.message === 'string') e.message = `${e.message} Source files listed: ${seen.listing}.`;
    throw e;
  }
}

async function republishOne(src, dst, { srcGroup, assetId, version, dstGroup, bgMap }, seen) {
  const { detail, files, pom, listing } = await collectSource(src, srcGroup, assetId, version);
  seen.listing = listing; seen.type = detail.type;
  const mapG = (g) => (bgMap && bgMap[g] && !isDry(bgMap[g]) ? bgMap[g] : g);
  let meta = null;
  let upload = files;
  let note = '';
  if (detail.type === 'mcp' || detail.type === 'agent') {
    // PR-015 (hypothesis until a real MCP asset detail is recorded): an MCP server asset is its metadata .json; the .zip
    // listed next to it is rejected even though it contains the .json, so publish the .json only.
    // PR-031 (hypothesis, from the 2026-11-16 run): an agent asset is the same shape (a2a-card.json, agent-metadata.json and a .zip package)
    // and fails the same way, "The mainFile: a2a-card.json could not be found within the package"
    upload = files.filter((f) => f.packaging === 'json');
    if (upload.length && upload.length < files.length) note = detail.type === 'agent' ? ', uploaded the agent metadata files only (the .zip listed next to them is left for Exchange)' : ', uploaded the MCP metadata file only (the .zip listed next to it is left for Exchange)';
  } else if (!POM_TYPES.has(detail.type)) {
    const zips = [];
    for (const f of files.filter((x) => x.packaging === 'zip')) {
      const r = await rewritePackage(f.buf, { dstGroup, assetId, version, bgMap });
      zips.push({ ...f, buf: r.buf, meta: r.meta });
    }
    if (zips.length) {
      // Upload only the original package; converted packages are rebuilt by Exchange and their exchange.json would conflict
      const primary = zips.find((z) => z.meta && z.meta.classifier === z.classifier) || zips.find((z) => z.meta && z.mainFile) || zips.find((z) => z.meta) || zips[0];
      meta = primary.meta;
      upload = [...files.filter((x) => x.packaging !== 'zip'), { ...primary, classifier: (meta && meta.classifier) || primary.classifier }];
      if (zips.length > 1) note = `, original package only (${zips.length - 1} converted package${zips.length > 2 ? 's' : ''} left for Exchange to rebuild)`;
    }
  }
  // PR-032 (hypothesis): an asset with nothing to upload (an LLM or an agent discovered from an external platform lists metadata only) can't be created through the
  // publishing API, which needs files. Say so plainly, as a manual step, instead of a failure.
  if (!upload.length && !API_TYPES.has(detail.type) && detail.type !== 'custom') {
    return { advisory: `This ${detail.type || 'asset'} asset has no files in the source Exchange (the source lists: ${listing}), so it can't be copied by publishing. Register it again in the Hyperforce region, for example by connecting the same platform or recreating it there`, type: detail.type };
  }
  const depsFrom = (m) => (m && Array.isArray(m.dependencies) ? m.dependencies : (detail.dependencies || [])).map((d) => ({ groupId: mapG(d.groupId), assetId: d.assetId, version: d.version }));
  const base = { groupId: dstGroup, assetId, version, type: detail.type, pom: pom ? rewriteGroups(pom, bgMap) : null };
  if (!POM_TYPES.has(detail.type)) await checkExternalDependencies(dst, depsFrom(meta), bgMap);
  // With exchange.json: send only what it declares (no description, no defaulted apiVersion)
  const args = meta
    ? { ...base, name: meta.name, apiVersion: meta.apiVersion, mainFile: meta.main, fromPackage: true, files: upload, dependencies: depsFrom(meta) }
    : { ...base, name: detail.name, description: detail.description, apiVersion: detail.apiVersion || detail.productAPIVersion, files: upload, dependencies: depsFrom(null) };
  try {
    const sent = await publish(dst, args);
    return { sent: sent + (meta ? ', exchange.json aligned' : '') + note, type: detail.type };
  } catch (e) {
    // PR-018 (hypothesis): a bare 400 for a main file name with spaces or parentheses. Rename it inside the package, retry once.
    const main = args.mainFile || (upload.find((f) => f.mainFile) || {}).mainFile;
    if (e.status === 400 && e.noDetails && main && /[\s()]/.test(main)) {
      const safe = safeName(main);
      const renamed = [];
      for (const f of upload) renamed.push(f.packaging === 'zip' ? { ...f, mainFile: safe, buf: await renameInZip(f.buf, main, safe) } : f);
      const sent = await publish(dst, { ...args, mainFile: safe, files: renamed });
      return { sent: `${sent}${meta ? ', exchange.json aligned' : ''}; renamed the main file from "${main}" to "${safe}" after Exchange returned 400 without details (rename it in the source too, or keep this name)${note}`, type: detail.type };
    }
    if (!meta || e.code !== 'INVALID_ASSET_METADATA') throw e;
    // Safety net: drop exchange.json and let Exchange generate it from explicit properties
    const plain = [];
    for (const f of upload) plain.push(f.packaging === 'zip' ? { ...f, buf: await stripExchangeJson(f.buf) } : f);
    const sent = await publish(dst, { ...base, name: meta.name || detail.name, apiVersion: meta.apiVersion || detail.apiVersion || detail.productAPIVersion, mainFile: meta.main, files: plain, dependencies: depsFrom(meta) });
    return { sent: `${sent}, published without the package's exchange.json (Exchange regenerated it; first attempt said: ${e.message.split('. ').slice(1, 2).join('')})${note}`, type: detail.type };
  }
}

module.exports = { republish, publish, collectSource, assetExists, rewriteGroups, rewritePackage, minimalPom, POM_TYPES, isGenerated };
