#!/usr/bin/env node
// Checks the Subresource Integrity hashes pinned for the Gravity files the widget loads from the
// Gravity CDN: GRAVITY_SRI in assets/wap-chat.js (every file) and GRAVITY_STYLESHEET_SRI in
// includes/class-chat-widget.php (the brand stylesheets). Each file is downloaded at the pinned
// GRAVITY_VERSION and hashed.
//
// Usage: node scripts/gravity-sri.mjs           exits 1 if a pinned hash is wrong
//        node scripts/gravity-sri.mjs --write   rewrites the wrong hashes in both files
//
// After a Gravity bump, or after adding a key (an icon path, a brand) with any placeholder hash,
// run it with --write and review the diff.
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const js = new URL('../assets/wap-chat.js', import.meta.url);
const php = new URL('../includes/class-chat-widget.php', import.meta.url);
const write = process.argv.includes('--write');

let jsSource = readFileSync(js, 'utf8');
let phpSource = readFileSync(php, 'utf8');

const version = /const GRAVITY_VERSION = '([^']+)'/.exec(jsSource)?.[1];
const jsBlock = /const GRAVITY_SRI = \{([\s\S]*?)\n {4}\};/.exec(jsSource)?.[1];
const phpBlock = /private const GRAVITY_STYLESHEET_SRI = \[([\s\S]*?)\n {4}\];/.exec(phpSource)?.[1];
if (!version || !jsBlock || !phpBlock) {
    console.error('GRAVITY_VERSION, GRAVITY_SRI or GRAVITY_STYLESHEET_SRI not found; update scripts/gravity-sri.mjs.');
    process.exit(1);
}

const base = `https://gravity.group-cdn.one/${version}/`;
const pinned = [
    ...[...jsBlock.matchAll(/'([^']+)':\s*'([^']*)'/g)].map((m) => ({ file: 'wap-chat.js', path: m[1], hash: m[2] })),
    ...[...phpBlock.matchAll(/'([^']+)'\s*=>\s*'([^']*)'/g)].map((m) => ({ file: 'class-chat-widget.php', path: `css/brands/${m[1]}.min.css`, hash: m[2], brand: m[1] })),
];

const actual = {};
let wrong = 0;
for (const entry of pinned) {
    if (!(entry.path in actual)) {
        const response = await fetch(base + entry.path);
        // An unknown path can answer 200 with a few bytes; a real Gravity file is larger.
        const body = Buffer.from(await response.arrayBuffer());
        if (!response.ok || body.length < 64) {
            console.error(`${base}${entry.path}: HTTP ${response.status}, ${body.length} bytes. Not a Gravity file.`);
            process.exit(1);
        }
        actual[entry.path] = 'sha384-' + createHash('sha384').update(body).digest('base64');
    }
    const hash = actual[entry.path];
    if (hash === entry.hash) continue;
    wrong++;
    console.log(`${entry.file} ${entry.path}: ${entry.hash || '(empty)'} -> ${hash}`);
    if (entry.brand) {
        phpSource = phpSource.replace(`'${entry.brand}' => '${entry.hash}'`, `'${entry.brand}' => '${hash}'`);
    } else {
        jsSource = jsSource.replace(`'${entry.path}': '${entry.hash}'`, `'${entry.path}': '${hash}'`);
    }
}

if (!wrong) {
    console.log(`All ${pinned.length} Gravity ${version} hashes match.`);
} else if (write) {
    writeFileSync(js, jsSource);
    writeFileSync(php, phpSource);
    console.log(`Rewrote ${wrong} hash(es). Run py-backend/scripts/sync_wap_client_assets.sh for the backend's wap-chat.js copy.`);
} else {
    console.error(`${wrong} hash(es) do not match Gravity ${version}. Run with --write.`);
    process.exit(1);
}
