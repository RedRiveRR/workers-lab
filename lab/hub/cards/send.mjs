#!/usr/bin/env node
// Run by .github/workflows/cards.yml: asks the hub which posts wait for a card, renders each and hands it back.
// The job proves who it is with GitHub's short-lived identity token; no secret is stored anywhere.
import { drawCard, HEIGHT, WIDTH } from './render/draw.js';
import { encodePng } from './render/png.js';

const HUB = 'https://workers.qrofessor.com/m/hub/card';
const { ACTIONS_ID_TOKEN_REQUEST_URL: url, ACTIONS_ID_TOKEN_REQUEST_TOKEN: request } = process.env;
if (!url || !request) throw new Error('no identity token: the job needs `permissions: id-token: write`');

async function call(input, init = {}) {
  const res = await fetch(input, { ...init, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`${init.method ?? 'GET'} answered ${res.status}`);
  return res.json();
}

const { value } = await call(`${url}&audience=workers-lab-hub`, { headers: { authorization: `Bearer ${request}` } });
const authorization = `Bearer ${value}`;

// GitHub's webhook may reach the hub a little after this job starts; a catch-up run does not wait
const attempts = process.env.GITHUB_EVENT_NAME === 'schedule' ? 1 : 6;
let cards = [];
for (let attempt = 0; attempt < attempts && !cards.length; attempt++) {
  if (attempt) await new Promise((resolve) => setTimeout(resolve, 10_000));
  ({ cards } = await call(HUB, { headers: { authorization } }));
}

let failed = 0;
for (const card of cards) {
  try {
    const png = encodePng(drawCard(card.template, card.props), WIDTH, HEIGHT);
    const { sent } = await call(`${HUB}?key=${encodeURIComponent(card.key)}`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'image/png' },
      body: png,
    });
    console.log(`${card.template}: ${sent ? 'sent' : 'already sent'}`);
  } catch (error) {
    failed++; // the hub sends this one as text later
    console.error(`${card.template}: ${error.message}`);
  }
}
console.log(`${cards.length} waiting, ${failed} failed`);
if (failed) process.exitCode = 1;
