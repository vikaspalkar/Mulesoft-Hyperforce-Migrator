'use strict';
// The "How to use" page (lib/howto.js): which README sections it shows, what it leaves out, and that the renderer is safe.
const assert = require('assert');
const fs = require('fs');
const howto = require('../lib/howto');

const step = (m) => console.log('•', m);

// ---- the sections, in README order
const secs = howto.sections();
const titles = secs.map((s) => s.title);
assert.deepStrictEqual(titles, [
  'Hyperforce Migrator',
  'Signing in',
  'The control plane URL',
  'Create the Connected App that acts on behalf of a user (in each org)',
  'Redeploy details',
], 'every listed README section is present, in order (a renamed README heading fails here)');
assert.ok(secs.every((s) => s.html.trim().length > 0), 'no section is empty');
assert.strictEqual(new Set(secs.map((s) => s.id)).size, secs.length, 'section ids are unique');
step(`sections: ${titles.length} (${secs.map((s) => s.id).join(', ')})`);

// ---- left out on purpose
const all = secs.map((s) => s.html).join('\n');
const by0 = (t) => secs.find((s) => s.title === t).html;
assert.ok(!/full matrix lives/i.test(all), 'the "full matrix lives in lib/capabilities.js" line is dropped');
assert.ok(!titles.includes('Service credential mode'), 'the service credential setup section is not shown');
assert.ok(!titles.includes('Run it') && !/npm install/.test(all), '"Run it" is not part of the page');
assert.ok(!titles.includes('What is automated and what is manual'), 'what is automated is on the Overview, not repeated here');
// Short on purpose: these notes stay in the README (for the people who read it there) but are not part of the page
for (const gone of [/user-mode run may do/, /Organization Administrator of the org, not a personal account/, /refuses it on <code>\/accounts\/api\/me<\/code>/, /Why a Connected App at all/, /window comes back with an error/, /code is exchanged on the server/, /Checks on every sign-in/, /belongs to the configured root org/, /loads the business group hierarchy/]) assert.ok(!gone.test(all), `left off the page: ${gone}`);
const readme = fs.readFileSync(howto.README, 'utf8');
assert.ok(/Why a Connected App at all/.test(readme) && /Checks on every sign-in/.test(readme) && /What is automated and what is manual/.test(readme), 'but the README itself still has them');
assert.ok(/Each control plane needs its own account/.test(by0('Signing in')) && /Other ways to sign in/.test(all) && /Signing out/.test(all), 'what was not asked to go is still there');
step('left out: the full-matrix line, Service credential mode, Run it, What is automated, the long notes on sign-in');

// ---- content that must survive the rendering
const by = (t) => secs.find((s) => s.title === t).html;
assert.ok(/<table>/.test(by('Signing in')) && /<th>Mode<\/th>/.test(by('Signing in')), 'the sign-in modes table is a table');
assert.ok(/<table>/.test(by('Redeploy details')) && /Replica size/.test(by('Redeploy details')), 'the redeploy table is a table');
assert.ok(/<ol>/.test(by('Create the Connected App that acts on behalf of a user (in each org)')) && /<ol start="5">/.test(by('Create the Connected App that acts on behalf of a user (in each org)')), 'the numbered steps resume at 5 after the notes');
const nested = howto.render('- one\n  - inner a\n  - inner b\n- two');
assert.ok(/<ul><li>one<ul><li>inner a<\/li><li>inner b<\/li><\/ul><\/li><li>two<\/li><\/ul>/.test(nested), 'nested bullets stay nested: ' + nested);
assert.ok(!/\*\*[A-Za-z]/.test(all.replace(/<code>[^<]*<\/code>/g, '')), 'no unrendered bold markers outside code');
assert.ok(/<a href="#howto-signing-in">Signing in<\/a>/.test(howto.render('See [Signing in](#signing-in).')), 'an in-page README link points at the section on this page');
step('tables, resumed numbered list, nested bullets and in-page links render');

