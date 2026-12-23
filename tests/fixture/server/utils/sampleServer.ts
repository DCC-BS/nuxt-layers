import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

/** A tool server built the way an app builds one, from the app-integration layer's helpers. */
export function createSampleServer(
    appUrl: string,
    run: (text: string, token: string | undefined) => Promise<string>,
): McpServer {
    const server = new McpServer({ name: "sample", version: "1.0.0" });
    const resourceUri = registerResultCard(server, {
        name: "sample-card",
        uri: "ui://sample/sample-card",
        title: "Beispiel",
        description: "Karte mit dem Ergebnis",
        appName: "Sample",
        resultField: "result",
        waiting: "Wird bearbeitet …",
        failed: "Fehlgeschlagen.",
        cancelled: "Abgebrochen.",
        sourceLabel: "Originaltext",
        openLabel: "In Sample öffnen",
        headlineScript:
            'function headline(data) { return data.label || ""; }',
        deepLink: { text: "result", params: { lang: "lang" } },
    });
    server.registerTool(
        "shout",
        {
            description: "Wandelt einen Text in Grossbuchstaben um.",
            inputSchema: { text: z.string().min(1) },
            _meta: { ui: { resourceUri } },
        },
        async (args, extra) => {
            try {
                const result = await run(args.text, extra.authInfo?.token);
                return toolResult({
                    result,
                    label: "Gross",
                    lang: "de",
                    app_url: appUrl,
                });
            } catch (error) {
                return toolError(
                    error instanceof Error ? error.message : "Fehler",
                );
            }
        },
    );
    return server;
}
