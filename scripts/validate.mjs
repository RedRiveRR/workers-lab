#!/usr/bin/env node
/**
 * Validates all bots/<slug>/bot.json and reservations/<ID>.json files
 * against schema/bot.schema.json and schema/reservation.schema.json,
 * plus repository-level invariants (directory structure, no student numbers, no real IDs).
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { workspaceErrors } from './check-workspaces.mjs';
import { checkProject, tgcloudProjects } from './lib/tgcloud.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function loadJson(filePath) {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

function validateSchema(value, schema, path, errors) {
  if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      errors.push(`${path}: expected object`);
      return;
    }
    for (const req of schema.required ?? []) {
      if (!(req in value)) {
        errors.push(`${path}: missing required property "${req}"`);
      }
    }
    const props = schema.properties ?? {};
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!(key in props)) {
          errors.push(`${path}: unexpected property "${key}"`);
        }
      }
    }
    for (const [key, propSchema] of Object.entries(props)) {
      if (key in value) {
        validateSchema(value[key], propSchema, `${path}.${key}`, errors);
      }
    }
    return;
  }

  if (schema.type === 'array') {
    if (!Array.isArray(value)) {
      errors.push(`${path}: expected array`);
      return;
    }
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      errors.push(`${path}: expected at least ${schema.minItems} item(s)`);
    }
    if (schema.uniqueItems) {
      const seen = new Set();
      for (const item of value) {
        const key = JSON.stringify(item);
        if (seen.has(key)) {
          errors.push(`${path}: duplicate item ${key}`);
        }
        seen.add(key);
      }
    }
    if (schema.items) {
      value.forEach((item, i) => validateSchema(item, schema.items, `${path}[${i}]`, errors));
    }
    return;
  }

  if (schema.type === 'string') {
    if (typeof value !== 'string') {
      errors.push(`${path}: expected string`);
      return;
    }
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      errors.push(`${path}: length ${value.length} < minLength ${schema.minLength}`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      errors.push(`${path}: length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (schema.pattern !== undefined && !new RegExp(schema.pattern).test(value)) {
      errors.push(`${path}: "${value}" does not match pattern ${schema.pattern}`);
    }
    if (schema.enum !== undefined && !schema.enum.includes(value)) {
      errors.push(`${path}: "${value}" must be one of [${schema.enum.join(', ')}]`);
    }
  }
}

const STUDENT_ID_RE = /\b2[0-9]{9}\b/;
const HEX32_RE = /\b[a-f0-9]{32}\b/i;
// D1 database ids are UUIDs (with dashes), so the 32-hex check alone lets a real database_id through. Only the
// database_id field: a UUID elsewhere (a var, a comment) is not a Cloudflare resource id.
const D1_ID_RE = /["']?database_id["']?\s*:\s*["'][0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}["']/i;

const botSchema = loadJson(join(root, 'schema', 'bot.schema.json'));
const reservationSchema = loadJson(join(root, 'schema', 'reservation.schema.json'));

const errors = [];
let botCount = 0;
let reservationCount = 0;

// 1. Validate bots/<slug>/bot.json
const botsDir = join(root, 'bots');
if (existsSync(botsDir)) {
  const seenBotIds = new Map();
  for (const entry of readdirSync(botsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
    const slug = entry.name;
    const botDir = join(botsDir, slug);
    const manifestPath = join(botDir, 'bot.json');
    const rel = `bots/${slug}/bot.json`;

    if (!existsSync(manifestPath)) {
      errors.push(`${rel}: missing bot.json`);
      continue;
    }

    let manifest;
    try {
      manifest = loadJson(manifestPath);
    } catch (err) {
      errors.push(`${rel}: invalid JSON (${err.message})`);
      continue;
    }

    botCount += 1;
    validateSchema(manifest, botSchema, rel, errors);

    if (manifest.slug && manifest.slug !== slug) {
      errors.push(`${rel}: slug "${manifest.slug}" does not match directory "${slug}"`);
    }
    if (manifest.id) {
      if (seenBotIds.has(manifest.id)) {
        errors.push(`${rel}: duplicate bot id "${manifest.id}" (already in ${seenBotIds.get(manifest.id)})`);
      } else {
        seenBotIds.set(manifest.id, rel);
      }
    }
    if (manifest.author?.name && STUDENT_ID_RE.test(manifest.author.name)) {
      errors.push(`${rel}: author.name must not contain a student number`);
    }
    if (!existsSync(join(botDir, 'README.md'))) {
      errors.push(`bots/${slug}/README.md: missing README.md`);
    }

    for (const platform of manifest.platforms ?? []) {
      const pDir = join(botDir, platform);
      if (!existsSync(pDir)) {
        errors.push(`bots/${slug}/${platform}/: declared in platforms but directory is missing`);
        continue;
      }
      if (platform === 'workers') {
        for (const reqFile of ['module.ts', 'worker.ts', 'wrangler.jsonc']) {
          if (!existsSync(join(pDir, reqFile))) {
            errors.push(`bots/${slug}/workers/${reqFile}: missing required file`);
          }
        }
        const wranglerPath = join(pDir, 'wrangler.jsonc');
        if (existsSync(wranglerPath)) {
          const wText = readFileSync(wranglerPath, 'utf8');
          if (HEX32_RE.test(wText)) {
            errors.push(`bots/${slug}/workers/wrangler.jsonc: contains a 32-hex Cloudflare resource ID (use REPLACE_WITH_... placeholders)`);
          }
          if (D1_ID_RE.test(wText)) {
            errors.push(`bots/${slug}/workers/wrangler.jsonc: contains a real D1 database_id (use REPLACE_WITH_... placeholders)`);
          }
        }
      }
      if (platform === 'tgcloud') {
        for (const reqFile of ['tgcloud.jsonc', 'tgcloud']) {
          if (!existsSync(join(pDir, reqFile))) {
            errors.push(`bots/${slug}/tgcloud/${reqFile}: missing required file or directory`);
          }
        }
      }
    }
  }
}

// 2. Validate reservations/<ID>.json
const resDir = join(root, 'reservations');
// open tracks take one file per student: <ID>-<github>.json (the first holders keep <ID>.json)
const openIds = new Set(loadJson(join(root, 'tasks', 'tasks.json')).tasks.filter((t) => t.open).map((t) => t.id));
if (existsSync(resDir)) {
  const activeByAuthorTrack = new Map();
  for (const entry of readdirSync(resDir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith('_') || entry.name === 'README.md') continue;
    if (!entry.name.endsWith('.json')) {
      errors.push(`reservations/${entry.name}: unexpected non-JSON file`);
      continue;
    }
    const stem = entry.name.slice(0, -5);
    const resPath = join(resDir, entry.name);
    const rel = `reservations/${entry.name}`;

    let data;
    try {
      data = loadJson(resPath);
    } catch (err) {
      errors.push(`${rel}: invalid JSON (${err.message})`);
      continue;
    }

    reservationCount += 1;
    validateSchema(data, reservationSchema, rel, errors);

    const names = openIds.has(data.id) ? [`${data.id}-${data.github}`, data.id] : [data.id];
    if (data.id && !names.includes(stem)) {
      errors.push(`${rel}: the file must be named reservations/${names[0]}.json`);
    }
    if (data.id === 'WRK-00') {
      errors.push(`${rel}: WRK-00 is reserved for the instructor example and cannot be claimed`);
    }
    if ((data.name && STUDENT_ID_RE.test(data.name)) || (data.note && STUDENT_ID_RE.test(data.note))) {
      errors.push(`${rel}: student numbers are not allowed (KVKK)`);
    }
    if (data.github && data.id && data.status !== 'released') {
      const track = data.id.startsWith('WPT-') ? 'WPT' : 'WRK';
      const key = `${data.github.toLowerCase()}:${track}`;
      if (activeByAuthorTrack.has(key)) {
        errors.push(`${rel}: ${data.github} already has an active ${track} reservation (${activeByAuthorTrack.get(key)})`);
      } else {
        activeByAuthorTrack.set(key, data.id);
      }
    }
  }
}

// 3. Bot workspaces: nothing npm would fetch or run beyond the engine
errors.push(...workspaceErrors(root));

// 4. Telegram Serverless projects: only what the platform would accept
for (const project of tgcloudProjects(root)) errors.push(...checkProject(root, project));

if (errors.length > 0) {
  console.error(`Validation failed with ${errors.length} error(s):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}

console.log(`validate: ok (${botCount} bot(s), ${reservationCount} reservation(s))`);
