# app-integration

Lets AI assistants (Open WebUI and any other MCP host) use your app. The app gets an
[MCP](https://modelcontextprotocol.io) endpoint (Streamable HTTP, stateless) and a result card
([MCP Apps](https://modelcontextprotocol.io/extensions/apps/overview)) that the host shows in the chat.
Nothing in it is specific to one assistant.

The layer holds the parts every app would otherwise copy: the endpoint with its status codes, the two
ways to identify the caller, the Entra on-behalf-of exchange, the card page and the tool result helpers.
The app keeps what is its own: the tools, their descriptions and what they call.

## Install

```ts
// nuxt.config.ts
export default defineNuxtConfig({
    extends: [["github:DCC-BS/nuxt-layers/app-integration", { install: true }]],
});
```

The app also lists `@modelcontextprotocol/sdk` (and `zod`) in its own `package.json`, because its tool
server imports `McpServer` and `z` itself.

## Use

Three files in the app.

```ts
// server/api/integration/mcp.ts
export default defineMcpEndpoint({
    enabled: (event) => Boolean(integrationSettings(event).apiKey),
    authenticate: (event) =>
        requireApiKey(event, integrationSettings(event).apiKey),
    createServer: (event) =>
        createIntegrationServer({ appUrl: appUrlOf(event) }),
});
```

```ts
// server/utils/integration/server.ts
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export function createIntegrationServer(context: {
    appUrl: string;
}): McpServer {
    const server = new McpServer({ name: "my-app", version: "1.0.0" });

    const resourceUri = registerResultCard(server, {
        name: "text-card",
        uri: "ui://my-app/text-card",
        title: "Ergebnis",
        description: "Karte mit dem Ergebnis",
        appName: "Meine App",
        resultField: "result",
        waiting: "Wird bearbeitet …",
        failed: "Die Bearbeitung ist fehlgeschlagen.",
        cancelled: "Die Bearbeitung wurde abgebrochen.",
        sourceLabel: "Originaltext",
        openLabel: "In Meine App öffnen",
        deepLink: { text: "result" },
    });

    server.registerTool(
        "do_something",
        {
            description: "Beschreibung für das Modell, auf Deutsch.",
            inputSchema: { text: z.string().min(1).max(20_000) },
            _meta: { ui: { resourceUri } },
        },
        async (args, extra) => {
            try {
                return toolResult({
                    result: await run(args.text),
                    app_url: context.appUrl,
                });
            } catch {
                return toolError("Die App ist gerade nicht erreichbar.");
            }
        },
    );
    return server;
}
```

The third file is the app's own page that reads the link the card opens (`?text=…`), if it has one.

## Who is calling

| Mode          | Use when                                | Endpoint code                                                                                                                                          | Settings                                                                       |
| ------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| API key       | the app needs no user identity          | `requireApiKey(event, key)`                                                                                                                            | `NUXT_INTEGRATION_API_KEY`                                                     |
| User identity | the backend must see the signed-in user | `await requireEntraToken(event, { clientId, tenantId })`, then `exchangeOnBehalfOf(extra.authInfo.token, oboConfigOf(event, "Meine App"))` in the tool | `NUXT_INTEGRATION_CLIENT_ID`, `_CLIENT_SECRET`, `_TENANT_ID`, `_API_CLIENT_ID` |

`requireEntraToken` accepts a token only if it names this app as audience, comes from the configured tenant, has not
expired and carries Entra's RS256 signature (checked against the tenant's published keys, cached for six hours). It
answers 401 with a readable reason otherwise, and 503 when the keys cannot be fetched. The exchange then makes Entra
check the token once more. Exchanged tokens are cached per caller token until a minute before they expire.

An endpoint answers 404 while `enabled` is false. For an enabled endpoint it answers 401 without a valid caller, and
405 to a valid caller who does not use POST: the caller is checked first, so an anonymous GET gets 401.

## Runtime config

`runtimeConfig.integration`, each key settable as `NUXT_INTEGRATION_<KEY>`:

| Key                                    | Meaning                                                                           |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| `appUrl`                               | public URL of the app for the card's open button; empty uses the request's origin |
| `apiKey`                               | shared secret of the API key mode                                                 |
| `clientId`, `clientSecret`, `tenantId` | Entra registration of this frontend (user identity mode)                          |
| `apiClientId`, `apiScope`              | registration and scope of the backend (`user_impersonation` by default)           |
| `authority`                            | token service base URL; only tests change it                                      |

## Auto-imported (server)

| Name                                                              | What                                                                                               |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `defineMcpEndpoint`, `requireApiKey`, `requireEntraToken`         | the endpoint and the two ways to identify the caller                                               |
| `registerResultCard`, `buildResultCard`, `MCP_APP_MIME_TYPE`      | the card resource; `ResultCardOptions` lists its settings                                          |
| `toolResult`, `toolError`                                         | tool results; the text block repeats the structured content so Open WebUI shows the model one copy |
| `exchangeOnBehalfOf`, `OboError`, `oboConfigOf`                   | Entra on-behalf-of exchange                                                                        |
| `integrationSettings`, `appUrlOf`                                 | runtime config and the app URL                                                                     |
| `bearerOf`, `hasValidBearer`, `tokenMismatch`, `tokenFingerprint` | token helpers                                                                                      |

## The card

One self-contained HTML page (no external requests, empty CSP) that speaks the app side of MCP Apps over
postMessage. It shows the result in `structuredContent[resultField]`, a folded block with the tool argument `text`,
**Kopieren**, and an open button when the result has `app_url`. `headlineScript` (source of
`function headline(data)`) sets the small text next to the app name, `deepLink` sets what the open button puts into
the app's URL. Texts are German; pass them in.

## Tests

`tests/unit/appIntegration.test.ts` covers the helpers. `tests/e2e/layers.test.ts` calls the fixture's two endpoints
(`tests/fixture/server/api/integration/`) through MCP, with a stand-in for Entra's token endpoint.
