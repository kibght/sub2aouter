import { createModelChannel, createModelGroup, updateChannels, useConfigStore } from "@workbench/stores/use-config-store";
import { useThemeStore, type ThemeName } from "@workbench/stores/use-theme-store";

const READY_MESSAGE = "INFINITE_CANVAS_READY";
const INIT_MESSAGE = "SUB2_CANVAS_INIT";
const CONFIGURED_MESSAGE = "INFINITE_CANVAS_CONFIGURED";
const BRIDGE_VERSION = 1;

type InitPayload = {
    baseUrl: string;
    apiKey: string;
    theme?: ThemeName;
    locale?: string;
};

type InitMessage = {
    type: typeof INIT_MESSAGE;
    version: typeof BRIDGE_VERSION;
    payload: InitPayload;
};

function isInitMessage(value: unknown): value is InitMessage {
    if (!value || typeof value !== "object") return false;
    const candidate = value as Partial<InitMessage>;
    const payload = candidate.payload as Partial<InitPayload> | undefined;
    return candidate.type === INIT_MESSAGE && candidate.version === BRIDGE_VERSION &&
        typeof payload?.baseUrl === "string" && Boolean(payload.baseUrl.trim()) &&
        typeof payload.apiKey === "string" && Boolean(payload.apiKey.trim());
}

export function installSub2Bridge() {
    const host = window.parent !== window ? window.parent : window.opener;
    if (!host || host === window) return () => undefined;
    const targetOrigin = window.location.origin;
    let active = true;
    let pending = Promise.resolve();
    const handleMessage = (event: MessageEvent) => {
        if (event.origin !== targetOrigin || event.source !== host || !isInitMessage(event.data)) return;
        const { baseUrl, apiKey, theme } = event.data.payload;
        pending = pending.then(async () => {
            if (!active) return;
            const gatewayBaseUrl = baseUrl.trim();
            const gatewayApiKey = apiKey.trim();
            const current = useConfigStore.getState().config.channels;
            const source = current.length ? current : [createModelChannel({ id: "default", name: "默认渠道" })];
            const gatewayChannels = source.map((channel) => ({
                ...channel,
                baseUrl: gatewayBaseUrl,
                groups: (channel.groups.length ? channel.groups : [createModelGroup({ id: `${channel.id}:sub2`, name: "默认分组" })])
                    .map((group) => ({ ...group, apiKey: gatewayApiKey, hasApiKey: true })),
            }));
            await updateChannels(gatewayChannels);
            if (!active) return;
            const state = useConfigStore.getState();
            state.updateConfig("baseUrl", gatewayBaseUrl);
            state.updateConfig("apiKey", gatewayApiKey);
            const unconfigured = gatewayChannels.flatMap((channel) => channel.groups.map((group) => ({ channel, group })))
                .find(({ group }) => !group.models.length);
            if (unconfigured) {
                useConfigStore.setState({
                    isConfigOpen: true,
                    configSelection: { tab: "builtin:channels", channelId: unconfigured.channel.id, groupId: unconfigured.group.id },
                    autoFetchGroupId: unconfigured.group.id,
                });
            } else state.setConfigDialogOpen(false);
            if (theme === "light" || theme === "dark") useThemeStore.getState().setTheme(theme);
            host.postMessage({ type: CONFIGURED_MESSAGE, version: BRIDGE_VERSION }, targetOrigin);
        }).catch((error) => console.error("[sub2] gateway configuration failed", error));
    };
    window.addEventListener("message", handleMessage);
    host.postMessage({ type: READY_MESSAGE, version: BRIDGE_VERSION, capabilities: { legacyAgent: false } }, targetOrigin);
    return () => {
        active = false;
        window.removeEventListener("message", handleMessage);
    };
}
