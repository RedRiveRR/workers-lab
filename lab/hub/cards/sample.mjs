#!/usr/bin/env node
// Renders every card with the sample values in cards.json, using the same modules the workflow runs.
//   node lab/hub/cards/sample.mjs <output folder>
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { drawCard, HEIGHT, WIDTH } from './render/draw.js';
import { encodePng } from './render/png.js';

const out = process.argv[2];
if (!out) throw new Error('usage: node lab/hub/cards/sample.mjs <output folder>');
mkdirSync(out, { recursive: true });
const samples = JSON.parse(readFileSync(new URL('cards.json', import.meta.url), 'utf8'));
for (const [name, props] of Object.entries(samples)) {
  const start = performance.now();
  const png = encodePng(drawCard(name, props), WIDTH, HEIGHT);
  writeFileSync(join(out, `${name}.png`), png);
  console.log(`${name}: ${Math.round(performance.now() - start)} ms, ${Math.round(png.length / 1024)} KB`);
}
