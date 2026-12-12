/**
 * Draws a card to RGB pixels: the shared background, then the rectangles, lines and text of its layout.
 * Telegram does not take SVG photos and Node has no canvas, so shapes are filled scanline by scanline.
 */
import { ADVANCE, GLYPHS, UNITS } from './font.js';
import { LAYOUTS } from './layouts.js';

export const WIDTH = 1280;
export const HEIGHT = 640;
const SAMPLES = 4; // vertical samples per pixel; horizontal coverage is exact

const rgb = (hex) => {
  const h = hex.length === 4 ? hex.replace(/[0-9a-f]/gi, '$&$&') : hex;
  return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
};

/** The background every template shares: a diagonal gradient, a glow in the top right and a faint grid. */
function background() {
  const pixels = new Uint8Array(WIDTH * HEIGHT * 3);
  let p = 0;
  for (let y = 0; y < HEIGHT; y++) {
    for (let x = 0; x < WIDTH; x++) {
      const t = (x / WIDTH + y / HEIGHT) / 2;
      const glow = 0.16 * Math.max(0, 1 - Math.sqrt((x - 1130) ** 2 + (y - 190) ** 2) / 500);
      const grid = x % 48 === 0 || y % 48 === 0 ? 0.03 : 0;
      for (const [from, to, light] of [[15, 23, 78], [20, 31, 168], [27, 42, 255]]) {
        const base = (from + (to - from) * t) * (1 - glow) + light * glow;
        pixels[p++] = base + (255 - base) * grid + 0.5;
      }
    }
  }
  return pixels;
}

/** Fills closed contours (nonzero winding) with one colour. */
function fill(pixels, contours, color, opacity = 1) {
  const edges = [];
  let minX = WIDTH, maxX = 0, minY = HEIGHT, maxY = 0;
  for (const points of contours) {
    for (let i = 0; i < points.length; i++) {
      const [ax, ay] = points[i];
      const [bx, by] = points[(i + 1) % points.length];
      minX = Math.min(minX, ax); maxX = Math.max(maxX, ax); minY = Math.min(minY, ay); maxY = Math.max(maxY, ay);
      if (ay !== by) edges.push(ay < by ? [ax, ay, bx, by, 1] : [bx, by, ax, ay, -1]);
    }
  }
  const left = Math.max(0, Math.floor(minX));
  const right = Math.min(WIDTH, Math.ceil(maxX));
  if (right <= left) return;
  const coverage = new Float32Array(right - left);
  for (let y = Math.max(0, Math.floor(minY)); y < Math.min(HEIGHT, Math.ceil(maxY)); y++) {
    coverage.fill(0);
    for (let s = 0; s < SAMPLES; s++) {
      const line = y + (s + 0.5) / SAMPLES;
      const hits = [];
      for (const [ax, ay, bx, by, direction] of edges) {
        if (line >= ay && line < by) hits.push([ax + ((line - ay) * (bx - ax)) / (by - ay), direction]);
      }
      hits.sort((a, b) => a[0] - b[0]);
      let winding = 0;
      let start = 0;
      for (const [x, direction] of hits) {
        if (winding === 0) start = x;
        winding += direction;
        if (winding !== 0) continue;
        const from = Math.max(left, start);
        const to = Math.min(right, x);
        for (let px = Math.floor(from); px < to; px++) {
          coverage[px - left] += (Math.min(to, px + 1) - Math.max(from, px)) / SAMPLES;
        }
      }
    }
    for (let i = 0; i < coverage.length; i++) {
      const alpha = Math.min(1, coverage[i]) * opacity;
      if (!alpha) continue;
      const p = (y * WIDTH + left + i) * 3;
      for (let c = 0; c < 3; c++) pixels[p + c] += (color[c] - pixels[p + c]) * alpha + 0.5;
    }
  }
}

/** All contours turn the same way, so overlapping pieces of one stroke merge. */
function turned(points) {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const [ax, ay] = points[i];
    const [bx, by] = points[(i + 1) % points.length];
    area += ax * by - bx * ay;
  }
  return area < 0 ? points.slice().reverse() : points;
}

