import { createSign, generateKeyPairSync } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath } from "node:url";
import { $fetch, fetch, setup } from "@nuxt/test-utils/e2e";
import { afterAll, beforeEach, describe, expect, it } from "vitest";

function layer(name: string): string {
    return fileURLToPath(new URL(`../../${name}`, import.meta.url));
}

type Received = {
    method?: string;
    url?: string;
    body: string;
    contentType?: string;
    requestId?: string;
};

// A stand-in for the app's Python backend (API_URL).
const backend = {
    received: [] as Received[],
    readinessStatus: 200,
    echoStatus: 200,
    tokenRequests: [] as URLSearchParams[],
};

function readBody(req: IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
        let data = "";
        req.on("data", (chunk) => {
            data += chunk;
        });
        req.on("end", () => resolve(data));
    });
}

const signingKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 });

const backendServer = createServer(async (req, res) => {
    const body = await readBody(req);
    backend.received.push({
        method: req.method,
        url: req.url,
        body,
        contentType: req.headers["content-type"],
        requestId: req.headers["x-request-id"] as string | undefined,
    });
    res.setHeader("Content-Type", "application/json");

    if (req.url === "/health/readiness") {
        res.statusCode = backend.readinessStatus;
        res.end(JSON.stringify({ status: backend.readinessStatus === 200 ? "ready" : "down" }));
        return;
    }
    if (req.url?.startsWith("/echo/")) {
        res.statusCode = backend.echoStatus;
        res.end(
            backend.echoStatus === 200
                ? JSON.stringify({ echoed: JSON.parse(body || "null") })
                : JSON.stringify({ errorId: "not_found", debugMessage: "no such item" }),
        );
        return;
    }
    if (req.url === "/tenant-1/discovery/v2.0/keys") {
        // Stand-in for the tenant's published signing keys.
        res.end(JSON.stringify({ keys: [{ ...signingKey.publicKey.export({ format: "jwk" }), kid: "key-1", use: "sig" }] }));
        return;
    }
    if (req.url === "/tenant-1/oauth2/v2.0/token") {
        // Stand-in for Entra's token endpoint (on-behalf-of exchange).
        const form = new URLSearchParams(body);
        backend.tokenRequests.push(form);
        res.end(
            JSON.stringify({
                access_token: `backend-token-for-${form.get("assertion")}`,
                expires_in: 3600,
            }),
        );
        return;
    }
    if (req.url === "/items") {
        res.end(JSON.stringify([1, 2, 3]));
        return;
    }
    res.statusCode = 404;
    res.end("{}");
});

await new Promise<void>((resolve) => backendServer.listen(0, "127.0.0.1", resolve));
const backendUrl = `http://127.0.0.1:${(backendServer.address() as AddressInfo).port}`;

afterAll(() => {
    backendServer.close();
});

beforeEach(() => {
    backend.received = [];
    backend.readinessStatus = 200;
    backend.echoStatus = 200;
    backend.tokenRequests = [];
});

// Build-time env: same switches the apps use, pointed at this checkout.
process.env.NUXT_LAYERS_LOCAL = "true";
process.env.AUTH_LAYER_URI = layer("no-auth");
process.env.LOGGER_LAYER_URI = layer("pino-logger");

await setup({
    rootDir: fileURLToPath(new URL("../fixture", import.meta.url)),
    build: true,
    server: true,
    env: {
        NUXT_API_URL: backendUrl,
        NUXT_PUBLIC_APP_CONFIG_APP_LIST_URL_TEMPLATE: "https://{APP_NAME}.example.test",
        NUXT_INTEGRATION_API_KEY: "test-key",
        NUXT_INTEGRATION_APP_URL: "https://app.example.test",
        NUXT_INTEGRATION_CLIENT_ID: "front-id",
        NUXT_INTEGRATION_CLIENT_SECRET: "front-secret",
        NUXT_INTEGRATION_TENANT_ID: "tenant-1",
        NUXT_INTEGRATION_API_CLIENT_ID: "back-id",
        NUXT_INTEGRATION_AUTHORITY: backendUrl,
    },
});

