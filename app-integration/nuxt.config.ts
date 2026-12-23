// https://nuxt.com/docs/api/configuration/nuxt-config
export default defineNuxtConfig({
    $meta: {
        name: "app-integration",
    },
    devtools: { enabled: true },
    runtimeConfig: {
        // All keys can be set at runtime as NUXT_INTEGRATION_<KEY>, e.g. NUXT_INTEGRATION_APP_URL.
        integration: {
            /** Public URL of the app, for "open in the app" links. Empty: the request's origin. */
            appUrl: "",
            /** Shared secret for callers without a user identity. Empty: that mode is off. */
            apiKey: "",
            /** Entra app registration of this frontend (user identity mode). Empty: that mode is off. */
            clientId: "",
            clientSecret: "",
            tenantId: "",
            /** Entra app registration of the backend the user's token is exchanged for. */
            apiClientId: "",
            apiScope: "user_impersonation",
            /** Token service base URL; only tests change it. */
            authority: "https://login.microsoftonline.com",
        },
    },
});