/** A polyline as filled pieces: one quad per segment and a miter wedge at each corner. */
function strokeContours({ points, closed }, width, square) {
  const half = width / 2;
  const line = closed ? [...points, points[0], points[1]] : points;
  const segments = [];
  for (let i = 0; i + 1 < line.length; i++) {
    const [ax, ay] = line[i];
    const [bx, by] = line[i + 1];
    const length = Math.sqrt((bx - ax) ** 2 + (by - ay) ** 2);
    if (length) segments.push({ a: line[i], b: line[i + 1], u: [(bx - ax) / length, (by - ay) / length] });
  }
  const out = segments.map(({ a, b, u }, i) => {
    const before = square && !closed && i === 0 ? half : 0;
    const after = square && !closed && i === segments.length - 1 ? half : 0;
    const [nx, ny] = [-u[1] * half, u[0] * half];
    const [sx, sy] = [a[0] - u[0] * before, a[1] - u[1] * before];
    const [ex, ey] = [b[0] + u[0] * after, b[1] + u[1] * after];
    return turned([[sx + nx, sy + ny], [ex + nx, ey + ny], [ex - nx, ey - ny], [sx - nx, sy - ny]]);
  });
  for (let i = 0; i + 1 < segments.length; i++) {
    const { b: corner, u } = segments[i];
    const v = segments[i + 1].u;
    const cross = u[0] * v[1] - u[1] * v[0];
    if (!cross) continue;
    const side = cross > 0 ? -half : half; // the outer side of the turn
    const p = [corner[0] - u[1] * side, corner[1] + u[0] * side];
    const q = [corner[0] - v[1] * side, corner[1] + v[0] * side];
    const t = ((q[0] - p[0]) * v[1] - (q[1] - p[1]) * v[0]) / cross;
    out.push(turned([corner, p, [p[0] + u[0] * t, p[1] + u[1] * t], q]));
  }
  return out;
}

function roundedRect(x, y, w, h, r) {
  if (r <= 0) return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
  const points = [];
  const corners = [[x + w - r, y + r, -0.5], [x + w - r, y + h - r, 0], [x + r, y + h - r, 0.5], [x + r, y + r, 1]];
  for (const [cx, cy, start] of corners) {
    for (let i = 0; i <= 6; i++) {
      const angle = (start + i / 12) * Math.PI;
      points.push([cx + r * Math.cos(angle), cy + r * Math.sin(angle)]);
    }
  }
  return points;
}

/** The contours of one glyph at `x`, `baseline`. */
function glyph(outline, x, baseline, scale) {
  const contours = [];
  let points = [];
  for (const [, command, args] of outline.matchAll(/([MLQZ])([^MLQZ]*)/g)) {
    const n = args.trim().split(' ').map(Number);
    const at = (i) => [x + n[i] * scale, baseline - n[i + 1] * scale];
    if (command === 'M') points = [at(0)];
    else if (command === 'L') points.push(at(0));
    else if (command === 'Q') {
      const [ax, ay] = points[points.length - 1];
      const [cx, cy] = at(0);
      const [bx, by] = at(2);
      for (let i = 1; i <= 6; i++) {
        const t = i / 6;
        points.push([
          (1 - t) ** 2 * ax + 2 * (1 - t) * t * cx + t * t * bx,
          (1 - t) ** 2 * ay + 2 * (1 - t) * t * cy + t * t * by,
        ]);
      }
    } else contours.push(points);
  }
  return contours;
}

function text(pixels, op, value) {
  const chars = Array.from(value.normalize('NFC'));
  const advance = (ADVANCE * op.size) / UNITS + op.spacing;
  const width = chars.length * advance;
  let x = op.anchor === 'end' ? op.x - width : op.anchor === 'middle' ? op.x - width / 2 : op.x;
  const table = GLYPHS[op.weight];
  const color = rgb(op.fill);
  for (const char of chars) {
    const outline = table[char] ?? table['?'];
    if (outline) fill(pixels, glyph(outline, x, op.y, op.size / UNITS), color);
    x += advance;
  }
}

const present = (value) => value !== undefined && value !== null && value !== '' && value !== false;

/** RGB pixels of `template` filled with `props`. Parts whose optional value is missing are left out. */
export function drawCard(template, props) {
  const layout = LAYOUTS[template];
  if (!layout) throw new Error(`unknown card ${template}`);
  const pixels = background();
  for (const op of layout) {
    if (op.if && !present(props[op.if])) continue;
    if (op.op === 'text') {
      // one pass: a value that contains {{…}} is drawn as written
      text(pixels, op, op.text.replace(/\{\{(\w+)\}\}/g, (_, name) => String(props[name] ?? '')));
    } else if (op.op === 'rect') {
      if (op.stroke) fill(pixels, [roundedRect(op.x - 0.5, op.y - 0.5, op.w + 1, op.h + 1, op.r + 0.5)], rgb(op.stroke));
      const inset = op.stroke ? 0.5 : 0;
      fill(pixels, [roundedRect(op.x + inset, op.y + inset, op.w - 2 * inset, op.h - 2 * inset, op.r - inset)], rgb(op.fill));
    } else {
      const contours = op.paths.flatMap((path) => strokeContours(path, op.width, op.square));
      fill(pixels, contours, rgb(op.stroke), op.opacity);
    }
  }
  return pixels;
}
