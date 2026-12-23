// Caller without a user identity: a shared API key.
export default defineMcpEndpoint({
    enabled: (event) => Boolean(integrationSettings(event).apiKey),
    authenticate: (event) =>
        requireApiKey(event, integrationSettings(event).apiKey),
    createServer: (event) =>
        createSampleServer(appUrlOf(event), async (text) => text.toUpperCase()),
});
