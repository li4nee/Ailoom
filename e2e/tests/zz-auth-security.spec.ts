// SPDX-License-Identifier: AGPL-3.0-only
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { type APIResponse, request } from '@playwright/test';

import { applyApiSession, expect, test } from '../fixtures';
import {
  buildSignedSamlResponse,
  createTestIdpKeys,
  extractAuthnRequestId,
} from '../fixtures/saml-test-idp';
import { BASE_URL } from '../stack';

const API = '/api/v1';
const OWNER = { email: 'owner@acme.test', password: 'lighthouse kettle 2026' };
const idpCertificate = readFileSync(
  new URL('../fixtures/idp-test-certificate.pem', import.meta.url),
  'utf8',
);

async function json<T>(response: APIResponse): Promise<T> {
  if (!response.ok()) {
    throw new Error(
      `${response.url()} answered ${String(response.status())}: ${await response.text()}`,
    );
  }
  return (await response.json()) as T;
}

function decodeBase32(value: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0;
  let buffer = 0;
  const output: number[] = [];
  for (const character of value.toUpperCase().replace(/=+$/g, '')) {
    const index = alphabet.indexOf(character);
    if (index < 0) throw new Error('The MFA setup secret is not valid Base32.');
    buffer = (buffer << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      output.push((buffer >> bits) & 0xff);
    }
  }
  return Buffer.from(output);
}

function totp(secret: string, at = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac('sha1', decodeBase32(secret)).update(counter).digest();
  const offset = (digest.at(-1) ?? 0) & 0x0f;
  const binary =
    (((digest[offset] ?? 0) & 0x7f) << 24) |
    ((digest[offset + 1] ?? 0) << 16) |
    ((digest[offset + 2] ?? 0) << 8) |
    (digest[offset + 3] ?? 0);
  return String(binary % 1_000_000).padStart(6, '0');
}

async function nextTotp(secret: string, previous: string): Promise<string> {
  await expect.poll(() => totp(secret), { intervals: [250], timeout: 35_000 }).not.toBe(previous);
  return totp(secret);
}

test('admin configures SAML and the browser verifies the identity-provider redirect', async ({
  page,
  adminApi,
}) => {
  const api = await request.newContext({
    baseURL: BASE_URL,
    storageState: await adminApi.storageState(),
    extraHTTPHeaders: { Origin: BASE_URL, 'X-Requested-With': 'fetch' },
  });
  try {
    const workspace = await json<{ id: string; slug: string }>(
      await api.post(`${API}/workspaces`, { data: { name: 'SAML Browser E2E' } }),
    );
    await applyApiSession(page, api);
    await page.goto(`/w/${workspace.id}/settings/enterprise-auth`);

    await page.getByLabel('SSO configuration JSON').fill(
      JSON.stringify({
        provider: 'saml',
        enabled: true,
        idpIssuer: 'https://idp.example.test/entity',
        entryPoint: 'https://idp.example.test/sso',
        idpCertificate,
        roleClaim: 'groups',
        allowedDomains: ['acme.test'],
        roleMapping: {},
        emailAttribute: 'email',
        nameAttribute: 'name',
      }),
    );
    await page.getByRole('button', { name: 'Save SSO configuration' }).click();
    await expect(page.getByText('SSO configuration saved.')).toBeVisible();

    let idpLocation = '';
    const ssoLoginUrl = `${BASE_URL}${API}/sso/${encodeURIComponent(workspace.slug)}/login`;
    await page.route(ssoLoginUrl, async (route) => {
      const response = await route.fetch({ maxRedirects: 0 });
      if (response.status() !== 302) {
        throw new Error(`Expected SAML login to redirect, received ${String(response.status())}.`);
      }
      idpLocation = response.headers()['location'] ?? '';
      if (idpLocation === '')
        throw new Error('SAML login did not return an identity-provider URL.');
      await route.fulfill({
        status: 200,
        contentType: 'text/html',
        body: '<title>Mock IdP</title>',
      });
    });
    await page.goto(ssoLoginUrl);
    const providerUrl = new URL(idpLocation);
    await expect(page).toHaveTitle('Mock IdP');
    expect(providerUrl.origin).toBe('https://idp.example.test');
    expect(providerUrl.pathname).toBe('/sso');
    expect(providerUrl.searchParams.get('SAMLRequest')).not.toBeNull();
    expect(providerUrl.searchParams.get('RelayState')).toMatch(/^[A-Za-z0-9_-]{40,}$/);
  } finally {
    await api.dispose();
  }
});