// ---- the Connected App step shows this server's own redirect URIs (from its settings, not from the README)
const CA = 'Create the Connected App that acts on behalf of a user (in each org)';
assert.ok(/127\.0\.0\.1:&lt;port&gt;|127\.0\.0\.1:<port>/.test(by(CA).replace(/<code>|<\/code>/g, '')) || /127\.0\.0\.1/.test(by(CA)), 'with no addresses given, the general wording stays');
const uris = { source: 'https://migrator.example.invalid/oauth/callback/source', target: 'https://migrator.example.invalid/oauth/callback/target' };
const withUris = howto.sections(undefined, { redirectUris: uris }).find((x) => x.title === CA).html;
const step3 = /<li>Redirect URI:.*?<\/ul><\/li>/s.exec(withUris);
assert.ok(step3 && /<ul><li>US cloud org&#39;s app: <code>https:\/\/migrator\.example\.invalid\/oauth\/callback\/source<\/code><\/li><li>Hyperforce region org&#39;s app: <code>https:\/\/migrator\.example\.invalid\/oauth\/callback\/target<\/code><\/li><\/ul>/.test(step3[0]), 'both addresses sit inside step 3: ' + (step3 && step3[0]));
assert.ok(!/127\.0\.0\.1/.test(step3[0]), 'in place of the 127.0.0.1 wording');
assert.ok(/<ol start="5">/.test(withUris) && (withUris.match(/<li>Scopes:/g) || []).length === 1, 'the other steps and the numbering are unchanged');
for (const bad of [{ source: 'javascript:alert(1)', target: uris.target }, { source: uris.source, target: 'https://x.example.invalid/<b>/oauth/callback/target' }, { source: uris.source }, { source: 'https://x.example.invalid/oauth/callback/target', target: uris.target }, null, 'text']) {
  const html = howto.sections(undefined, { redirectUris: bad }).find((x) => x.title === CA).html;
  assert.ok(/127\.0\.0\.1/.test(html) && !/<li>US cloud org/.test(html), `an address of the wrong shape is never written into the page: ${JSON.stringify(bad)}`);
}
step('Connected App step 3: this server\'s two redirect URIs in place, nothing written for a malformed address');

// ---- the page never shows a secret-looking value (the README holds only placeholders)
assert.ok(!/(client_?secret|token)["']?\s*[:=]\s*["'][^"'<]{8,}/i.test(all), 'no secret assignment in the rendered page');

// ---- the renderer escapes HTML and refuses unsafe links
const evil = howto.render('A <script>alert(1)</script> & "q"\n\n- [x](javascript:alert(1))\n- [ok](https://example.invalid/a) and `<b>code</b>`\n\n| a | b |\n|---|---|\n| <img src=x onerror=1> | **bold** |');
assert.ok(!/<script|<img|javascript:/i.test(evil), 'raw HTML and javascript: links are neutralised: ' + evil);
assert.ok(/&lt;script&gt;/.test(evil) && /&lt;img/.test(evil), 'markup is escaped, not removed');
assert.ok(/<a href="https:\/\/example\.invalid\/a" target="_blank" rel="noopener noreferrer">ok<\/a>/.test(evil), 'https links open safely in a new tab');
assert.ok(/<code>&lt;b&gt;code&lt;\/b&gt;<\/code>/.test(evil), 'code spans are escaped and not interpreted');
step('renderer: HTML escaped, javascript: links dropped, https links get rel=noopener');

// ---- a missing README gives the route a clean failure (the file stays in the release zip: it is not export-ignored)
assert.throws(() => howto.sections('/nonexistent/README.md'));
// (a published copy of the app has no .gitattributes: it is itself left out of the release tree)
const attrs = require('path').join(__dirname, '..', '.gitattributes');
if (fs.existsSync(attrs)) assert.ok(!/^README\.md\b.*export-ignore/m.test(fs.readFileSync(attrs, 'utf8')), 'README.md ships in the release zip');

console.log('howto.test.js: all checks passed');
