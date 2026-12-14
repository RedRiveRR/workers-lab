#!/usr/bin/env node
/**
 * Checks each bots/<slug>/{workers,tgcloud} workspace before npm installs it. A student cannot list packages in
 * the lockfile, so whatever a bot's package.json asks for would be fetched unpinned and its scripts would run.
 * No dependencies: CI runs this before the install.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// anything else (devDependencies, bin, overrides, directories, …) is refused
const KEYS = new Set(['name', 'version', 'description', 'private', 'type', 'scripts', 'dependencies']);
// npm runs these by itself during an install
const LIFECYCLE = new Set(['preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare']);

export function workspaceErrors(root) {
  const errors = [];
  const bots = join(root, 'bots');
  if (!existsSync(bots)) return errors;
  for (const slug of readdirSync(bots)) {
    for (const platform of ['workers', 'tgcloud']) {
      const dir = join(bots, slug, platform);
      const rel = `bots/${slug}/${platform}`;
      // npm builds a package that has this file, with or without a script
      if (existsSync(join(dir, 'binding.gyp'))) errors.push(`${rel}/binding.gyp: native builds are not allowed`);
      if (!existsSync(join(dir, 'package.json'))) continue;
      const file = `${rel}/package.json`;
      let pkg;
      try {
        pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
      } catch (err) {
        errors.push(`${file}: invalid JSON (${err.message})`);
        continue;
      }
      // a workspace is linked into node_modules under its name, so it must not pose as another package
      if (!new RegExp(`^@workers-lab/[a-z0-9-]+-${platform}$`).test(pkg?.name ?? '')) {
        errors.push(`${file}: name must be @workers-lab/<slug>-${platform}`);
      }
      for (const key of Object.keys(pkg ?? {})) {
        if (!KEYS.has(key)) errors.push(`${file}: "${key}" is not allowed in a bot package`);
      }
      for (const [name, version] of Object.entries(pkg?.dependencies ?? {})) {
        if (name !== '@workers-lab/engine' || version !== '*') {
          errors.push(`${file}: the only dependency allowed is "@workers-lab/engine": "*" (found ${name}@${version})`);
        }
      }
      for (const name of Object.keys(pkg?.scripts ?? {})) {
        if (LIFECYCLE.has(name)) errors.push(`${file}: the "${name}" script would run during install`);
      }
    }
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = workspaceErrors(resolve(fileURLToPath(import.meta.url), '..', '..'));
  if (errors.length) {
    console.error(`check-workspaces: failed:\n${errors.map((e) => `  - ${e}`).join('\n')}`);
    process.exit(1);
  }
  console.log('check-workspaces: ok');
}