test('account enables MFA, completes an MFA login, and disables MFA', async ({
  page,
  adminApi,
}) => {
  const api = await request.newContext({
    baseURL: BASE_URL,
    storageState: await adminApi.storageState(),
    extraHTTPHeaders: { Origin: BASE_URL, 'X-Requested-With': 'fetch' },
  });
  try {
    await applyApiSession(page, api);
    await page.goto('/account');
    await expect(page.getByRole('heading', { name: 'Multi-factor authentication' })).toBeVisible();
    const mfaSection = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Multi-factor authentication' }) });
    await mfaSection.getByLabel('Current password').fill(OWNER.password);
    await page.getByRole('button', { name: 'Set up authenticator' }).click();
    const secret = (await page.locator('section code').first().textContent())?.trim();
    if (secret === undefined || secret === '')
      throw new Error('MFA setup did not show its secret.');
    const setupCode = totp(secret);
    await page.getByLabel('Authenticator code').fill(setupCode);
    await page.getByRole('button', { name: 'Verify and enable' }).click();
    await expect(
      page.getByRole('heading', { name: 'Save these recovery codes now' }),
    ).toBeVisible();
    await page.getByRole('button', { name: 'Continue' }).click();

    await page.context().clearCookies();
    const loginCode = await nextTotp(secret, setupCode);
    await page.goto('/login');
    await page.getByLabel('Email').fill(OWNER.email);
    await page.getByLabel('Password', { exact: true }).fill(OWNER.password);
    await page.getByRole('button', { name: 'Log in' }).click();
    await page.getByLabel('Authenticator code').fill(loginCode);
    await page.getByRole('button', { name: 'Log in' }).click();
    await expect(page).toHaveURL(/\/w\//);

    await page.goto('/account');
    await mfaSection.getByLabel('Current password').fill(OWNER.password);
    await mfaSection.getByLabel('Authenticator code').fill(await nextTotp(secret, loginCode));
    await mfaSection.getByRole('button', { name: 'Disable MFA' }).click();
    await expect(page).toHaveURL(/\/login/);
    await json(await api.post(`${API}/auth/login`, { data: OWNER }));
  } finally {
    await api.dispose();
  }
});

function samlPostFormHtml(callbackUrl: string, samlResponse: string, relayState: string): string {
  const esc = (value: string) =>
    value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
  return `<!doctype html>
<html>
  <body>
    <form id="saml-post" method="POST" action="${esc(callbackUrl)}">
      <input type="hidden" name="SAMLResponse" value="${esc(samlResponse)}" />
      <input type="hidden" name="RelayState" value="${esc(relayState)}" />
      <button type="submit">Continue</button>
    </form>
  </body>
</html>`;
}

test('signed SAML callback completes login with mapped role and rejects invalid assertions', async ({
  browser,
  adminApi,
}) => {
  const idpKeys = createTestIdpKeys();
  const idpIssuer = 'https://idp.example.test/entity';
  const api = await request.newContext({
    baseURL: BASE_URL,
    storageState: await adminApi.storageState(),
    extraHTTPHeaders: { Origin: BASE_URL, 'X-Requested-With': 'fetch' },
  });
  try {
    const workspace = await json<{ id: string; slug: string }>(
      await api.post(`${API}/workspaces`, { data: { name: 'SAML Signed Callback E2E' } }),
    );
    const adminPage = await browser.newPage();
    try {
      await applyApiSession(adminPage, api);
      await adminPage.goto(`/w/${workspace.id}/settings/enterprise-auth`);
      await adminPage.getByLabel('SSO configuration JSON').fill(
        JSON.stringify({
          provider: 'saml',
          enabled: true,
          idpIssuer,
          entryPoint: 'https://idp.example.test/sso',
          idpCertificate: idpKeys.certificatePem,
          roleClaim: 'groups',
          allowedDomains: ['acme.test'],
          roleMapping: { 'support-agent': 'agent' },
          emailAttribute: 'email',
          nameAttribute: 'name',
        }),
      );
      await adminPage.getByRole('button', { name: 'Save SSO configuration' }).click();
      await expect(adminPage.getByText('SSO configuration saved.')).toBeVisible();
    } finally {
      await adminPage.close();
    }

    const origin = new URL(BASE_URL).origin;
    const entityId = `${origin}${API}/sso/${encodeURIComponent(workspace.slug)}/saml/metadata`;
    const callbackUrl = `${origin}${API}/sso/${encodeURIComponent(workspace.slug)}/saml/callback`;
    const loginUrl = `${BASE_URL}${API}/sso/${encodeURIComponent(workspace.slug)}/login`;

    const submitCallback = async (
      buildResponse: (inResponseTo: string) => string,
    ): Promise<{
      pageUrl: string;
      meStatus: number;
      meBody: {
        user?: { email?: string; name?: string };
        workspaces?: { id: string; role: string }[];
      } | null;
      lastPayload: { samlResponse: string; relayState: string };
    }> => {
      const ctx = await browser.newContext({ baseURL: BASE_URL });
      const ssoPage = await ctx.newPage();
      let lastPayload = { samlResponse: '', relayState: '' };
      try {
        await ssoPage.route(loginUrl, async (route) => {
          const response = await route.fetch({ maxRedirects: 0 });
          expect(response.status()).toBe(302);
          const location = response.headers()['location'] ?? '';
          const providerUrl = new URL(location);
          const samlRequest = providerUrl.searchParams.get('SAMLRequest') ?? '';
          const relayState = providerUrl.searchParams.get('RelayState') ?? '';
          const inResponseTo = extractAuthnRequestId(samlRequest);
          const samlResponse = buildResponse(inResponseTo);
          lastPayload = { samlResponse, relayState };
          await route.fulfill({
            status: 200,
            contentType: 'text/html',
            body: samlPostFormHtml(callbackUrl, samlResponse, relayState),
          });
        });
        await ssoPage.goto(loginUrl);
        await ssoPage.getByRole('button', { name: 'Continue' }).click();
        await ssoPage.waitForURL(
          (url) => url.origin === origin && !url.pathname.includes('/saml/callback'),
        );
        const meResponse = await ssoPage.request.get(`${API}/auth/me`);
        const meBody = meResponse.ok()
          ? ((await meResponse.json()) as {
              user?: { email?: string; name?: string };
              workspaces?: { id: string; role: string }[];
            })
          : null;
        return {
          pageUrl: ssoPage.url(),
          meStatus: meResponse.status(),
          meBody,
          lastPayload,
        };
      } finally {
        await ctx.close();
      }
    };

    const invalidCases: { name: string; build: (inResponseTo: string) => string }[] = [
      {
        name: 'invalid signature',
        build: (inResponseTo) =>
          buildSignedSamlResponse({
            keys: idpKeys,
            idpIssuer,
            audience: entityId,
            recipient: callbackUrl,
            inResponseTo,
            email: 'saml-agent@acme.test',
            name: 'SAML Agent',
            roles: ['support-agent'],
            tamperEmailAfterSign: true,
          }),
      },
      {
        name: 'wrong audience',
        build: (inResponseTo) =>
          buildSignedSamlResponse({
            keys: idpKeys,
            idpIssuer,
            audience: 'https://wrong-sp.invalid/saml/metadata',
            recipient: callbackUrl,
            inResponseTo,
            email: 'saml-agent@acme.test',
            name: 'SAML Agent',
            roles: ['support-agent'],
          }),
      },
      {
        name: 'wrong recipient',
        build: (inResponseTo) =>
          buildSignedSamlResponse({
            keys: idpKeys,
            idpIssuer,
            audience: entityId,
            recipient: `${origin}${API}/sso/wrong-slug/saml/callback`,
            inResponseTo,
            email: 'saml-agent@acme.test',
            name: 'SAML Agent',
            roles: ['support-agent'],
          }),
      },
      {
        name: 'expired assertion',
        build: (inResponseTo) =>
          buildSignedSamlResponse({
            keys: idpKeys,
            idpIssuer,
            audience: entityId,
            recipient: callbackUrl,
            inResponseTo,
            email: 'saml-agent@acme.test',
            name: 'SAML Agent',
            roles: ['support-agent'],
            expiresInMs: -120_000,
            notBeforeOffsetMs: -300_000,
          }),
      },
      {
        name: 'mismatched request ID',
        build: () =>
          buildSignedSamlResponse({
            keys: idpKeys,
            idpIssuer,
            audience: entityId,
            recipient: callbackUrl,
            inResponseTo: '_mismatched_request_id',
            email: 'saml-agent@acme.test',
            name: 'SAML Agent',
            roles: ['support-agent'],
          }),
      },
    ];

    for (const testCase of invalidCases) {
      const outcome = await submitCallback(testCase.build);
      expect(outcome.pageUrl, `${testCase.name} should redirect with sso_failed`).toContain(
        'auth_error=sso_failed',
      );
      expect(outcome.meStatus, `${testCase.name} must not create a session`).toBe(401);
    }

    const validOutcome = await submitCallback((inResponseTo) =>
      buildSignedSamlResponse({
        keys: idpKeys,
        idpIssuer,
        audience: entityId,
        recipient: callbackUrl,
        inResponseTo,
        email: 'saml-agent@acme.test',
        name: 'SAML Agent',
        roles: ['support-agent'],
      }),
    );
    expect(validOutcome.pageUrl).toMatch(/\/w\//);
    expect(validOutcome.meStatus).toBe(200);
    expect(validOutcome.meBody?.user?.email).toBe('saml-agent@acme.test');
    expect(validOutcome.meBody?.user?.name).toBe('SAML Agent');
    expect(validOutcome.meBody?.workspaces).toContainEqual(
      expect.objectContaining({ id: workspace.id, role: 'agent' }),
    );

    // Replay the exact same signed SAMLResponse and RelayState in a fresh unauthenticated context
    const replayCtx = await browser.newContext({ baseURL: BASE_URL });
    const replayPage = await replayCtx.newPage();
    try {
      await replayPage.setContent(
        samlPostFormHtml(
          callbackUrl,
          validOutcome.lastPayload.samlResponse,
          validOutcome.lastPayload.relayState,
        ),
      );
      await replayPage.getByRole('button', { name: 'Continue' }).click();
      await replayPage.waitForURL(
        (url) => url.origin === origin && !url.pathname.includes('/saml/callback'),
      );
      expect(replayPage.url()).toContain('auth_error=sso_failed');
      const replayMe = await replayPage.request.get(`${API}/auth/me`);
      expect(replayMe.status()).toBe(401);
    } finally {
      await replayCtx.close();
    }
  } finally {
    await api.dispose();
  }
});
