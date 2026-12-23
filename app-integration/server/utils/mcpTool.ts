/** A failed tool call: the model gets the message and can relay it to the person. */
export function toolError(message: string) {
    return {
        isError: true as const,
        content: [{ type: "text" as const, text: message }],
    };
}

/**
 * A successful tool call. The text block repeats the structured content: Open WebUI then
 * shows the model one copy instead of two, and hosts without structured content still work.
 */
export function toolResult<T extends Record<string, unknown>>(payload: T) {
    return {
        content: [{ type: "text" as const, text: JSON.stringify(payload) }],
        structuredContent: payload,
    };
}
