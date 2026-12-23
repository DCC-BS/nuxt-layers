import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
    createError,
    defineEventHandler,
    getHeader,
    type H3Event,
    setResponseHeader,
    toWebRequest,
} from "h3";
import { SigningKeysUnavailableError, signatureMismatch } from "./mcpJwt";
import { bearerOf, hasValidBearer, tokenMismatch } from "./mcpToken";

export interface McpEndpointOptions {
    /** False answers 404, so the endpoint does not exist until the app is configured for it. */
    enabled?: (event: H3Event) => boolean;
    /** Returns who calls, or throws a 401 (use `requireApiKey` / `requireEntraToken`). */
    authenticate: (event: H3Event) => AuthInfo | Promise<AuthInfo>;
    /** One server per request: the endpoint is stateless. Register tools and cards here. */
    createServer: (
        event: H3Event,
        auth: AuthInfo,
    ) => McpServer | Promise<McpServer>;
}

function unauthorized(event: H3Event, challenge: string, message?: string) {
    setResponseHeader(event, "WWW-Authenticate", challenge);
    return createError({
        statusCode: 401,
        statusMessage: "Unauthorized",
        message,
    });
}

/** Accepts `Authorization: Bearer <expected>`. For callers that have no user identity. */
export function requireApiKey(event: H3Event, expected: string): AuthInfo {
    if (!hasValidBearer(getHeader(event, "authorization"), expected)) {
        throw unauthorized(event, "Bearer");
    }
    return { token: "api-key", clientId: "api-key", scopes: [] };
}

/**
 * Accepts the signed-in user's Entra access token, meant for this app's registration. It
 * must name this app as audience, come from the configured tenant, be unexpired and carry
 * Entra's signature (checked against the tenant's published keys). A tool then exchanges it
 * for a backend token (`exchangeOnBehalfOf`), where Entra checks it once more.
 *
 * 401 for a token that does not fit; 503 when Entra's keys cannot be fetched.
 */
export async function requireEntraToken(
    event: H3Event,
    expected: { clientId: string; tenantId: string; authority?: string },
): Promise<AuthInfo> {
    const token = bearerOf(getHeader(event, "authorization"));
    if (!token) {
        throw unauthorized(event, "Bearer");
    }
    const mismatch = tokenMismatch(token, expected);
    if (mismatch) {
        throw unauthorized(event, 'Bearer error="invalid_token"', mismatch);
    }
    let forged: string | undefined;
    try {
        forged = await signatureMismatch(token, {
            tenantId: expected.tenantId,
            authority:
                expected.authority || "https://login.microsoftonline.com",
        });
    } catch (error) {
        if (error instanceof SigningKeysUnavailableError) {
            throw createError({
                statusCode: 503,
                statusMessage: "Service Unavailable",
                message: error.message,
            });
        }
        throw error;
    }
    if (forged) {
        throw unauthorized(event, 'Bearer error="invalid_token"', forged);
    }
    // The key lookup may have taken a while: a token that ran out meanwhile does not pass.
    const lapsed = tokenMismatch(token, expected);
    if (lapsed) {
        throw unauthorized(event, 'Bearer error="invalid_token"', lapsed);
    }
    return { token, clientId: expected.clientId, scopes: [] };
}

/**
 * The MCP endpoint of an app (Streamable HTTP, stateless, JSON responses): it answers 404
 * when disabled, 401 without a valid caller, 405 for anything but POST. The caller's
 * `AuthInfo` reaches the tool callbacks as `extra.authInfo`.
 *
 * ```ts
 * export default defineMcpEndpoint({
 *     enabled: () => Boolean(useRuntimeConfig().integration.apiKey),
 *     authenticate: (event) => requireApiKey(event, useRuntimeConfig(event).integration.apiKey),
 *     createServer: (event) => createMyServer({ appUrl: appUrlOf(event) }),
 * });
 * ```
 */
export function defineMcpEndpoint(options: McpEndpointOptions) {
    return defineEventHandler(async (event) => {
        if (options.enabled && !options.enabled(event)) {
            throw createError({ statusCode: 404, statusMessage: "Not Found" });
        }
        const auth = await options.authenticate(event);

        // Stateless: there is no session to resume or to close.
        if (event.method !== "POST") {
            setResponseHeader(event, "Allow", "POST");
            throw createError({
                statusCode: 405,
                statusMessage: "Method Not Allowed",
            });
        }

        const server = await options.createServer(event, auth);
        const transport = new WebStandardStreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
            enableJsonResponse: true,
        });
        await server.connect(transport);

        try {
            return await transport.handleRequest(toWebRequest(event), {
                authInfo: auth,
            });
        } finally {
            // handleRequest resolves with the whole JSON response: nothing streams past here.
            await transport.close();
            await server.close();
        }
    });
}
