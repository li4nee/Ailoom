// SPDX-License-Identifier: AGPL-3.0-only
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';

export const SUPPORTED_PROVIDERS = [
  'hubspot',
  'salesforce',
  'dynamics365',
  'zoho',
  'pipedrive',
  'zendesk',
  'intercom',
  'freshdesk',
];

const PROVIDER_DEFAULTS = {
  hubspot: {
    defaultBaseUrl: 'https://api.hubapi.com',
    requiresBaseUrl: false,
    requiresEmail: false,
    healthPath: '/crm/v3/objects/contacts?limit=1',
  },
  salesforce: {
    defaultBaseUrl: null,
    requiresBaseUrl: true,
    requiresEmail: false,
    healthPath: '/services/data/v68.0/limits',
  },
  dynamics365: {
    defaultBaseUrl: null,
    requiresBaseUrl: true,
    requiresEmail: false,
    healthPath: '/api/data/v9.2/WhoAmI()',
  },
  zoho: {
    defaultBaseUrl: null,
    requiresBaseUrl: true,
    requiresEmail: false,
    healthPath: '/crm/v8/users?type=CurrentUser',
  },
  pipedrive: {
    defaultBaseUrl: 'https://api.pipedrive.com',
    requiresBaseUrl: false,
    requiresEmail: false,
    healthPath: '/api/v1/users/me',
  },
  zendesk: {
    defaultBaseUrl: null,
    requiresBaseUrl: true,
    requiresEmail: true,
    healthPath: '/api/v2/users/me.json',
  },
  intercom: {
    defaultBaseUrl: 'https://api.intercom.io',
    requiresBaseUrl: false,
    requiresEmail: false,
    healthPath: '/me',
  },
  freshdesk: {
    defaultBaseUrl: null,
    requiresBaseUrl: true,
    requiresEmail: false,
    healthPath: '/api/v2/agents/me',
  },
};

