---
title: Connect Salesforce
description: Set up and verify a Salesforce contact integration with AiLoom
---

AiLoom sends identified contact updates to Salesforce. The connector creates or updates Contact records using the contact's email address. It does not create deals, tickets, conversation activities, or transcript records.

Use a Salesforce Developer Edition org or a sandbox where you can safely create and remove a synthetic contact.

## Choose a credential
### Manual bearer token for your own org

Use a manually provided bearer token when connecting a Salesforce org you control.

In AiLoom, open **Workspace → Settings → Integrations**, select **Salesforce**, and choose manual authentication. Provide the Salesforce access token and the org's instance URL as the base URL.

The base URL must use HTTPS and should be the Salesforce instance URL returned during authentication, for example:

```text
https://your-instance.my.salesforce.com
```

Give the connection a recognizable name and connect.

AiLoom uses the bearer token to access the Salesforce API. The **Test connection** action checks the Salesforce health endpoint; it does not verify contact write permissions.

Use OAuth when possible, especially when token refresh and customer authorization are needed.


### OAuth for Salesforce

OAuth is the recommended way to connect Salesforce to AiLoom.

The operator of the AiLoom instance must register a Salesforce Connected App or External Client App, configure its client ID and client secret in `CRM_OAUTH_CLIENTS`, and add the exact callback URL to the Salesforce app.

The callback URL is:

```text
https://<your-ailoom-host>/v1/integrations/oauth/callback/salesforce
```

Use HTTPS and ensure the host matches the instance's `PUBLIC_URL`.

For a production Salesforce org, use:

- Authorization URL: `https://login.salesforce.com`
- Token URL: `https://login.salesforce.com/services/oauth2/token`

For a Salesforce sandbox, use:

- Authorization URL: `https://test.salesforce.com`
- Token URL: `https://test.salesforce.com/services/oauth2/token`

Configure the server-side environment setting as JSON:

```dotenv
CRM_OAUTH_CLIENTS={"salesforce":{"clientId":"YOUR_CLIENT_ID","clientSecret":"YOUR_CLIENT_SECRET"}}
```

Replace the placeholders with the Connected App's actual credentials. Do not commit real credentials to GitHub.

The OAuth scope must include:

- `api`
- `refresh_token`

Restart AiLoom after changing the environment configuration. Then select **Continue with OAuth** in the Integrations page and authorize the intended Salesforce org.

Salesforce OAuth is implemented in AiLoom, but live OAuth verification has not yet been completed.

## Verify a contact write

1. In a test workspace, create a bot/widget and allow the test page's origin.
2. Connect Salesforce using OAuth and select **Test connection**. This checks access to Salesforce; it does not write a contact.
3. Identify a synthetic widget visitor with a unique email address you control. For example:

   ```js
   await AiloomChat.identify({
     externalId: 'crm-smoke-salesforce-001',
     email: 'crm-smoke-salesforce-001@example.com',
     name: 'AiLoom Salesforce Smoke Test',
   });
   ```

4. Open **Recent CRM events** and wait for the contact event to show **Delivered**.
5. Open Salesforce and search for the test email in the Contacts object to verify the record.
6. Delete the synthetic contact in Salesforce and disconnect the temporary AiLoom integration.

**Note:** Test connection checks the Salesforce health endpoint. A successful connection test does not confirm that a contact write works.

## Troubleshooting

- **401 / unauthorized:** Check that the OAuth access token is valid. Reconnect Salesforce through OAuth if authorization has expired.
- **403 / forbidden:** Check that the Salesforce Connected App has the required API permissions and that the authorizing user has access to Contact records.
- **No CRM event:** Ensure `identify()` runs for a verified visitor in the correct workspace and includes a valid email address.
- **Multiple matching contacts:** AiLoom may reject the update if multiple Salesforce Contacts match the same email address. Check for duplicate Contact records.
- **OAuth unavailable:** Confirm `CRM_OAUTH_CLIENTS` is valid JSON and that the registered callback exactly matches `PUBLIC_URL/v1/integrations/oauth/callback/salesforce`.
- **Sandbox connection failure:** Confirm that the Salesforce sandbox uses the `test.salesforce.com` OAuth endpoints.
