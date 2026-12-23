import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { type TokenClaims, unverifiedClaims } from "./mcpToken";

/** Entra's signing keys could not be fetched: the token may be fine, so this is not a 401. */
export class SigningKeysUnavailableError extends Error {
    constructor() {
        super("Die Signaturschlüssel der Anmeldung sind nicht erreichbar.");
        this.name = "SigningKeysUnavailableError";
    }
}

interface Jwk {
    kid?: string;
    kty?: string;
    n?: string;
    e?: string;
}

interface KeyState {
    keys?: Map<string, KeyObject>;
    /** When `keys` was fetched. */
    fetchedAt: number;
    /** When a fetch last started, successful or not: the refetch limit counts from here. */
    lastAttempt: number;
    /** A fetch in progress, shared by every request that needs one. */
    pending?: Promise<Map<string, KeyObject>>;
}

/** A key set is refreshed after this long, or when a token names a key it does not have. */
const KEY_SET_MAX_AGE_MS = 6 * 60 * 60 * 1000;
/** A token with an unknown `kid` triggers at most one refetch per this long: no hammering from forged tokens. */
const REFETCH_MIN_INTERVAL_MS = 60_000;
const FETCH_TIMEOUT_MS = 5000;
const keyStates = new Map<string, KeyState>();

/** For tests. */
export function clearSigningKeyCache(): void {
    keyStates.clear();
}

/** Fetches and imports the tenant's RSA keys; anything unusable is "unavailable", never an empty set. */
async function loadKeys(url: string): Promise<Map<string, KeyObject>> {
    const keys = new Map<string, KeyObject>();
    try {
        const response = await fetch(url, {
            signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
        });
        if (!response.ok) {
            throw new Error(`status ${response.status}`);
        }
        const jwks = (await response.json()) as { keys?: unknown };
        if (!Array.isArray(jwks?.keys)) {
            throw new Error("no key list");
        }
        for (const jwk of jwks.keys as Jwk[]) {
            if (jwk?.kty === "RSA" && jwk.kid && jwk.n && jwk.e) {
                try {
                    keys.set(
                        jwk.kid,
                        createPublicKey({
                            key: { kty: "RSA", n: jwk.n, e: jwk.e },
                            format: "jwk",
                        }),
                    );
                } catch {
                    // one malformed key does not take the others down
                }
            }
        }
    } catch {
        throw new SigningKeysUnavailableError();
    }
    if (keys.size === 0) {
        throw new SigningKeysUnavailableError();
    }
    return keys;
}

/** Starts a fetch, or joins the one in progress. A failed fetch leaves the old keys in place. */
function refresh(
    url: string,
    state: KeyState,
    now: number,
): Promise<Map<string, KeyObject>> {
    if (state.pending) {
        return state.pending;
    }
    state.lastAttempt = now;
    const pending = loadKeys(url)
        .then((keys) => {
            state.keys = keys;
            state.fetchedAt = now;
            return keys;
        })
        .finally(() => {
            state.pending = undefined;
        });
    state.pending = pending;
    return pending;
}

async function signingKey(
    url: string,
    kid: string,
    now: number,
): Promise<KeyObject | undefined> {
    let state = keyStates.get(url);
    if (!state) {
        state = { fetchedAt: 0, lastAttempt: 0 };
        keyStates.set(url, state);
    }
    const stale = !state.keys || now - state.fetchedAt > KEY_SET_MAX_AGE_MS;
    const keys = stale ? await refresh(url, state, now) : state.keys;
    const known = keys?.get(kid);
    if (known || now - state.lastAttempt < REFETCH_MIN_INTERVAL_MS) {
        return known;
    }
    // Entra rotates keys: a kid we do not know may be a new one.
    return (await refresh(url, state, now)).get(kid);
}

export interface SignatureExpectation {
    tenantId: string;
    /** Token service base URL, `https://login.microsoftonline.com` unless a test replaces it. */
    authority: string;
    now?: number;
}

function headerOf(token: string): { alg?: string; kid?: string } | undefined {
    try {
        const header: unknown = JSON.parse(
            Buffer.from(token.split(".")[0] ?? "", "base64url").toString(
                "utf8",
            ),
        );
        return typeof header === "object" && header !== null
            ? (header as { alg?: string; kid?: string })
            : undefined;
    } catch {
        return undefined;
    }
}

function issuersOf(authority: string, claims: TokenClaims): string[] {
    const base = authority.replace(/\/+$/, "");
    return [
        `${base}/${claims.tid}/v2.0`,
        // v1 tokens, which an app registration without `requestedAccessTokenVersion: 2` issues
        `https://sts.windows.net/${claims.tid}/`,
    ];
}

/**
 * Checks that Entra signed the token (RS256, key from the tenant's JWKS) and that its issuer
 * is the tenant's. Returns a short German reason when it did not, undefined when it did. Throws
 * `SigningKeysUnavailableError` when the keys cannot be fetched. Audience and expiry are
 * `tokenMismatch`'s job.
 */
export async function signatureMismatch(
    token: string,
    expected: SignatureExpectation,
): Promise<string | undefined> {
    const header = headerOf(token);
    const claims = unverifiedClaims(token) as
        | (TokenClaims & { iss?: string })
        | undefined;
    if (header?.alg !== "RS256" || !header.kid || !claims?.tid) {
        return "kein gültiges Token";
    }
    if (
        !claims.iss ||
        !issuersOf(expected.authority, claims).includes(claims.iss)
    ) {
        return "das Token hat einen unerwarteten Aussteller";
    }

    const url = `${expected.authority.replace(/\/+$/, "")}/${encodeURIComponent(expected.tenantId || claims.tid)}/discovery/v2.0/keys`;
    const key = await signingKey(url, header.kid, expected.now ?? Date.now());
    if (!key) {
        return "das Token ist nicht von der Anmeldung signiert";
    }
    const [head, body, signature] = token.split(".");
    const valid = verify(
        "RSA-SHA256",
        Buffer.from(`${head}.${body}`),
        key,
        Buffer.from(signature ?? "", "base64url"),
    );
    return valid ? undefined : "das Token ist nicht von der Anmeldung signiert";
}
