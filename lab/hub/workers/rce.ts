/**
 * rce-watch (WRK-00) running live inside the hub: the same commands and subscriptions, plus one post per new
 * advisory in the group's Security topic. The hub's cron calls `pollForHub` (see module.ts).
 */
import { defineModule, type BotContext, type TaskContext } from '@workers-lab/engine';
import rceWatch, { pollSources } from '../../../bots/rce-watch/workers/module';
import type { Advisory } from '../../../bots/rce-watch/workers/feeds';
import { alertProps, queuePost, type CardEnv } from './cards';
import { hashtags } from './showcase';

/** The first poll only records what already exists, so the topic is not flooded with old advisories. */
export async function pollForHub(c: BotContext): Promise<void> {
  const seeded = await c.env.CACHE.get('rce:latest');
  await pollSources(seeded ? c : { ...c, enqueue: async () => {} });
}

export const hubRceWatch = defineModule({
  ...rceWatch,
  schedules: {},
  tasks: {
    notify: async (input: unknown, c: TaskContext) => {
      await rceWatch.tasks.notify(input, c);
      const item = input as Advisory & { cursor?: number };
      const env = c.env as typeof c.env & { HUB_GROUP_ID?: string; HUB_TOPIC_SECURITY?: string };
      // rce-watch alerts in batches; only the first one (no cursor) posts to the group
      if (!item?.id || item.cursor !== undefined || !env.HUB_GROUP_ID) return;
      await queuePost(env as unknown as CardEnv, {
        key: `alert:${item.id}`,
        template: 'alert',
        props: alertProps(item, new Date()),
        post: {
          chatId: Number(env.HUB_GROUP_ID),
          threadId: Number(env.HUB_TOPIC_SECURITY) || undefined,
          text: `<b>${item.id.replace(/[^A-Za-z0-9-]/g, '')}</b> (CISA KEV)\nhttps://nvd.nist.gov/vuln/detail/${encodeURIComponent(item.id)}`,
          tags: hashtags('security', 'rce', item.id),
        },
      }, 3600);
    },
  },
});
