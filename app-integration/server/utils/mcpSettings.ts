import { getRequestURL, type H3Event } from "h3";
import type { OboConfig } from "./mcpObo";

/** The `integration` block of the runtime config (NUXT_INTEGRATION_*). */
export function integrationSettings(event?: H3Event) {
    return useRuntimeConfig(event).integration;
}

/** Public URL of the app for "open in the app" links: the configured one, else the request's origin. */
export function appUrlOf(event: H3Event): string {
    return integrationSettings(event).appUrl || getRequestURL(event).origin;
}

/** The OBO settings of the runtime config, with the defaults filled in. */
export function oboConfigOf(event: H3Event, appName: string): OboConfig {
    const settings = integrationSettings(event);
    return {
        appName,
        clientId: settings.clientId,
        clientSecret: settings.clientSecret,
        tenantId: settings.tenantId,
        apiClientId: settings.apiClientId,
        apiScope: settings.apiScope || "user_impersonation",
        authority: settings.authority || "https://login.microsoftonline.com",
    };
}