describe("health_check", () => {
    it("answers liveness and startup without touching the backend", async () => {
        const liveness = await $fetch<{ status: string; uptime: number }>("/api/health/liveness");
        expect(liveness.status).toBe("up");
        expect(liveness.uptime).toBeGreaterThan(0);

        const startup = await $fetch<{ status: string }>("/api/health/startup");
        expect(startup.status).toBe("started");
        expect(backend.received).toHaveLength(0);
    });

    it("is ready when the backend is ready", async () => {
        const readiness = await $fetch<{ status: string; checks: { api: string } }>(
            "/api/health/readiness",
        );
        expect(readiness).toEqual({ status: "ready", checks: { api: "connected" } });
        expect(backend.received.map((r) => r.url)).toEqual(["/health/readiness"]);
    });

    it("returns 503 when the backend is not ready", async () => {
        backend.readinessStatus = 500;
        const res = await fetch("/api/health/readiness");
        expect(res.status).toBe(503);
    });
});

describe("backend_communication", () => {
    it("forwards method, path and query parameters, and the JSON body", async () => {
        const result = await $fetch("/api/proxy/42?q=hello", {
            method: "POST",
            body: { text: "Grüezi" },
        });

        expect(result).toEqual({ echoed: { text: "Grüezi" } });
        expect(backend.received).toHaveLength(1);
        expect(backend.received[0]).toMatchObject({
            method: "POST",
            url: "/echo/42?q=hello",
            contentType: "application/json",
        });
        expect(JSON.parse(backend.received[0]?.body ?? "")).toEqual({ text: "Grüezi" });
    });

    it("reports backend errors as errors, not as success", async () => {
        backend.echoStatus = 404;
        const res = await fetch("/api/proxy/7", {
            method: "POST",
            body: "{}",
            headers: { "Content-Type": "application/json" },
        });
        expect(res.ok).toBe(false);
    });

    // communication.bs.js' ApiError carries `status` (not `statusCode`); it used to become a 500.
    it("keeps the backend's status code", async () => {
        backend.echoStatus = 404;
        const res = await fetch("/api/proxy/7", {
            method: "POST",
            body: "{}",
            headers: { "Content-Type": "application/json" },
        });
        expect(res.status).toBe(404);
    });

    it("sends GET without a body and applies postMap", async () => {
        const result = await $fetch("/api/items");
        expect(result).toEqual({ wrapped: [1, 2, 3] });
        expect(backend.received[0]).toMatchObject({ method: "GET", url: "/items", body: "" });
    });

    it("forwards the incoming X-Request-ID to the backend", async () => {
        await $fetch("/api/items", { headers: { "X-Request-ID": "req-1234" } });
        expect(backend.received[0]?.requestId).toBe("req-1234");
    });

    it("generates a request id when the caller sends none (or an invalid one)", async () => {
        await $fetch("/api/items");
        await $fetch("/api/items", { headers: { "X-Request-ID": "not a valid id" } });
        for (const received of backend.received) {
            expect(received.requestId).toMatch(/^[0-9a-f-]{36}$/);
        }
    });
});

describe("logger + pino-logger", () => {
    it("puts a logger on every server request", async () => {
        expect(await $fetch("/api/log")).toEqual({ logged: true });
    });
});

describe("app page (auth + no-auth, dcc-app-config, feedback-control)", () => {
    it("renders on the server", async () => {
        const html = await $fetch<string>("/");

        // no-auth: auth is off and there is no user
        expect(html).toContain('data-test="auth-enabled">false<');
        // dcc-app-config: the other apps, linked through the URL template
        expect(html).toContain('href="https://transcribo.example.test"');
        expect(html).not.toContain(">TextMate<");
    });
});

describe("feedback-control", () => {
    it("rejects an invalid feedback body before calling GitHub", async () => {
        const res = await fetch("/api/feedback", {
            method: "POST",
            body: JSON.stringify({ message: "hi", email: "not-an-email" }),
            headers: { "Content-Type": "application/json" },
        });
        expect(res.ok).toBe(false);
    });

    it("rejects feedback without any text", async () => {
        for (const message of ["", "   "]) {
            const res = await fetch("/api/feedback", {
                method: "POST",
                body: JSON.stringify({
                    message,
                    rating: "good",
                    email: "user@example.com",
                }),
                headers: { "Content-Type": "application/json" },
            });
            expect(res.ok).toBe(false);
            // 400: rejected by validation, not by a failed GitHub call.
            expect(res.status).toBe(400);
        }
    });
});

