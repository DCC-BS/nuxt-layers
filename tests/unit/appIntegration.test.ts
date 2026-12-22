import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildResultCard } from "../../app-integration/server/utils/mcpCard";
import {
    clearOboCache,
    exchangeOnBehalfOf,
    type OboConfig,
} from "../../app-integration/server/utils/mcpObo";
import { toolError, toolResult } from "../../app-integration/server/utils/mcpTool";
import {
    bearerOf,
    hasValidBearer,
    tokenFingerprint,
    tokenMismatch,
    unverifiedClaims,
} from "../../app-integration/server/utils/mcpToken";

function jwt(claims: Record<string, unknown>): string {
    const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    return `${part({ alg: "RS256" })}.${part(claims)}.signature`;
}

describe("bearerOf / hasValidBearer", () => {
    it("reads the token of a Bearer header and nothing else", () => {
        expect(bearerOf("Bearer abc")).toBe("abc");
        expect(bearerOf("bearer abc")).toBe("abc");
        expect(bearerOf("Basic abc")).toBeUndefined();
        expect(bearerOf("Bearer a b")).toBeUndefined();
        expect(bearerOf(undefined)).toBeUndefined();
    });

    it("compares the key, and never accepts an empty one", () => {
        expect(hasValidBearer("Bearer secret", "secret")).toBe(true);
        expect(hasValidBearer("Bearer secre", "secret")).toBe(false);
        expect(hasValidBearer("Bearer secret", "")).toBe(false);
        expect(hasValidBearer(undefined, "secret")).toBe(false);
    });
});

describe("tokenMismatch", () => {
    const expected = { clientId: "front", tenantId: "tenant", now: 1000 };
    const good = { aud: "front", tid: "tenant", exp: 2000 };

    it("accepts a token for this app, with or without the api:// prefix", () => {
        expect(tokenMismatch(jwt(good), expected)).toBeUndefined();
        expect(tokenMismatch(jwt({ ...good, aud: "api://front" }), expected)).toBeUndefined();
    });

    it("names what is wrong", () => {
        expect(tokenMismatch("not-a-jwt", expected)).toMatch(/gültiges Token/);
        expect(tokenMismatch(jwt({ ...good, aud: "other" }), expected)).toMatch(/andere Anwendung/);
        expect(tokenMismatch(jwt({ ...good, tid: "other" }), expected)).toMatch(/anderen Verzeichnis/);
        expect(tokenMismatch(jwt({ ...good, exp: 999 }), expected)).toMatch(/abgelaufen/);
    });

    it("skips the tenant check when no tenant is configured", () => {
        expect(tokenMismatch(jwt({ ...good, tid: "other" }), { ...expected, tenantId: "" })).toBeUndefined();
    });

    it("reads claims without trusting them, and fingerprints without keeping the token", () => {
        expect(unverifiedClaims(jwt(good))).toEqual(good);
        expect(tokenFingerprint("x")).toMatch(/^[0-9a-f]{64}$/);
        expect(tokenFingerprint("x")).not.toContain("x".repeat(2));
    });
});

describe("exchangeOnBehalfOf", () => {
    const config: OboConfig = {
        appName: "Sample",
        clientId: "front",
        clientSecret: "shh",
        tenantId: "tenant",
        apiClientId: "back",
        apiScope: "user_impersonation",
        authority: "https://login.test",
    };

    function respond(status: number, body: unknown): Response {
        return new Response(JSON.stringify(body), { status });
    }

    beforeEach(() => {
        clearOboCache();
        vi.restoreAllMocks();
    });

    it("posts the jwt-bearer grant for the backend scope and returns the token", async () => {
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async () => respond(200, { access_token: "backend-token", expires_in: 3600 }));

        await expect(exchangeOnBehalfOf("user-token", config)).resolves.toBe("backend-token");

        const [url, init] = fetchMock.mock.calls[0] ?? [];
        expect(url).toBe("https://login.test/tenant/oauth2/v2.0/token");
        const body = new URLSearchParams(String((init as RequestInit).body));
        expect(body.get("grant_type")).toBe("urn:ietf:params:oauth:grant-type:jwt-bearer");
        expect(body.get("requested_token_use")).toBe("on_behalf_of");
        expect(body.get("scope")).toBe("api://back/user_impersonation");
        expect(body.get("assertion")).toBe("user-token");
    });

    it("caches per assertion until shortly before expiry", async () => {
        const fetchMock = vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async () => respond(200, { access_token: "t", expires_in: 3600 }));

        await exchangeOnBehalfOf("a", config, { now: 0 });
        await exchangeOnBehalfOf("a", config, { now: 1000 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await exchangeOnBehalfOf("b", config, { now: 1000 });
        expect(fetchMock).toHaveBeenCalledTimes(2);
        await exchangeOnBehalfOf("a", config, { now: 3_600_000 });
        expect(fetchMock).toHaveBeenCalledTimes(3);
    });

    it("maps Entra errors to a reason without leaking Entra text", async () => {
        vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
            respond(400, { error: "invalid_grant", error_description: "AADSTS65001 secret detail" }),
        );
        const error = await exchangeOnBehalfOf("a", config).catch((e: unknown) => e);
        expect(error).toMatchObject({ name: "OboError", reason: "consent" });
        expect((error as Error).message).toContain("Sample");
        expect((error as Error).message).not.toContain("AADSTS");

        vi.spyOn(globalThis, "fetch").mockImplementation(async () => respond(503, {}));
        await expect(exchangeOnBehalfOf("b", config)).rejects.toMatchObject({ reason: "unavailable" });

        vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
        await expect(exchangeOnBehalfOf("c", config)).rejects.toMatchObject({ reason: "unavailable" });
    });
});

describe("tool results", () => {
    it("repeats the structured content as the text block", () => {
        const result = toolResult({ result: "x" });
        expect(result.structuredContent).toEqual({ result: "x" });
        expect(JSON.parse(result.content[0]?.text ?? "")).toEqual({ result: "x" });
    });

    it("marks errors", () => {
        expect(toolError("kaputt")).toEqual({
            isError: true,
            content: [{ type: "text", text: "kaputt" }],
        });
    });
});

describe("buildResultCard", () => {
    const options = {
        appName: "Sample <App>",
        resultField: "result",
        waiting: "Warten </script> …",
        failed: "Fehlgeschlagen.",
        cancelled: "Abgebrochen.",
        sourceLabel: "Originaltext",
        openLabel: "Öffnen",
    };

    it("is a self-contained page: no external requests", () => {
        const html = buildResultCard(options);
        expect(html).not.toMatch(/https?:\/\//);
        expect(html).not.toMatch(/<(link|img|iframe)\b/);
    });

    it("escapes the app name and keeps texts from ending the script early", () => {
        const html = buildResultCard(options);
        expect(html).toContain("<title>Sample &lt;App&gt;</title>");
        // one closing script tag: the one that ends the card's script
        expect(html.match(/<\/script>/g)).toHaveLength(1);
    });

    it("contains a script that parses", () => {
        const html = buildResultCard({
            ...options,
            headlineScript: 'function headline(data) { return data.label; }',
            deepLink: { text: "input", params: { target: "target_language" } },
        });
        const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
        expect(() => new Function(script)).not.toThrow();
    });
});
