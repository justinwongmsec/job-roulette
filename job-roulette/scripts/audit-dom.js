/*
 * Static cross-check: make sure every DOM id the client touches actually
 * exists in the HTML, and that no Firebase/AI-Studio remnants survived.
 *
 *   node scripts/audit-dom.js
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
const app = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');

const declared = new Set();
for (const m of html.matchAll(/id="([^"]+)"/g)) declared.add(m[1]);

const referenced = new Set();
for (const m of app.matchAll(/getElementById\(\s*'([^']+)'/g)) referenced.add(m[1]);
for (const m of app.matchAll(/\$\(\s*'([^']+)'\s*\)/g)) referenced.add(m[1]);

const missing = [...referenced].filter((id) => !declared.has(id)).sort();
const unused = [...declared].filter((id) => !referenced.has(id)).sort();

let problems = 0;

console.log(`HTML declares ${declared.size} ids; app.js reads ${referenced.size}.`);
if (missing.length) {
  problems++;
  console.log('MISSING (app.js would silently get null):', missing.join(', '));
} else {
  console.log('OK: every id referenced by app.js exists in index.html');
}

// Ids that are only touched through querySelector / delegation are fine.
console.log(`HTML ids not referenced by name (${unused.length}): ${unused.join(', ') || 'none'}`);

const selectors = [...new Set([...app.matchAll(/querySelector(?:All)?\(\s*[`'"]([^`'"]+)[`'"]/g)].map((m) => m[1]))];
console.log('selectors used:', selectors.join(' | ') || '(none)');

const banned = ['__firebase_config', '__app_id', '__initial_auth_token', 'gstatic.com/firebasejs', 'initializeApp', 'signInAnonymously', 'onSnapshot'];
// README.md intentionally quotes these token names when explaining the migration.
for (const file of ['server.js', 'public/index.html', 'public/app.js', 'public/styles.css', 'package.json']) {
  const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const hits = banned.filter((token) => text.includes(token));
  if (hits.length) {
    problems++;
    console.log(`LEFTOVER in ${file}: ${hits.join(', ')}`);
  }
}
console.log('Firebase/AI-Studio remnants: none' + (problems ? ' — but see above' : ''));

// External dependencies should be limited to the two CDN imports we deliberately keep.
const externals = [...new Set([...html.matchAll(/(?:src|href)="(https?:\/\/[^"]+)"/g)].map((m) => m[1].split('/')[2]))];
console.log('external origins referenced:', externals.join(', ') || '(none)');

process.exit(problems ? 1 : 0);