export function validateHttpsOrigin(raw, label) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid HTTPS origin`);
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.username !== '' ||
    parsed.password !== '' ||
    (parsed.pathname !== '/' && parsed.pathname !== '') ||
    parsed.search !== '' ||
    parsed.hash !== ''
  ) {
    throw new Error(
      `${label} must be an HTTPS origin without path, query, fragment, or credentials`,
    );
  }
  return parsed.origin;
}

export function redactText(input, secrets = []) {
  let output = String(input ?? '');
  for (const secret of secrets) {
    if (typeof secret === 'string' && secret.length > 0) {
      output = output.split(secret).join('[REDACTED]');
    }
  }
  output = output.replace(/([?&]api_token=)[^&\s]+/gi, '$1[REDACTED]');
  output = output.replace(/(Bearer\s+|Basic\s+)[A-Za-z0-9._+/=-]+/gi, '$1[REDACTED]');
  return output;
}

export function resolveProviderConfig(provider, env = process.env, authModeOverride) {
  if (!SUPPORTED_PROVIDERS.includes(provider)) {
    throw new Error(
      `Unsupported CRM provider "${provider}". Expected one of: ${SUPPORTED_PROVIDERS.join(', ')}`,
    );
  }
  const spec = PROVIDER_DEFAULTS[provider];
  const prefix = `CRM_SMOKE_${provider.toUpperCase()}`;
  const token = env[`${prefix}_TOKEN`]?.trim() ?? '';
  const rawBaseUrl = env[`${prefix}_BASE_URL`]?.trim() ?? '';
  const email = env[`${prefix}_EMAIL`]?.trim() ?? '';
  const authMode = (authModeOverride || env[`${prefix}_AUTH_MODE`] || 'default').trim();

  const missing = [];
  if (!token) missing.push(`${prefix}_TOKEN`);
  if (spec.requiresBaseUrl && !rawBaseUrl) missing.push(`${prefix}_BASE_URL`);
  if (spec.requiresEmail && authMode !== 'oauth' && !email) missing.push(`${prefix}_EMAIL`);

  if (missing.length > 0) {
    return {
      configured: false,
      reason: `Missing required environment variable(s): ${missing.join(', ')}`,
      missing,
    };
  }

  const baseUrl = rawBaseUrl
    ? validateHttpsOrigin(rawBaseUrl, `${prefix}_BASE_URL`)
    : spec.defaultBaseUrl;

  return {
    configured: true,
    provider,
    token,
    baseUrl,
    email,
    authMode,
    healthPath: spec.healthPath,
  };
}

function buildAuthHeaders(config) {
  const headers = {
    Accept: 'application/json',
    'Content-Type': 'application/json',
  };
  if (config.provider === 'intercom') {
    headers['Intercom-Version'] = '2.18';
  }
  if (config.provider === 'freshdesk') {
    headers.Authorization = `Basic ${Buffer.from(`${config.token}:X`).toString('base64')}`;
    return headers;
  }
  if (config.provider === 'zendesk' && config.authMode !== 'oauth') {
    headers.Authorization = `Basic ${Buffer.from(`${config.email}/token:${config.token}`).toString('base64')}`;
    return headers;
  }
  if (config.provider === 'pipedrive' && config.authMode !== 'oauth') {
    return headers;
  }
  if (config.provider === 'zoho') {
    headers.Authorization = `Zoho-oauthtoken ${config.token}`;
    return headers;
  }
  headers.Authorization = `Bearer ${config.token}`;
  return headers;
}

function buildRequestUrl(config, path) {
  const url = new URL(path, config.baseUrl);
  if (config.provider === 'pipedrive' && config.authMode !== 'oauth') {
    url.searchParams.set('api_token', config.token);
  }
  return url.toString();
}

async function apiRequest(fetchImpl, config, path, method = 'GET', body) {
  const url = buildRequestUrl(config, path);
  const headers = buildAuthHeaders(config);
  const response = await fetchImpl(url, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let json = null;
  if (text) {
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
  }
  return { status: response.status, ok: response.ok, json, text };
}

function buildSyntheticContact(now = new Date()) {
  const stamp = now
    .toISOString()
    .replace(/[-:.TZ]/g, '')
    .slice(0, 14);
  return {
    email: `ailoom-crm-smoke-${stamp}@example.com`,
    firstName: 'AiLoom',
    lastName: `Smoke-${stamp}`,
    name: `AiLoom Smoke ${stamp}`,
  };
}

async function writeAndVerifyProvider(fetchImpl, config, contact) {
  switch (config.provider) {
    case 'hubspot': {
      const writeRes = await apiRequest(
        fetchImpl,
        config,
        '/crm/v3/objects/contacts/batch/upsert',
        'POST',
        {
          inputs: [
            {
              idProperty: 'email',
              id: contact.email,
              properties: {
                email: contact.email,
                firstname: contact.firstName,
                lastname: contact.lastName,
              },
            },
          ],
        },
      );
      if (!writeRes.ok)
        return { ok: false, step: 'write', status: writeRes.status, detail: writeRes.text };
      const id = writeRes.json?.results?.[0]?.id ? String(writeRes.json.results[0].id) : null;
      if (!id) return { ok: true, id: null, readback: 'skipped_no_id', cleanup: 'skipped_no_id' };
      const readRes = await apiRequest(
        fetchImpl,
        config,
        `/crm/v3/objects/contacts/${encodeURIComponent(id)}?properties=email,firstname,lastname`,
      );
      return {
        ok: readRes.ok,
        step: readRes.ok ? 'done' : 'readback',
        status: readRes.status,
        id,
        readback: readRes.ok ? 'passed' : 'failed',
        cleanupPath: `/crm/v3/objects/contacts/${encodeURIComponent(id)}`,
        detail: readRes.ok ? '' : readRes.text,
      };
    }
    case 'salesforce': {
      const writeRes = await apiRequest(
        fetchImpl,
        config,
        '/services/data/v68.0/sobjects/Contact',
        'POST',
        {
          Email: contact.email,
          FirstName: contact.firstName,
          LastName: contact.lastName,
        },
      );
      if (!writeRes.ok)
        return { ok: false, step: 'write', status: writeRes.status, detail: writeRes.text };
      const id = writeRes.json?.id ? String(writeRes.json.id) : null;
      if (!id) return { ok: true, id: null, readback: 'skipped_no_id', cleanup: 'skipped_no_id' };
      const readRes = await apiRequest(
        fetchImpl,
        config,
        `/services/data/v68.0/sobjects/Contact/${encodeURIComponent(id)}`,
      );
      return {
        ok: readRes.ok,
        step: readRes.ok ? 'done' : 'readback',
        status: readRes.status,
        id,
        readback: readRes.ok ? 'passed' : 'failed',
        cleanupPath: `/services/data/v68.0/sobjects/Contact/${encodeURIComponent(id)}`,
        detail: readRes.ok ? '' : readRes.text,
      };
    }
    case 'dynamics365': {
      const writeRes = await apiRequest(fetchImpl, config, '/api/data/v9.2/contacts', 'POST', {
        emailaddress1: contact.email,
        firstname: contact.firstName,
        lastname: contact.lastName,
      });
      if (!writeRes.ok)
        return { ok: false, step: 'write', status: writeRes.status, detail: writeRes.text };
      const query = encodeURIComponent(`emailaddress1 eq '${contact.email}'`);
      const readRes = await apiRequest(
        fetchImpl,
        config,
        `/api/data/v9.2/contacts?$filter=${query}&$select=contactid,emailaddress1&$top=2`,
      );
      const id = readRes.json?.value?.[0]?.contactid
        ? String(readRes.json.value[0].contactid)
        : null;
      return {
        ok: readRes.ok,
        step: readRes.ok ? 'done' : 'readback',
        status: readRes.status,
        id,
        readback: readRes.ok && id ? 'passed' : readRes.ok ? 'skipped_no_id' : 'failed',
        cleanupPath: id ? `/api/data/v9.2/contacts(${encodeURIComponent(id)})` : null,
        detail: readRes.ok ? '' : readRes.text,
      };
    }
    case 'zoho': {
      const writeRes = await apiRequest(fetchImpl, config, '/crm/v8/Contacts/upsert', 'POST', {
        data: [
          { Email: contact.email, First_Name: contact.firstName, Last_Name: contact.lastName },
        ],
        duplicate_check_fields: ['Email'],
      });
      if (!writeRes.ok)
        return { ok: false, step: 'write', status: writeRes.status, detail: writeRes.text };
      const id = writeRes.json?.data?.[0]?.details?.id
        ? String(writeRes.json.data[0].details.id)
        : null;
      if (!id) return { ok: true, id: null, readback: 'skipped_no_id', cleanup: 'skipped_no_id' };
      const readRes = await apiRequest(
        fetchImpl,
        config,
        `/crm/v8/Contacts/${encodeURIComponent(id)}`,
      );
      return {
        ok: readRes.ok,
        step: readRes.ok ? 'done' : 'readback',
        status: readRes.status,
        id,
        readback: readRes.ok ? 'passed' : 'failed',
        cleanupPath: `/crm/v8/Contacts/${encodeURIComponent(id)}`,
        detail: readRes.ok ? '' : readRes.text,
      };
    }
    case 'pipedrive': {
      const writeRes = await apiRequest(fetchImpl, config, '/api/v2/persons', 'POST', {
        name: contact.name,
        emails: [{ value: contact.email, primary: true, label: 'work' }],
      });
      if (!writeRes.ok)
        return { ok: false, step: 'write', status: writeRes.status, detail: writeRes.text };
      const id = writeRes.json?.data?.id !== undefined ? String(writeRes.json.data.id) : null;
      if (!id) return { ok: true, id: null, readback: 'skipped_no_id', cleanup: 'skipped_no_id' };
      const readRes = await apiRequest(
        fetchImpl,
        config,
        `/api/v2/persons/${encodeURIComponent(id)}`,
      );
      return {
        ok: readRes.ok,
        step: readRes.ok ? 'done' : 'readback',
        status: readRes.status,
        id,
        readback: readRes.ok ? 'passed' : 'failed',
        cleanupPath: `/api/v2/persons/${encodeURIComponent(id)}`,
        detail: readRes.ok ? '' : readRes.text,
      };
    }
    case 'zendesk': {
      const writeRes = await apiRequest(
        fetchImpl,
        config,
        '/api/v2/users/create_or_update.json',
        'POST',
        {
          user: { email: contact.email, name: contact.name, role: 'end-user' },
        },
      );
      if (!writeRes.ok)
        return { ok: false, step: 'write', status: writeRes.status, detail: writeRes.text };
      const id = writeRes.json?.user?.id !== undefined ? String(writeRes.json.user.id) : null;
      if (!id) return { ok: true, id: null, readback: 'skipped_no_id', cleanup: 'skipped_no_id' };
      const readRes = await apiRequest(
        fetchImpl,
        config,
        `/api/v2/users/${encodeURIComponent(id)}.json`,
      );
      return {
        ok: readRes.ok,
        step: readRes.ok ? 'done' : 'readback',
        status: readRes.status,
        id,
        readback: readRes.ok ? 'passed' : 'failed',
        cleanupPath: `/api/v2/users/${encodeURIComponent(id)}.json`,
        detail: readRes.ok ? '' : readRes.text,
      };
    }
    case 'intercom': {
      const writeRes = await apiRequest(fetchImpl, config, '/contacts', 'POST', {
        role: 'user',
        email: contact.email,
        name: contact.name,
      });
      if (!writeRes.ok)
        return { ok: false, step: 'write', status: writeRes.status, detail: writeRes.text };
      const id = writeRes.json?.id ? String(writeRes.json.id) : null;
      if (!id) return { ok: true, id: null, readback: 'skipped_no_id', cleanup: 'skipped_no_id' };
      const readRes = await apiRequest(fetchImpl, config, `/contacts/${encodeURIComponent(id)}`);
      return {
        ok: readRes.ok,
        step: readRes.ok ? 'done' : 'readback',
        status: readRes.status,
        id,
        readback: readRes.ok ? 'passed' : 'failed',
        cleanupPath: `/contacts/${encodeURIComponent(id)}`,
        detail: readRes.ok ? '' : readRes.text,
      };
    }
    case 'freshdesk': {
      const writeRes = await apiRequest(fetchImpl, config, '/api/v2/contacts', 'POST', {
        email: contact.email,
        name: contact.name,
      });
      if (!writeRes.ok)
        return { ok: false, step: 'write', status: writeRes.status, detail: writeRes.text };
      const id = writeRes.json?.id !== undefined ? String(writeRes.json.id) : null;
      if (!id) return { ok: true, id: null, readback: 'skipped_no_id', cleanup: 'skipped_no_id' };
      const readRes = await apiRequest(
        fetchImpl,
        config,
        `/api/v2/contacts/${encodeURIComponent(id)}`,
      );
      return {
        ok: readRes.ok,
        step: readRes.ok ? 'done' : 'readback',
        status: readRes.status,
        id,
        readback: readRes.ok ? 'passed' : 'failed',
        cleanupPath: `/api/v2/contacts/${encodeURIComponent(id)}`,
        detail: readRes.ok ? '' : readRes.text,
      };
    }
  }
}

export async function runCrmSandboxSmoke(options) {
  const date = (options.now ?? new Date()).toISOString().slice(0, 10);
  const config = resolveProviderConfig(
    options.provider,
    options.env ?? process.env,
    options.authMode,
  );
  if (!config.configured) {
    return {
      provider: options.provider,
      date,
      result: 'skipped',
      reason: config.reason,
      limits:
        'Direct provider API smoke only; does not exercise AiLoom OAuth redirect or outbox worker.',
    };
  }

  const contact = buildSyntheticContact(options.now ?? new Date());
  const secrets = [config.token, config.email, contact.email];
  const sanitize = (value) => redactText(value, secrets).slice(0, 400);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  let healthStatus = null;
  let cleanupPath = null;
  let cleanup = 'not_needed';
  let recordId = null;
  let outcome;

  try {
    const healthRes = await apiRequest(fetchImpl, config, config.healthPath, 'GET');
    healthStatus = healthRes.status;
    if (!healthRes.ok) {
      outcome = {
        provider: options.provider,
        date,
        result: 'failed',
        step: 'health',
        httpStatus: healthRes.status,
        error: sanitize(healthRes.text || `HTTP ${healthRes.status}`),
        limits: 'Direct provider API smoke only; does not mark other providers verified.',
      };
      return outcome;
    }

    const writeOutcome = await writeAndVerifyProvider(fetchImpl, config, contact);
    recordId = writeOutcome.id ?? null;
    cleanupPath = writeOutcome.cleanupPath ?? null;

    if (!writeOutcome.ok) {
      outcome = {
        provider: options.provider,
        date,
        result: 'failed',
        step: writeOutcome.step,
        healthStatus,
        httpStatus: writeOutcome.status,
        recordId,
        error: sanitize(writeOutcome.detail || `HTTP ${writeOutcome.status}`),
        limits: 'Direct provider API smoke only; does not mark other providers verified.',
      };
      return outcome;
    }

    outcome = {
      provider: options.provider,
      date,
      result: 'passed',
      healthStatus,
      readback: writeOutcome.readback,
      cleanup: 'not_supported',
      recordId,
      limits:
        'Direct provider API contact smoke only (synthetic contact); does not exercise OAuth redirect or AiLoom outbox delivery.',
    };
    return outcome;
  } catch (err) {
    outcome = {
      provider: options.provider,
      date,
      result: 'failed',
      step: 'exception',
      healthStatus,
      recordId,
      error: sanitize(err instanceof Error ? err.message : String(err)),
      limits: 'Direct provider API smoke only; does not mark other providers verified.',
    };
    return outcome;
  } finally {
    if (cleanupPath && outcome) {
      try {
        const delRes = await apiRequest(fetchImpl, config, cleanupPath, 'DELETE');
        cleanup = delRes.ok ? 'deleted' : `delete_http_${delRes.status}`;
      } catch {
        cleanup = 'delete_failed';
      }
      outcome.cleanup = cleanup;
    }
  }
}

export function formatVerificationEntry(summary) {
  return `- **${summary.provider}, ${summary.date}:** ${summary.result}${summary.recordId ? ` (record ID \`${summary.recordId}\`, readback: ${summary.readback ?? 'n/a'}, cleanup: ${summary.cleanup ?? 'n/a'})` : ''}. ${summary.limits}`;
}

function parseArgs(argv) {
  const args = {
    provider: process.env.CRM_SMOKE_PROVIDER ?? '',
    authMode: process.env.CRM_SMOKE_AUTH_MODE ?? '',
    summaryFile: '',
    artifactFile: '',
  };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--provider' && argv[i + 1]) args.provider = argv[++i];
    else if (argv[i] === '--auth-mode' && argv[i + 1]) args.authMode = argv[++i];
    else if (argv[i] === '--summary-file' && argv[i + 1]) args.summaryFile = argv[++i];
    else if (argv[i] === '--artifact-file' && argv[i + 1]) args.artifactFile = argv[++i];
  }
  return args;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  if (!args.provider) {
    console.error(
      `Usage: node scripts/crm-sandbox-smoke.mjs --provider <${SUPPORTED_PROVIDERS.join('|')}>`,
    );
    process.exit(1);
  }
  const summary = await runCrmSandboxSmoke({
    provider: args.provider,
    authMode: args.authMode || undefined,
  });
  console.log(JSON.stringify(summary, null, 2));

  if (args.artifactFile) {
    mkdirSync(dirname(args.artifactFile), { recursive: true });
    writeFileSync(args.artifactFile, JSON.stringify(summary, null, 2) + '\n');
  }
  if (args.summaryFile) {
    const md = [
      `### CRM sandbox smoke: \`${summary.provider}\``,
      '',
      `- **Date:** ${summary.date}`,
      `- **Result:** \`${summary.result}\``,
      ...(summary.reason ? [`- **Reason:** ${summary.reason}`] : []),
      ...(summary.readback ? [`- **Readback:** ${summary.readback}`] : []),
      ...(summary.cleanup ? [`- **Cleanup:** ${summary.cleanup}`] : []),
      ...(summary.error ? [`- **Sanitized error:** \`${summary.error}\``] : []),
      `- **Limits:** ${summary.limits}`,
      '',
      'Verification entry for `docs/integrations/crm-verification.md`:',
      '',
      '```markdown',
      formatVerificationEntry(summary),
      '```',
      '',
    ].join('\n');
    appendFileSync(args.summaryFile, md);
  }

  if (summary.result === 'failed') {
    process.exit(1);
  }
}
