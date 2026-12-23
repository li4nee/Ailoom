// SPDX-License-Identifier: AGPL-3.0-only
import { describe, expect, it } from 'vitest';

// @ts-expect-error -- plain ESM script without type declarations
import {
  formatVerificationEntry,
  redactText,
  resolveProviderConfig,
  runCrmSandboxSmoke,
  validateHttpsOrigin,
} from './crm-sandbox-smoke.mjs';

function mockResponse(status: number, body: unknown) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    status,
    ok: status >= 200 && status < 300,
    text: async () => text,
  };
}

describe('crm-sandbox-smoke', () => {
  it('skips cleanly with a clear reason when credentials are missing', async () => {
    const result = await runCrmSandboxSmoke({
      provider: 'salesforce',
      env: {},
      now: new Date('2026-12-20T12:00:00Z'),
    });
    expect(result).toMatchObject({
      provider: 'salesforce',
      date: '2026-12-20',
      result: 'skipped',
    });
    expect(result.reason).toContain('CRM_SMOKE_SALESFORCE_TOKEN');
    expect(result.reason).toContain('CRM_SMOKE_SALESFORCE_BASE_URL');
  });

  it('rejects non-HTTPS or path-bearing tenant base URLs', () => {
    expect(() => validateHttpsOrigin('http://acme.zendesk.com', 'BASE_URL')).toThrow();
    expect(() => validateHttpsOrigin('https://acme.zendesk.com/api', 'BASE_URL')).toThrow();
    expect(validateHttpsOrigin('https://acme.zendesk.com/', 'BASE_URL')).toBe(
      'https://acme.zendesk.com',
    );
  });

  it('redacts tokens, emails, and auth headers', () => {
    const redacted = redactText(
      'Bearer secret-tok api_token=pipe-123 user ailoom-crm-smoke-1@example.com failed',
      ['secret-tok', 'pipe-123', 'ailoom-crm-smoke-1@example.com'],
    );
    expect(redacted).not.toContain('secret-tok');
    expect(redacted).not.toContain('pipe-123');
    expect(redacted).not.toContain('ailoom-crm-smoke-1@example.com');
  });

  it('requires email for Zendesk API-token mode but not OAuth mode', () => {
    const missingEmail = resolveProviderConfig('zendesk', {
      CRM_SMOKE_ZENDESK_TOKEN: 'tok',
      CRM_SMOKE_ZENDESK_BASE_URL: 'https://acme.zendesk.com',
    });
    expect(missingEmail.configured).toBe(false);

    const oauthMode = resolveProviderConfig(
      'zendesk',
      {
        CRM_SMOKE_ZENDESK_TOKEN: 'tok',
        CRM_SMOKE_ZENDESK_BASE_URL: 'https://acme.zendesk.com',
      },
      'oauth',
    );
    expect(oauthMode.configured).toBe(true);
  });

  it('creates, reads back, and deletes a synthetic contact for HubSpot', async () => {
    const calls: { url: string; method: string }[] = [];
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url.endsWith('/crm/v3/objects/contacts?limit=1'))
        return mockResponse(200, { results: [] });
      if (url.endsWith('/crm/v3/objects/contacts/batch/upsert')) {
        return mockResponse(200, { results: [{ id: 'hs-101' }] });
      }
      if (method === 'GET' && url.includes('/crm/v3/objects/contacts/hs-101')) {
        return mockResponse(200, { id: 'hs-101' });
      }
      if (method === 'DELETE' && url.endsWith('/crm/v3/objects/contacts/hs-101')) {
        return mockResponse(204, '');
      }
      return mockResponse(404, {});
    };

    const result = await runCrmSandboxSmoke({
      provider: 'hubspot',
      env: { CRM_SMOKE_HUBSPOT_TOKEN: 'pat-secret-123' },
      fetchImpl,
      now: new Date('2026-12-20T12:00:00Z'),
    });

    expect(result).toMatchObject({
      provider: 'hubspot',
      date: '2026-12-20',
      result: 'passed',
      healthStatus: 200,
      readback: 'passed',
      cleanup: 'deleted',
      recordId: 'hs-101',
    });
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST', 'GET', 'DELETE']);
    expect(formatVerificationEntry(result)).toContain('**hubspot, 2026-12-20:** passed');
  });

  it('sanitizes secrets from provider error output and attempts cleanup on readback failure', async () => {
    const calls: string[] = [];
    const fetchImpl = async (url: string, init?: { method?: string }) => {
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      if (url.endsWith('/services/data/v68.0/limits')) return mockResponse(200, {});
      if (method === 'POST') return mockResponse(201, { id: '003xx000001' });
      if (method === 'GET') return mockResponse(403, 'Denied for sf-token-xyz');
      if (method === 'DELETE') return mockResponse(204, '');
      return mockResponse(500, '');
    };

    const result = await runCrmSandboxSmoke({
      provider: 'salesforce',
      env: {
        CRM_SMOKE_SALESFORCE_TOKEN: 'sf-token-xyz',
        CRM_SMOKE_SALESFORCE_BASE_URL: 'https://acme.sandbox.my.salesforce.com',
      },
      fetchImpl,
      now: new Date('2026-12-20T12:00:00Z'),
    });

    expect(result.result).toBe('failed');
    expect(result.step).toBe('readback');
    expect(result.cleanup).toBe('deleted');
    expect(result.error).not.toContain('sf-token-xyz');
    expect(result.error).toContain('[REDACTED]');
    expect(calls).toContain(
      'DELETE https://acme.sandbox.my.salesforce.com/services/data/v68.0/sobjects/Contact/003xx000001',
    );
  });
});
