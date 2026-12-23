// Caller with the user's Entra token: it is exchanged on behalf of the user.
export default defineMcpEndpoint({
    enabled: (event) => Boolean(integrationSettings(event).clientId),
    authenticate: (event) => {
        const settings = integrationSettings(event);
        return requireEntraToken(event, {
            clientId: settings.clientId,
            tenantId: settings.tenantId,
            // The e2e suite points this at its own key server; apps leave it out.
            authority: settings.authority,
        });
    },
    createServer: (event) =>
        createSampleServer(appUrlOf(event), async (_text, token) => {
            if (!token) {
                throw new Error("kein Token");
            }
            return await exchangeOnBehalfOf(token, oboConfigOf(event, "Sample"));
        }),
});
