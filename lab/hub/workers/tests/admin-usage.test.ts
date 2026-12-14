import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleAdminUsage, type AdminUsageEnv } from '../admin-usage';
import { fakeCore } from '../../../../workers-engine/tests/fixtures/telegram';

test('admin usage: fails closed (404) when Cloudflare Access is unconfigured', async () => {
  const { core } = fakeCore();
  const res = await handleAdminUsage(new Request('https://workers.qrofessor.com/admin'), core.env as AdminUsageEnv);
  assert.equal(res.status, 404);
});

test('admin usage: rejects missing Access JWT (401) when Access is configured', async () => {
  const { core } = fakeCore();
  const env = { ...core.env, ACCESS_TEAM_DOMAIN: 'example.cloudflareaccess.com', ACCESS_ADMIN_AUD: 'aud-123' } as AdminUsageEnv;
  const res = await handleAdminUsage(new Request('https://workers.qrofessor.com/admin/usage'), env);
  assert.equal(res.status, 401);
});

test('admin usage: renders HTML and JSON with ok/warn/critical/unknown levels for verified Access admin', async () => {
  const { core } = fakeCore();
  const env = {
    ...core.env,
    ACCESS_TEAM_DOMAIN: 'example.cloudflareaccess.com',
    ACCESS_ADMIN_AUD: 'aud-123',
    CF_ACCOUNT_ID: 'acct-1',
    CF_API_TOKEN: 'cf-token-test',
  } as AdminUsageEnv;

  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    if (url.endsWith('/graphql')) {
      return Response.json({
        data: {
          viewer: {
            accounts: [
              {
                rows: [
                  {
                    sum: { requests: 92_000, errors: 0, rowsRead: 1000, rowsWritten: 100, billableOperations: 50, totalNeurons: 0, duration: 0 },
                    quantiles: { cpuTimeP99: 4_000 },
                    dimensions: { scriptName: 'workers-lab-hub', status: 'ok', actionType: 'read', databaseId: 'db1', namespaceId: 'kv1' },
                    max: { databaseSizeBytes: 1024, byteCount: 512 },
                  },
                ],
              },
            ],
          },
        },
      });
    }
    return Response.json({ success: true, result: [{ access_seat: true }], result_info: { total_pages: 1 } });
  };

  const deps = {
    verify: async () => ({ sub: 'u1', email: 'instructor@example.edu', country: null }),
    fetcher: mockFetch,
    now: new Date('2026-12-12T12:00:00Z'),
  };

  const jsonRes = await handleAdminUsage(new Request('https://workers.qrofessor.com/admin/usage'), env, deps);
  assert.equal(jsonRes.status, 200);
  const body = (await jsonRes.json()) as { configured: boolean; email: string; level: string };
  assert.equal(body.configured, true);
  assert.equal(body.email, 'instructor@example.edu');
  assert.equal(body.level, 'critical');

  const htmlRes = await handleAdminUsage(new Request('https://workers.qrofessor.com/admin'), env, deps);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.match(html, /Cloudflare Usage Report/);
  assert.match(html, /instructor@example\.edu/);
  assert.match(html, /workers-lab-hub/);
  assert.match(html, /critical/);
});

test('admin usage: returns unknown when CF_ACCOUNT_ID/CF_API_TOKEN are unset', async () => {
  const { core } = fakeCore();
  const env = { ...core.env, ACCESS_TEAM_DOMAIN: 'example.cloudflareaccess.com', ACCESS_ADMIN_AUD: 'aud-123' } as AdminUsageEnv;
  const res = await handleAdminUsage(new Request('https://workers.qrofessor.com/admin/usage'), env, {
    verify: async () => ({ sub: 'u1', email: 'instructor@example.edu', country: null }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { configured: boolean; level: string };
  assert.equal(body.configured, false);
  assert.equal(body.level, 'unknown');
});

test('admin usage: the PIN sign-in application does not open the admin report', async () => {
  const { core } = fakeCore();
  const env = { ...core.env, ACCESS_TEAM_DOMAIN: 'example.cloudflareaccess.com', ACCESS_AUD: 'pin-aud' } as AdminUsageEnv;
  const res = await handleAdminUsage(new Request('https://workers.qrofessor.com/admin'), env);
  assert.equal(res.status, 404);
});
