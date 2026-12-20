---
title: Connect Salesforce
description: Set up and safely verify AiLoom's beta Salesforce contact connector
---

AiLoom's Salesforce connector is **beta and contact-only**. It creates or updates a Salesforce
`Contact` from a visitor's name and email. It does not create cases, leads, tasks, handoff records,
or transcript records. The connector has offline contract tests, but neither OAuth nor live contact
delivery has been verified against a Salesforce sandbox. Use a sandbox or Developer Edition org
before production.

## Before you connect

- Use a Salesforce org with REST API access enabled (for example, a Developer Edition or sandbox
  org) and a user whose profile or permission set grants **Read**, **Create**, and **Edit** on the
  `Contact` object and its `Email`, `FirstName`, and `LastName` fields.
- Find your org's My Domain HTTPS origin, such as `https://yourorg.my.salesforce.com` for
  production/Developer Edition or `https://yourorg--sandbox.sandbox.my.salesforce.com` for a
  sandbox. Enter only the HTTPS origin with no path, query, or fragment.
  - When the tenant URL is `test.salesforce.com` or ends with `.sandbox.my.salesforce.com`, AiLoom
    uses `https://test.salesforce.com/services/oauth2/authorize` and
    `https://test.salesforce.com/services/oauth2/token` for OAuth. Otherwise it uses
    `https://login.salesforce.com/services/oauth2/authorize` and
    `https://login.salesforce.com/services/oauth2/token`.
- Choose either OAuth or a manually supplied bearer token. OAuth requires registering a Salesforce
  External Client App (or Connected App) and setting its consumer key and secret in AiLoom. The
  manual path is for an operator who already has a valid Salesforce access token.

## Configure Salesforce OAuth

Register an app in Salesforce Setup with OAuth enabled and the authorization-code flow. Salesforce
documents [External Client Apps](https://help.salesforce.com/s/articleView?id=sf.external_client_apps.htm&type=5)
and [OAuth 2.0 Web Server Flow](https://help.salesforce.com/s/articleView?id=sf.remoteaccess_oauth_web_server_flow.htm&type=5).

1. Set the app's Callback URL to the exact callback for your AiLoom installation:

   ```text
   https://<your-ailoom-public-origin>/v1/integrations/oauth/callback/salesforce
   ```

   `<your-ailoom-public-origin>` is the public HTTPS origin configured as `PUBLIC_URL`, without a
   trailing path. For example, if `PUBLIC_URL=https://support.example.com`, register
   `https://support.example.com/v1/integrations/oauth/callback/salesforce`. The URI must match
   exactly.

2. Select the OAuth scopes `api` and `refresh_token` (`offline_access` / refresh token) so AiLoom
   can call the Salesforce REST API and refresh expiring access tokens.

3. Copy the app's Consumer Key (`clientId`) and Consumer Secret (`clientSecret`) and configure the
   instance's `CRM_OAUTH_CLIENTS` secret as JSON:

   ```json
   { "salesforce": { "clientId": "<consumer-key>", "clientSecret": "<consumer-secret>" } }
   ```

   Store this in the server's secret/configuration mechanism. Do not put the consumer secret in the
   browser, commit it, or share it with workspace users. Restart or redeploy the API as required by
   the instance's secret-loading setup.

4. In AiLoom, open **Workspace → Settings → Integrations**, choose **Salesforce**, enter a
   connection name and your My Domain HTTPS origin, then select **Continue with OAuth**. Sign in as
   the integration user and approve the requested `api` and `refresh_token` scopes.

## Connect with a bearer token manually

If you already have a Salesforce bearer access token from a trusted token-acquisition process,
choose **Salesforce**, enter the connection name, your My Domain HTTPS origin, and the token in
**Access token or API key**, then choose **Connect**. The token is stored as an encrypted
credential and sent as a bearer token. AiLoom does not obtain or refresh tokens entered manually;
when one expires or is revoked, create a connection with a replacement token. Do not paste a consumer
secret, refresh token, or access token into an issue or support message.

## Test access and verify a contact write

**Test connection** calls Salesforce's read-only `/services/data/v68.0/limits` endpoint. It checks
that the tenant origin and credential can reach the Salesforce REST API, but it does not create or
update a contact and does not confirm `Contact` object permissions.

To verify a write, use a test workspace and a synthetic visitor with a unique email and name. From a
page that has loaded the AiLoom widget, identify that visitor:

```js
await AiloomChat.identify({
  externalId: 'crm-smoke-salesforce-001',
  email: 'crm-smoke-salesforce-001@example.com',
  name: 'AiLoom CRM Smoke Test',
});
```

The connector queries Salesforce `Contact` records for an exact `Email` match. It creates a
`Contact` if there is no match, patches the single matching `Contact`, and rejects ambiguous
multiple matches. Only `Email`, `FirstName` (when a last name is present), and `LastName` are
written.

1. Wait for the event in AiLoom's **Recent CRM events** to show **Delivered**.
2. Search the connected Salesforce org for the synthetic email and verify the `Contact` record
   yourself. **Delivered** means Salesforce returned a successful response; AiLoom does not read
   the contact back after the write.
3. Delete the synthetic `Contact` from the test org and disconnect the temporary AiLoom integration.

Follow the shared [CRM live-sandbox smoke checklist](https://github.com/li4nee/ailoom/blob/main/docs/integrations/crm-verification.md#live-sandbox-smoke)
for the common verification and cleanup steps. Test connection alone is not evidence of a contact
write. The [provider matrix](https://github.com/li4nee/ailoom/blob/main/docs/integrations/crm-provider-matrix.md)
tracks provider status; Salesforce remains beta until a sandbox delivery is recorded.

## Disconnect and reauthorize

- **Disconnect:** Disconnecting a Salesforce integration in **Workspace → Settings → Integrations**
  deletes its encrypted credentials from AiLoom and skips any queued outbox events. It does not
  delete contacts already synced to Salesforce.
- **Reauthorize:** If an OAuth token is revoked or refresh fails, AiLoom marks the connection as
  needing reauthorization. Reconnect with **Continue with OAuth** (or replace a manually supplied
  bearer token by creating a new connection).

## References

- [OAuth 2.0 Web Server Flow](https://help.salesforce.com/s/articleView?id=sf.remoteaccess_oauth_web_server_flow.htm&type=5)
  — Salesforce authorization-code flow, callback URL, and token refresh.
- [External Client Apps](https://help.salesforce.com/s/articleView?id=sf.external_client_apps.htm&type=5)
  — registering an OAuth app and configuring scopes.
- [Salesforce sObject REST API](https://developer.salesforce.com/docs/atlas.en-us.api_rest.meta/api_rest/resources_sobject_basic_info.htm)
  — Contact create, update, and limits endpoints.

Provider references checked on 2026-12-20. Recheck Salesforce's setup steps before changing a
production integration.