// A token signed like Entra's: RS256, with the key id the stand-in key server publishes.
function jwt(claims: Record<string, unknown>, key = signingKey.privateKey): string {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const unsigned = `${part({ alg: "RS256", kid: "key-1" })}.${part({ iss: `${backendUrl}/tenant-1/v2.0`, ...claims })}`;
    const signature = createSign("RSA-SHA256").update(unsigned).sign(key).toString("base64url");
    return `${unsigned}.${signature}`;
}

async function mcp(path: string, bearer: string | undefined, method: string, params: unknown = {}) {
    const response = await fetch(path, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return {
        status: response.status,
        headers: response.headers,
        body: (await response.json().catch(() => undefined)) as
            | { result?: Record<string, any>; error?: unknown }
            | undefined,
    };
}

describe("app-integration (API key)", () => {
    const path = "/api/integration/mcp";

    it("answers 401 without the key and 405 for GET with it", async () => {
        expect((await mcp(path, undefined, "tools/list")).status).toBe(401);
        const wrong = await mcp(path, "wrong", "tools/list");
        expect(wrong.status).toBe(401);
        expect(wrong.headers.get("www-authenticate")).toBe("Bearer");
        const get = await fetch(path, { headers: { Authorization: "Bearer test-key" } });
        expect(get.status).toBe(405);
    });

    it("lists the tool with its card, reads the card and runs the tool", async () => {
        const list = await mcp(path, "test-key", "tools/list");
        expect(list.status).toBe(200);
        const tool = list.body?.result?.tools[0];
        expect(tool.name).toBe("shout");
        expect(tool._meta.ui.resourceUri).toBe("ui://sample/sample-card");

        const card = await mcp(path, "test-key", "resources/read", { uri: "ui://sample/sample-card" });
        const content = card.body?.result?.contents[0];
        expect(content.mimeType).toBe("text/html;profile=mcp-app");
        expect(content.text).toContain("<title>Sample</title>");
        expect(content._meta.ui.csp).toEqual({});

        const call = await mcp(path, "test-key", "tools/call", { name: "shout", arguments: { text: "hallo" } });
        expect(call.body?.result?.structuredContent).toEqual({
            result: "HALLO",
            label: "Gross",
            lang: "de",
            app_url: "https://app.example.test",
        });
        expect(JSON.parse(call.body?.result?.content[0].text)).toEqual(call.body?.result?.structuredContent);
    });
});

describe("app-integration (user identity)", () => {
    const path = "/api/integration/mcp-user";
    const good = { aud: "front-id", tid: "tenant-1", exp: Math.floor(Date.now() / 1000) + 3600 };

    it("rejects a token for another app with a readable reason", async () => {
        const wrongAudience = await mcp(path, jwt({ ...good, aud: "other" }), "tools/list");
        expect(wrongAudience.status).toBe(401);
        expect(wrongAudience.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');
        expect((await mcp(path, jwt({ ...good, exp: 1 }), "tools/list")).status).toBe(401);
        expect((await mcp(path, undefined, "tools/list")).status).toBe(401);
        expect(backend.tokenRequests).toHaveLength(0);
    });

    it("rejects claims that fit but were not signed by the tenant's key", async () => {
        const forged = await mcp(path, jwt(good, otherKey.privateKey), "tools/list");
        expect(forged.status).toBe(401);
        expect(forged.headers.get("www-authenticate")).toBe('Bearer error="invalid_token"');

        const wrongIssuer = await mcp(path, jwt({ ...good, iss: "https://evil.example/tenant-1/v2.0" }), "tools/list");
        expect(wrongIssuer.status).toBe(401);

        const unsigned = `${jwt(good).split(".").slice(0, 2).join(".")}.`;
        expect((await mcp(path, unsigned, "tools/list")).status).toBe(401);
    });

    it("accepts a signed token for tools/list", async () => {
        expect((await mcp(path, jwt(good), "tools/list")).status).toBe(200);
    });

    it("exchanges the caller's token on behalf of the user for the backend scope", async () => {
        const token = jwt(good);
        const call = await mcp(path, token, "tools/call", { name: "shout", arguments: { text: "x" } });

        expect(call.body?.result?.structuredContent.result).toBe(`backend-token-for-${token}`);
        expect(backend.tokenRequests).toHaveLength(1);
        const form = backend.tokenRequests[0];
        expect(form?.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
        expect(form?.get("requested_token_use")).toBe("on_behalf_of");
        expect(form?.get("client_id")).toBe("front-id");
        expect(form?.get("client_secret")).toBe("front-secret");
        expect(form?.get("scope")).toBe("api://back-id/user_impersonation");
    });
});
