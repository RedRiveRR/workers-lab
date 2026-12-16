#!/usr/bin/env node
/**
 * Scans repository files for secrets, tokens, private keys, committed env files,
 * and student numbers. Exits non-zero on any finding.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const RULES = [
  {
    name: 'telegram-bot-token',
    regex: /\b[0-9]{8,10}:[A-Za-z0-9_-]{35,}\b/,
  },
  {
    name: 'private-key',
    regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----/,
  },
  {
    name: 'github-token',
    regex: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{36,}\b|\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
  },
  {
    name: 'aws-access-key',
    regex: /\bAKIA[0-9A-Z]{16}\b/,
  },
  {
    name: 'slack-token',
    regex: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/,
  },
  {
    name: 'cloudflare-api-token-assignment',
    // CF_API_TOKEN (bots) and CLOUDFLARE_API_TOKEN (Wrangler's own variable), as `=` or as `:` (JSON, YAML)
    regex: /\b(?:CF|CLOUDFLARE)_API_TOKEN["']?\s*[:=]\s*["']?(?!REPLACE_WITH_|YOUR_)[A-Za-z0-9_-]{32,}["']?/,
  },
  {
    name: 'student-number-kvkk',
    regex: /\b2[0-9]{9}\b/,
    onlyIn: /^(reservations|bots)\//,
  },
];

const FORBIDDEN_FILES = [
  /(^|\/)\.env$/,
  /(^|\/)\.env\.local$/,
  /(^|\/)\.dev\.vars$/,
  /(^|\/)\.tgcloud$/,
];

const SKIP_DIRS = new Set(['node_modules', '.git', '.wrangler', '.local-setup', 'dist']);

function listFiles(args) {
  const filesIdx = args.indexOf('--files');
  if (filesIdx !== -1 && args[filesIdx + 1]) {
    return args[filesIdx + 1]
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  const raw = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], {
    cwd: root,
    encoding: 'utf8',
  });
  return raw.split('\0').filter(Boolean);
}

const files = listFiles(process.argv.slice(2));
const findings = [];

for (const relRaw of files) {
  const rel = relRaw.replace(/\\/g, '/');
  const firstSeg = rel.split('/')[0];
  if (SKIP_DIRS.has(firstSeg)) continue;

  for (const pat of FORBIDDEN_FILES) {
    if (pat.test(rel)) {
      findings.push(`${rel}:1: forbidden-secret-file (must not be committed)`);
    }
  }

  const abs = resolve(root, rel);
  if (!existsSync(abs)) continue;
  // Skip binary-ish extensions
  if (/\.(png|jpg|jpeg|gif|webp|ico|woff2?|pdf|mp4)$/i.test(rel)) continue;

  let text;
  try {
    text = readFileSync(abs, 'utf8');
  } catch {
    continue;
  }

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    for (const rule of RULES) {
      if (rule.onlyIn && !rule.onlyIn.test(rel)) continue;
      if (rule.regex.test(line)) {
        findings.push(`${rel}:${i + 1}: ${rule.name}`);
      }
    }
  }
}

if (findings.length > 0) {
  console.error(`scan-secrets: found ${findings.length} issue(s):`);
  for (const f of findings) console.error(`  - ${f}`);
  process.exit(1);
}

console.log(`scan-secrets: clean (${files.length} file(s) scanned)`);
