import { db } from 'sdk';
import { lt } from 'sdk/db';
import { simulations } from '../schema.js';
import { now } from '../lib/store.js';

const KEEP_SEC = 30 * 86_400;

export default async function () {
  await db.delete(simulations).where(lt(simulations.at, now() - KEEP_SEC)).run();
}
