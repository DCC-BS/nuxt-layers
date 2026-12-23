import {
    createHash,
    createHmac,
    randomBytes,
    timingSafeEqual,
} from "node:crypto";

export interface TokenClaims {
    aud?: string;
    tid?: string;
    exp?: number;
}

/** The bearer token of an `Authorization` header, or undefined. */
export function bearerOf(
    authorization: string | null | undefined,
): string | undefined {
    const match = /^Bearer\s+(\S+)$/i.exec((authorization ?? "").trim());
    return match?.[1];
}

// Keyed with a per-process secret: the digests are only for a constant-time comparison and
// never leave this process (this is not password storage).
const compareKey = randomBytes(32);

function digest(value: string): Buffer {
    return createHmac("sha256", compareKey).update(value).digest();
}

/**
 * True when `authorization` is `Bearer <expected>`. Both sides are hashed first so the
 * comparison takes the same time whatever the lengths are.
 */
export function hasValidBearer(
    authorization: string | null | undefined,
    expected: string,
): boolean {
    const token = bearerOf(authorization);
    if (!expected || !token) {
        return false;
    }
    return timingSafeEqual(digest(token), digest(expected));
}

/**
 * The claims of a JWT, read WITHOUT checking the signature. Only for failing fast with a
 * clear message: Entra checks the token for real when it is exchanged, and nothing is
 * trusted because of what this returns.
 */
export function unverifiedClaims(token: string): TokenClaims | undefined {
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[1]) {
        return undefined;
    }
    try {
        const claims: unknown = JSON.parse(
            Buffer.from(parts[1], "base64url").toString("utf8"),
        );
        return typeof claims === "object" && claims !== null
            ? (claims as TokenClaims)
            : undefined;
    } catch {
        return undefined;
    }
}

export interface TokenExpectation {
    clientId: string;
    tenantId: string;
    /** Seconds since the epoch; a parameter so tests need no fake clock. */
    now?: number;
}

/** Why the token is not meant for this app, as a short German reason; undefined when it fits. */
export function tokenMismatch(
    token: string,
    expected: TokenExpectation,
): string | undefined {
    const claims = unverifiedClaims(token);
    if (!claims) {
        return "kein gültiges Token";
    }
    const audiences = [expected.clientId, `api://${expected.clientId}`];
    if (!claims.aud || !audiences.includes(claims.aud)) {
        return "das Token ist für eine andere Anwendung ausgestellt";
    }
    if (expected.tenantId && claims.tid !== expected.tenantId) {
        return "das Token stammt aus einem anderen Verzeichnis";
    }
    const now = expected.now ?? Math.floor(Date.now() / 1000);
    if (typeof claims.exp === "number" && claims.exp <= now) {
        return "das Token ist abgelaufen";
    }
    return undefined;
}

/** Cache key for a token: the token itself never sits in a map key or a log line. */
export function tokenFingerprint(token: string): string {
    return createHash("sha256").update(token).digest("hex");
}
