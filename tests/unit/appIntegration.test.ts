import { createSign, generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { buildResultCard } from "../../app-integration/server/utils/mcpCard";
import {
    clearSigningKeyCache,
    SigningKeysUnavailableError,
    signatureMismatch,
} from "../../app-integration/server/utils/mcpJwt";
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
        const script = /<script>([\s\S]*)<\/script>/i.exec(html)?.[1] ?? "";
        expect(() => new Function(script)).not.toThrow();
    });
});

describe("signatureMismatch", () => {
    const authority = "https://login.test";
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1" };

    function signed(claims: Record<string, unknown>, kid = "k1", key = privateKey): string {
        const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
        const unsigned = `${part({ alg: "RS256", kid })}.${part({ tid: "t", iss: `${authority}/t/v2.0`, ...claims })}`;
        return `${unsigned}.${createSign("RSA-SHA256").update(unsigned).sign(key).toString("base64url")}`;
    }
    const expected = { tenantId: "t", authority, now: 1_000_000 };

    beforeEach(() => {
        clearSigningKeyCache();
        vi.restoreAllMocks();
    });

    function serveKeys(keys: unknown[] = [jwk]) {
        return vi
            .spyOn(globalThis, "fetch")
            .mockImplementation(async () => new Response(JSON.stringify({ keys })));
    }

    it("accepts a token signed by the tenant's key, and fetches the keys once", async () => {
        const fetchMock = serveKeys();
        await expect(signatureMismatch(signed({}), expected)).resolves.toBeUndefined();
        await expect(signatureMismatch(signed({}), expected)).resolves.toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]?.[0]).toBe("https://login.test/t/discovery/v2.0/keys");
    });

    it("accepts the v1 issuer", async () => {
        serveKeys();
        const token = signed({ iss: "https://sts.windows.net/t/" });
        await expect(signatureMismatch(token, expected)).resolves.toBeUndefined();
    });

    it("rejects a wrong signature, issuer, algorithm or key id", async () => {
        serveKeys();
        const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey;
        await expect(signatureMismatch(signed({}, "k1", other), expected)).resolves.toMatch(/signiert/);
        await expect(signatureMismatch(signed({ iss: "https://evil.test/t/v2.0" }), expected)).resolves.toMatch(
            /Aussteller/,
        );
        await expect(signatureMismatch(signed({}, "unknown"), { ...expected, now: 1_000_000 })).resolves.toMatch(
            /signiert/,
        );
        const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
        const none = `${part({ alg: "none" })}.${part({ tid: "t", iss: `${authority}/t/v2.0` })}.`;
        await expect(signatureMismatch(none, expected)).resolves.toMatch(/gültiges Token/);
    });

    it("refetches for an unknown key id, at most once a minute", async () => {
        const fetchMock = serveKeys();
        await signatureMismatch(signed({}), expected);
        await signatureMismatch(signed({}, "rotated"), { ...expected, now: 1_000_000 + 1000 });
        expect(fetchMock).toHaveBeenCalledTimes(1);
        await signatureMismatch(signed({}, "rotated"), { ...expected, now: 1_000_000 + 61_000 });
        expect(fetchMock).toHaveBeenCalledTimes(2);
    });

    it("treats an unusable key list as unavailable and does not cache it", async () => {
        for (const body of [{}, { keys: "x" }, { keys: [] }, null]) {
            clearSigningKeyCache();
            vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(body)));
            await expect(signatureMismatch(signed({}), expected)).rejects.toBeInstanceOf(SigningKeysUnavailableError);
        }
        // the next request fetches again and succeeds
        serveKeys();
        await expect(signatureMismatch(signed({}), expected)).resolves.toBeUndefined();
    });

    it("lets concurrent requests share one fetch", async () => {
        const fetchMock = serveKeys();
        const results = await Promise.all([
            signatureMismatch(signed({}), expected),
            signatureMismatch(signed({}), expected),
            signatureMismatch(signed({}, "unknown"), expected),
        ]);
        expect(results.map((r) => r === undefined)).toEqual([true, true, false]);
        expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("keeps working with the known keys when a refetch fails", async () => {
        serveKeys();
        await signatureMismatch(signed({}), expected);
        vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
        await expect(
            signatureMismatch(signed({}, "rotated"), { ...expected, now: 1_000_000 + 61_000 }),
        ).rejects.toBeInstanceOf(SigningKeysUnavailableError);
        await expect(
            signatureMismatch(signed({}), { ...expected, now: 1_000_000 + 62_000 }),
        ).resolves.toBeUndefined();
    });

    it("throws when the keys cannot be fetched", async () => {
        vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("offline"));
        await expect(signatureMismatch(signed({}), expected)).rejects.toBeInstanceOf(SigningKeysUnavailableError);
    });
});

describe("deep link of the card", () => {
    // The card's script is plain JS: run its deepLink function the way a host's iframe would.
    function openUrl(appUrl: string): string {
        const html = buildResultCard({
            appName: "A",
            resultField: "result",
            waiting: "w",
            failed: "f",
            cancelled: "c",
            sourceLabel: "s",
            openLabel: "o",
            deepLink: { text: "result", params: { lang: "lang" } },
        });
        const script = /<script>([\s\S]*)<\/script>/i.exec(html)?.[1] ?? "";
        const body = script.replace(/request\("ui\/initialize"[\s\S]*$/, "return { deepLink: deepLink };})();");
        const document = { getElementById: () => ({}), documentElement: {}, body: {} };
        const api = new Function("window", "document", `return ${body.trim()}`)(
            { addEventListener() {}, parent: {} },
            document,
        );
        return api.deepLink(appUrl, { result: "Hallo Welt", lang: "de" });
    }

    it("adds the parameters to the app URL", () => {
        expect(openUrl("https://app.test")).toBe("https://app.test/?text=Hallo%20Welt&lang=de");
    });

    it("keeps an existing query and fragment", () => {
        expect(openUrl("https://app.test/edit?mode=x#top")).toBe(
            "https://app.test/edit?mode=x&text=Hallo%20Welt&lang=de#top",
        );
    });

    it("replaces a parameter of the same name", () => {
        expect(openUrl("https://app.test/?text=old")).toBe("https://app.test/?text=Hallo%20Welt&lang=de");
    });
});
