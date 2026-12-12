import { cache, db, tasks } from 'sdk';
import { asc, eq } from 'sdk/db';
import { hubTasks, hubWatches } from '../schema.js';

const RAW = 'https://raw.githubusercontent.com/keyvanarasteh/workers-lab/master';
export const TASKS_URL = `${RAW}/tasks/tasks.json`;
// Built by CI from master and published to its own branch.
export const CATALOG_URL = 'https://raw.githubusercontent.com/keyvanarasteh/workers-lab/catalog/catalog.json';

/** Every task with its status from catalog.json (finished bots and reservations). */
export function mergeCatalog(taskFile, catalog) {
  const taken = new Map();
  for (const r of catalog.reservations ?? []) {
    if (r.status !== 'released') taken.set(r.id, { status: r.status, github: r.github });
  }
  for (const b of catalog.bots ?? []) taken.set(b.id, { status: 'done', github: b.author?.github });
  return (taskFile.tasks ?? []).map((t) => {
    // an open track is held by many: every name goes in one column, shown as "@a, @b"
    const takers = [...(catalog.reservations ?? []).filter((r) => r.status !== 'released'), ...(catalog.bots ?? []).map((b) => ({ id: b.id, github: b.author?.github }))]
      .filter((r) => r.id === t.id && r.github)
      .map((r) => r.github);
    const found = t.open ? { status: 'open', github: [...new Set(takers)].join(', @') || null } : taken.get(t.id);
    return {
      id: t.id,
      course: t.course,
      title: t.title,
      goal: t.goal,
      status: t.reservable === false ? 'example' : (found?.status ?? 'available'),
      github: found?.github ?? null,
    };
  });
}

export const listTasks = () => db.select().from(hubTasks).orderBy(asc(hubTasks.id)).all();

export const findTask = (id) => db.select().from(hubTasks).where(eq(hubTasks.id, id)).get();

export const watchedHandle = async (userId) =>
  (await db.select().from(hubWatches).where(eq(hubWatches.userId, userId)).get())?.githubHandle ?? null;

/** Queue a refresh, at most once a minute however many people ask. */
export async function requestRefresh() {
  if (await cache.add('lock:refresh', 1, { ttl: 60 })) await tasks.enqueue('refreshCatalog');
}
