import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { inflateSync } from 'node:zlib';
import { drawCard, HEIGHT, WIDTH } from '../../cards/render/draw.js';
import { encodePng } from '../../cards/render/png.js';

const samples = JSON.parse(readFileSync(new URL('../../cards/cards.json', import.meta.url)));

test('every card renders to a valid PNG well under the upload limit', () => {
  for (const [name, props] of Object.entries(samples)) {
    const png = encodePng(drawCard(name, props), WIDTH, HEIGHT);
    const view = new DataView(png.buffer);
    assert.deepEqual([view.getUint32(16), view.getUint32(20)], [WIDTH, HEIGHT]);
    assert.equal(inflateSync(png.slice(41, 41 + view.getUint32(33))).length, (WIDTH * 3 + 1) * HEIGHT);
    assert.ok(png.length < 1024 * 1024, `${name}: ${png.length} bytes`);
  }
});

test('a missing optional value leaves its part out', () => {
  const props = { kind_label: 'OPENED', number: '1', title_line1: 'Türkçe ışığı', author: 'a', date: '12 Dec 2026' };
  const at = (500 * WIDTH + 90) * 3 + 2; // inside the task badge
  assert.notEqual(drawCard('pr', { ...props, task_id: 'WRK-03' })[at], drawCard('pr', props)[at]);
});
