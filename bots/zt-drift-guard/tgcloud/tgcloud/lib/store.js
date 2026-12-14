import { db, kv } from 'sdk';
import { rules } from '../schema.js';

/** kv keys: written only when an admin imports or changes settings, never per request. */
export const RULESET_KEY = 'zt:ruleset'; // { importedBy, importedAt, count }
export const SETTINGS_KEY = 'zt:settings'; // { proxyTcp, tlsDecrypt, updatedBy, updatedAt } — true | false | null

export const now = () => Math.floor(Date.now() / 1000);

const toRow = (r) => ({ ...r, enabled: r.enabled ? 1 : 0, filters: JSON.stringify(r.filters) });
const fromRow = (r) => ({ ...r, enabled: r.enabled === 1, filters: JSON.parse(r.filters), devicePosture: r.devicePosture ?? '' });

export async function loadPosture() {
  const list = (await db.select().from(rules).all()).map(fromRow).sort((a, b) => a.precedence - b.precedence || a.id.localeCompare(b.id));
  const s = (await kv.get(SETTINGS_KEY)) ?? {};
  return { rules: list, proxyTcp: s.proxyTcp ?? null, tlsDecrypt: s.tlsDecrypt ?? null };
}

/** Replaces the whole ruleset: a partial import would mix two versions of the configuration. */
export async function saveRuleset(list, userId) {
  await db.delete(rules).run();
  const rows = list.map(toRow);
  for (let i = 0; i < rows.length; i += 25) await db.insert(rules).values(rows.slice(i, i + 25)).run();
  await kv.set(RULESET_KEY, { importedBy: userId, importedAt: now(), count: list.length });
}
