'use strict';
/**
 * The "How to use" page: sections of README.md, rendered to HTML on the server.
 *
 * README.md stays the single source of truth. This module picks the sections listed in SECTIONS by heading, drops the
 * lines listed in `dropLines`, and renders the small subset of Markdown the README uses (paragraphs, bullet and numbered
 * lists with nesting, pipe tables, fenced code, **bold**, `code`, links). All text is HTML-escaped first; a link is only
 * kept if it points at http(s) or at a section of this page. No dependency.
 *
 * "Service credential mode" and "What is automated and what is manual" are left out on purpose (an advanced mode, and what the Overview
 * already shows); their text lives in the README only.
 */
const fs = require('fs');
const path = require('path');

const README = path.join(__dirname, '..', 'README.md');

// level: the README heading level (# = 1). `dropLines`: lines removed from the section's body.
const SECTIONS = [
  { title: 'Hyperforce Migrator', level: 1 },
  // The page is short on purpose: the longer notes below stay in the README (and on the Overview where they apply), not on this page.
  { title: 'Signing in', level: 2, dropLines: [/^\*\*What a user-mode run may do\*\*/] },
  { title: 'The control plane URL', level: 3 },
  {
    title: 'Create the Connected App that acts on behalf of a user (in each org)', level: 3,
    redirectUris: true, // step "Redirect URI" shows this server's two addresses (see `sections`)
    dropLines: [
      /^If the control plane issues the token but refuses it on /,
      /^\*\*Why a Connected App at all\?\*\*/,
      /^If the window comes back with an error, /,
      /^The code is exchanged on the server and the tokens stay in server memory/,
      /^\*\*Checks on every sign-in:\*\*/,
      /^- The user is read from `\/accounts\/api\/me` and shown with /,
      /^- The utility checks that the user belongs to the configured root org\./,
      /^- It warns if the user isn't an Organization Administrator\./,
      /^- It then loads the business group hierarchy and the environments, as the scan does\./,
    ],
  },
  { title: 'Redeploy details', level: 2 },
];

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const slug = (t) => String(t).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const anchorId = (title) => `howto-${slug(title)}`;

/** Inline Markdown to HTML. Code spans are lifted out first so their contents are never interpreted. */
function inline(text) {
  const codes = [];
  let s = String(text).replace(/`([^`]+)`/g, (m, c) => { codes.push(c); return `\uE000${codes.length - 1}\uE001`; }); // private-use markers survive esc()
  s = esc(s);
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (m, label, url) => {
    if (url.startsWith('#')) return `<a href="#${esc(anchorId(url.slice(1)))}">${label}</a>`;
    if (/^https?:\/\//i.test(url)) return `<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    return label; // any other scheme or a relative path is shown as text, not as a link
  });
  return s.replace(/\uE000(\d+)\uE001/g, (m, i) => `<code>${esc(codes[Number(i)])}</code>`);
}

const ITEM = /^(\s*)([-*]|\d+\.)\s+(.*)$/;
const isTableRow = (l) => /^\s*\|.*\|\s*$/.test(l);
const isTableSep = (l) => /^\s*\|[\s:|-]+\|\s*$/.test(l);
const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());

function listHtml(list) {
  const tag = list.ordered ? 'ol' : 'ul';
  const start = list.ordered && list.start !== 1 ? ` start="${list.start}"` : '';
  return `<${tag}${start}>${list.items.map((it) => `<li>${inline(it.text)}${it.children.map(listHtml).join('')}</li>`).join('')}</${tag}>`;
}

