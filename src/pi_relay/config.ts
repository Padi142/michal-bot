import type { PiRelayConfig } from ".";

function parsePositiveNumber(
    value: string | undefined,
    fallback: number,
    name: string,
): number {
    if (value === undefined || value.trim() === "") {
        return fallback;
    }
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error(`${name} must be a positive number.`);
    }
    return parsed;
}

function parsePort(value: string | undefined): number {
    const port = parsePositiveNumber(value, 3_000, "PI_ASK_USER_PORT");
    if (!Number.isSafeInteger(port) || port > 65_535) {
        throw new Error("PI_ASK_USER_PORT must be an integer between 1 and 65535.");
    }
    return port;
}

export function loadPiRelayConfig(
    environment: Record<string, string | undefined>,
): PiRelayConfig | undefined {
    if (environment.PI_ASK_USER_ENABLED?.trim().toLowerCase() !== "true") {
        return undefined;
    }

    const token = environment.PI_ASK_USER_RELAY_TOKEN?.trim();
    if (!token || token.length < 32) {
        throw new Error(
            "PI_ASK_USER_RELAY_TOKEN must be set to a secret of at least 32 characters.",
        );
    }

    const ownerChatId = environment.OWNER_CHAT_ID?.trim();
    if (!ownerChatId) {
        throw new Error("OWNER_CHAT_ID is required when the Pi relay is enabled.");
    }
    const ownerUserId = environment.OWNER_USER_ID?.trim() || ownerChatId;

    return {
        token,
        ownerChatId,
        ownerUserId,
        hostname: environment.PI_ASK_USER_HOST?.trim() || "0.0.0.0",
        port: parsePort(environment.PI_ASK_USER_PORT),
        expiryHours: parsePositiveNumber(
            environment.PI_ASK_USER_EXPIRY_HOURS,
            24,
            "PI_ASK_USER_EXPIRY_HOURS",
        ),
        retentionHours: parsePositiveNumber(
            environment.PI_ASK_USER_RETENTION_HOURS,
            168,
            "PI_ASK_USER_RETENTION_HOURS",
        ),
    };
}
