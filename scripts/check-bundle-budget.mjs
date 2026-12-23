#!/usr/bin/env node
// Fails when the production entry chunk (the JS the page loads before anything renders)
// is over budget. Reads dist/index.html for the initial <script src> tags, so it follows
// whatever webpack emitted rather than a filename pattern.
//
//   npm run build && npm run check:bundle            # default budget
//   BUNDLE_BUDGET_KIB=450 node scripts/check-bundle-budget.mjs [dist-dir]
//
// The budget is the ceiling to ratchet down, not a target: lazy-load (React.lazy / import())
// before raising it. See docs/ARCHITECTURE.md "Bundle budget".
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = resolve(process.argv[2] ?? join(root, 'dist'));
const budgetKiB = Number(process.env.BUNDLE_BUDGET_KIB ?? 500);

const html = readFileSync(join(distDir, 'index.html'), 'utf8');
// The HTML minifier drops attribute quotes, so accept src="x", src='x' and src=x.
const scripts = [...html.matchAll(/<script\b[^>]*\bsrc=["']?([^"'\s>]+)/g)].map((m) => m[1]);
if (scripts.length === 0) {
  console.error(`No <script src> in ${join(distDir, 'index.html')}: was the production build run?`);
  process.exit(2);
}

// publicPath may be "/" or a subpath such as "/flac-player/"; files sit directly under dist/.
const sizeOf = (src) => statSync(join(distDir, src.replace(/^.*\//, ''))).size;
let total = 0;
for (const src of scripts) {
  const kib = sizeOf(src) / 1024;
  total += kib;
  console.log(`${kib.toFixed(1).padStart(8)} KiB  ${src}`);
}
console.log(`${total.toFixed(1).padStart(8)} KiB  entry JS total (budget ${budgetKiB} KiB)`);

if (total > budgetKiB) {
  console.error(`Entry chunk is ${(total - budgetKiB).toFixed(1)} KiB over budget. Lazy-load something (React.lazy, import()) or justify raising BUNDLE_BUDGET_KIB.`);
  process.exit(1);
}
