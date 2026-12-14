import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Env, TaskContext } from '@workers-lab/engine';
import worker from '../worker';
import { hubModule } from '../module';
import { buildShowcasePost, fitHtml, visibleLength, hashtags, tagged } from '../showcase';
import { fakeCore } from '../../../../workers-engine/tests/fixtures/telegram';
import { cacheDb } from './fake-d1';

async function signGithub(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return 'sha256=' + Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** shared by the webhook and the task that sends what it queued */
let db = cacheDb();

async function sendWebhook(
  bodyObj: Record<string, unknown>,
  delivery: string,
  extraEnv: Record<string, unknown> = {}
) {
  const { core } = fakeCore();
  db = cacheDb();
  const queued: { name: string; input: Record<string, unknown> }[] = [];
  const hubEnv = {
    ...core.env,
    DB: db,
    GITHUB_WEBHOOK_SECRET: 'test-gh-secret',
    HUB_GROUP_ID: '-1006081590280',
    HUB_TOPIC_PRS: '6',
    HUB_TOPIC_SHOWCASE: '9',
    TASKS: {
      send: async (msg: { name: string; input: Record<string, unknown> }) => {
        queued.push(msg);
      },
    },
    ...extraEnv,
  } as unknown as Env;
  const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as unknown as ExecutionContext;
  const body = JSON.stringify(bodyObj);
  const sig = await signGithub('test-gh-secret', body);
  const res = await worker.fetch(
    new Request('https://workers.qrofessor.com/m/hub/github', {
      method: 'POST',
      body,
      headers: {
        'X-Hub-Signature-256': sig,
        'X-GitHub-Event': 'pull_request',
        'X-GitHub-Delivery': delivery,
      },
    }),
    hubEnv,
    ctx
  );
  return { res, queued };
}

function makeTaskCtx(core: ReturnType<typeof fakeCore>['core'], api: ReturnType<typeof fakeCore>['api']): TaskContext {
  return {
    env: { ...core.env, DB: db },
    api,
    sessions: core.sessions,
    bot: core.bot,
    task: { name: 'sendTopicAlert', enqueuedAt: 0, attempts: 1 },
    enqueue: async () => {},
    waitUntil: () => {},
  };
}

test('showcase: merged PR with multiple GitHub media + YouTube proof queues album to showcase', async () => {
  const prBody = [
    '## Summary',
    '- Added certificate monitor in bots/cert-watch/workers',
    '- Refuses private IPs via isPublicTarget',
    '',
    '![shot1](https://user-images.githubusercontent.com/123/shot1.png)',
    '<img src="https://github.com/user-attachments/assets/abc-123.png" />',
    'https://github.com/user-attachments/assets/deadbeef-1111-2222-3333-444455556666',
    'Proof: https://youtu.be/dQw4w9WgXcQ',
  ].join('\n');

  const { res, queued } = await sendWebhook(
    {
      action: 'closed',
      pull_request: {
        number: 42,
        title: 'feat(WRK-03): cert-watch bot',
        html_url: 'https://github.com/keyvanarasteh/workers-lab/pull/42',
        merged: true,
        changed_files: 12,
        additions: 340,
        deletions: 18,
        user: { login: 'student1' },
        body: prBody,
      },
    },
    'del-merged-media'
  );

  assert.equal(res.status, 200);
  assert.equal(queued.length, 1);
  const q0 = queued[0]!;
  assert.equal(q0.name, 'sendTopicAlert');
  assert.equal(q0.input.threadId, 9);

  const text = String(q0.input.text);
  assert.match(text, /PR merged/);
  assert.ok(!/PR closed/.test(text));
  assert.match(text, /#42/);
  assert.match(text, /WRK-03/);
  assert.match(text, /bots\/cert-watch/);
  assert.match(text, /12 files \(\+340 \/ -18\)/);
  assert.match(text, /youtu\.be\/dQw4w9WgXcQ/);

  const media = q0.input.media as { type: string; url: string }[];
  assert.equal(media.length, 3);
  assert.deepEqual(media.map((m) => m.type), ['photo', 'photo', 'video']);

  // Execute sendTopicAlert and verify sendMediaGroup is called.
  const { core, api } = fakeCore();
  await hubModule.tasks!.sendTopicAlert(q0.input, makeTaskCtx(core, api));
  assert.equal(api.sent('sendMediaGroup').length, 1);
  assert.equal(api.sent('sendMediaGroup')[0]!.disable_notification, true);
  const sentMedia = api.sent('sendMediaGroup')[0]!.media as { caption?: string }[];
  assert.ok(sentMedia[0]!.caption!.endsWith('\n\n#pr #merged #showcase #pr_42 #WRK_03 #by_student1 #bot_cert_watch'));
  assert.equal(api.sent('sendMessage').length, 0);
});

test('showcase: merged PR without media sends text message with Drive proof preview', async () => {
  const { res, queued } = await sendWebhook(
    {
      action: 'closed',
      pull_request: {
        number: 18,
        title: 'feat(WPT-02): canary catcher',
        html_url: 'https://github.com/keyvanarasteh/workers-lab/pull/18',
        merged: true,
        changed_files: 5,
        additions: 120,
        deletions: 4,
        user: { login: 'student2' },
        body: 'Implemented bots/canary-catcher\nVideo: https://drive.google.com/file/d/abc123/view',
      },
    },
    'del-merged-nomedia'
  );

  assert.equal(res.status, 200);
  assert.equal(queued.length, 1);
  const q0 = queued[0]!;
  assert.equal(q0.input.threadId, 9);
  assert.equal((q0.input.media as unknown[]).length, 0);
  assert.equal(q0.input.linkPreview, true);

  const { core, api } = fakeCore();
  await hubModule.tasks!.sendTopicAlert(q0.input, makeTaskCtx(core, api));
  const msgs = api.sent('sendMessage');
  assert.equal(msgs.length, 1);
  const msg0 = msgs[0]!;
  assert.match(String(msg0.text), /PR merged/);
  assert.match(String(msg0.text), /drive\.google\.com/);
  assert.deepEqual(msg0.link_preview_options, { is_disabled: false });
  assert.equal(msg0.disable_notification, true);
});

test('showcase: pushes, description edits and labels on an open pull request post nothing', async () => {
  for (const action of ['synchronize', 'edited', 'labeled']) {
    const { res, queued } = await sendWebhook(
      { action, pull_request: { number: 21, title: 'reserve: WRK-04', merged: false, user: { login: 'student4' } } },
      `del-quiet-${action}`
    );
    assert.equal(res.status, 200);
    assert.equal(queued.length, 0, action);
  }
});

test('showcase: group posts carry hashtags that survive cutting', async () => {
  const { queued } = await sendWebhook(
    {
      action: 'opened',
      pull_request: { number: 55, title: 'reserve: WRK-04', merged: false, user: { login: 'some-student' } },
    },
    'del-tags'
  );
  const tags = '#pr #opened #reservation #pr_55 #WRK_04 #by_some_student';
  assert.equal(queued[0]!.input.tags, tags);
  const { core, api } = fakeCore();
  await hubModule.tasks!.sendTopicAlert(queued[0]!.input, makeTaskCtx(core, api));
  assert.ok(String(api.sent('sendMessage')[0]!.text).endsWith(`\n\n${tags}`));

  const long = tagged('x'.repeat(5000), tags, 1024);
  assert.ok(long.length <= 1024 && long.endsWith(`…\n\n${tags}`));
  assert.equal(hashtags('2026', 'CVE-2026-1234', undefined, 'by_220102001-x'), '#CVE_2026_1234');
});

test('showcase: closed without merge goes to prs topic, and edited on merged PR posts nothing', async () => {
  const unmerged = await sendWebhook(
    {
      action: 'closed',
      pull_request: {
        number: 19,
        title: 'wip: unfinished bot',
        merged: false,
        user: { login: 'student3' },
      },
    },
    'del-closed-unmerged'
  );
  assert.equal(unmerged.queued.length, 1);
  const u0 = unmerged.queued[0]!;
  assert.equal(u0.input.threadId, 6);
  assert.equal(u0.input.silent, true);
  assert.match(String(u0.input.text), /PR closed/);

  const editedMerged = await sendWebhook(
    {
      action: 'edited',
      pull_request: {
        number: 18,
        title: 'feat(WPT-02): canary catcher',
        merged: true,
        user: { login: 'student2' },
      },
    },
    'del-edited-merged'
  );
  assert.equal(editedMerged.queued.length, 0);

  const dependabot = await sendWebhook(
    {
      action: 'closed',
      pull_request: {
        number: 20,
        title: 'chore(deps): bump wrangler',
        merged: true,
        user: { login: 'dependabot[bot]', type: 'Bot' },
      },
    },
    'del-dependabot'
  );
  assert.equal(dependabot.queued.length, 0);
});

test('showcase: rejects hostile URLs, escapes HTML, redacts student numbers, and strips mentions', () => {
  const post = buildShowcasePost({
    number: 55,
    title: 'feat: <script>alert(1)</script> bot',
    html_url: 'https://github.com/keyvanarasteh/workers-lab/pull/55',
    merged: true,
    user: { login: 'alice' },
    body: [
      '![bad1](https://evil.example.com/tracker.png)',
      '![bad2](http://user-images.githubusercontent.com/1/insecure.png)',
      '<img src="https://169.254.169.254/latest/meta-data" />',
      '<video src="javascript:alert(1)"></video>',
      '![good](https://raw.githubusercontent.com/keyvanarasteh/workers-lab/main/demo.png)',
      'Student 220102001 paired with @bob and <b onclick="x">clicked</b> [link](https://phish.example.com).',
    ].join('\n'),
  });

  assert.equal(post.media.length, 1);
  assert.equal(post.media[0]!.url, 'https://raw.githubusercontent.com/keyvanarasteh/workers-lab/main/demo.png');
  assert.ok(!/evil\.example\.com/.test(post.text));
  assert.ok(!/phish\.example\.com/.test(post.text));
  assert.ok(!/220102001/.test(post.text));
  assert.match(post.text, /\[redacted\]/);
  assert.ok(!/@bob/.test(post.text));
  assert.match(post.text, /\bbob\b/);
  assert.match(post.text, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
});

test('showcase: over-long description is cut to 1024 chars for caption and falls back to text if Telegram refuses media', async () => {
  const longDesc = Array.from({ length: 6 }, (_, i) => `- Change item ${i}: ${'x'.repeat(240)}`).join('\n');
  const post = buildShowcasePost({
    number: 77,
    title: 'feat(WRK-10): waf-as-code',
    html_url: 'https://github.com/keyvanarasteh/workers-lab/pull/77',
    merged: true,
    changed_files: 3,
    additions: 90,
    deletions: 10,
    user: { login: 'student4' },
    body: `${longDesc}\n![pic](https://user-images.githubusercontent.com/1/waf.png)`,
  });

  assert.equal(post.media.length, 1);
  assert.ok(post.text.length <= 1024, `expected <= 1024, got ${post.text.length}`);
  assert.ok(post.fallbackText.length <= 4096);
  assert.match(post.text, /…$/);

  const { core, api } = fakeCore();
  api.fail = { sendPhoto: 400 };
  await hubModule.tasks!.sendTopicAlert(
    {
      chatId: -1006081590280,
      threadId: 9,
      text: post.text,
      fallbackText: post.fallbackText,
      media: post.media,
    },
    makeTaskCtx(core, api)
  );

  assert.equal(api.sent('sendPhoto').length, 1);
  assert.equal(api.sent('sendMessage').length, 1);
  assert.match(String(api.sent('sendMessage')[0]!.text), /PR merged/);
});

test('showcase: Markdown in the description is rendered, and cut captions stay within the limit', () => {
  const post = buildShowcasePost({
    number: 90,
    title: 'fix: `workflow_run` **now**',
    merged: true,
    head: { ref: 'fix/cards-workflow-run' },
    user: { login: 'alice' },
    body: [
      'GitHub blocks `pull_request_target`, so `bots/<slug>` stays. **Note** <b>raw</b>',
      '```sh',
      'never shown',
      '```',
      '| a | table |',
      `${'`code` word '.repeat(200)}`,
    ].join('\n'),
  });
  assert.match(post.text, /<code>workflow_run<\/code> <b>now<\/b>/);
  assert.match(post.text, /<code>pull_request_target<\/code>/);
  assert.match(post.text, /<code>bots\/&lt;slug&gt;<\/code>/);
  assert.match(post.text, /<b>Note<\/b> raw/);
  assert.ok(!/never shown|table|cards-workflow-run/.test(post.text));
  assert.ok(visibleLength(post.caption) <= 1024);
  assert.match(post.caption, /…/);
  for (const tag of ['code', 'b']) {
    assert.equal(post.caption.split(`<${tag}>`).length, post.caption.split(`</${tag}>`).length, tag);
  }
  const long = fitHtml(`<b>${'x&amp;'.repeat(900)}</b>`, 1024);
  assert.ok(visibleLength(long) <= 1024 && long.endsWith('…'));
});