/** Block-level Markdown (no headings: the caller strips them) to HTML. */
function render(markdown) {
  const lines = String(markdown).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let para = [];
  let stack = []; // open lists: { indent, list }
  const flushPara = () => { if (para.length) { out.push(`<p>${inline(para.join(' '))}</p>`); para = []; } };
  const flushList = () => { if (stack.length) { out.push(listHtml(stack[0].list)); stack = []; } };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) { // fenced code
      flushPara(); flushList();
      const code = [];
      for (i++; i < lines.length && !/^\s*```/.test(lines[i]); i++) code.push(lines[i]);
      out.push(`<pre><code>${esc(code.join('\n'))}</code></pre>`);
      continue;
    }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    if (isTableRow(line) && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flushPara(); flushList();
      const head = cells(line);
      const rows = [];
      for (i += 2; i < lines.length && isTableRow(lines[i]); i++) rows.push(cells(lines[i]));
      i--;
      out.push(`<div class="howto-table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    const m = ITEM.exec(line);
    if (m) {
      flushPara();
      const indent = m[1].length;
      const ordered = /\d/.test(m[2]);
      const item = { text: m[3], children: [] };
      while (stack.length && stack[stack.length - 1].indent > indent) stack.pop();
      const top = stack[stack.length - 1];
      if (top && top.indent === indent && top.list.ordered !== ordered) stack.pop(); // another kind of list at the same level
      const cur = stack[stack.length - 1];
      if (cur && cur.indent === indent) cur.list.items.push(item);
      else {
        const list = { ordered, start: ordered ? parseInt(m[2], 10) : 1, items: [item] };
        if (cur) cur.list.items[cur.list.items.length - 1].children.push(list);
        stack.push({ indent, list });
      }
      continue;
    }
    if (stack.length && /^\s+\S/.test(line)) { // a wrapped line of the last list item
      const top = stack[stack.length - 1].list;
      top.items[top.items.length - 1].text += ` ${line.trim()}`;
      continue;
    }
    flushList();
    para.push(line.trim());
  }
  flushPara(); flushList();
  return out.join('\n');
}

/** The body of every heading in the README: [{ level, title, lines[] }] (a body ends at the next heading of any level). */
function parseHeadings(text) {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const found = [];
  let cur = null;
  let fenced = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) fenced = !fenced;
    const h = !fenced && /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (h) { cur = { level: h[1].length, title: h[2], lines: [] }; found.push(cur); } else if (cur) cur.lines.push(line);
  }
  return found;
}

/** Only an address of this shape goes into the page's text (an http(s) origin and the callback path of its own side): nothing else is ever written into a code span. */
const REDIRECT_URI = (side) => new RegExp(`^https?://[A-Za-z0-9.:[\\]-]+/oauth/callback/${side}$`);

/** The "Redirect URI" step of the Connected App list, with this server's two addresses in place of the general wording. */
function withRedirectUris(lines, uris) {
  if (!uris || !REDIRECT_URI('source').test(String(uris.source)) || !REDIRECT_URI('target').test(String(uris.target))) return lines;
  return lines.flatMap((l) => {
    const m = /^(\d+)\.\s+Redirect URI:/.exec(l);
    if (!m) return [l];
    return [
      `${m[1]}. Redirect URI: register these two addresses, one on each org's Connected App. They must match exactly: same scheme, host and path, no trailing slash.`,
      `   - US cloud org's app: \`${uris.source}\``,
      `   - Hyperforce region org's app: \`${uris.target}\``,
    ];
  });
}

/**
 * The sections of the page, in README order: [{ id, level, title, html }]. Throws if README.md can't be read.
 * `redirectUris` ({ source, target }): this server's redirect URIs, shown in the Connected App steps (the README itself holds no real address).
 */
function sections(file = README, { redirectUris = null } = {}) {
  const text = fs.readFileSync(file, 'utf8');
  const headings = parseHeadings(text);
  const out = [];
  for (const want of SECTIONS) {
    const h = headings.find((x) => x.level === want.level && x.title === want.title);
    if (!h) continue; // the test suite fails if a listed section is missing from the README
    let lines = h.lines.filter((l) => !(want.dropLines || []).some((re) => re.test(l)));
    if (want.redirectUris) lines = withRedirectUris(lines, redirectUris);
    const body = lines.join('\n');
    out.push({ id: anchorId(want.title), level: want.level, title: want.title, html: render(body) });
  }
  return out;
}

module.exports = { SECTIONS, sections, render, inline, anchorId, parseHeadings, README };
