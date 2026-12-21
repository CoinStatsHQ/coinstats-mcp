import { z } from 'zod';
import { ToolConfig } from './toolFactory.js';
import { allToolConfigs, PORTFOLIO_EMPTY_GUIDANCE_WALLET_ONLY } from './toolConfigs.js';

/**
 * A tool profile is the tool set one MCP endpoint serves.
 *
 * - `default` (`/mcp`): every tool, arguments forwarded as sent.
 * - `claude` (`/claude/mcp`): the set submitted to the Claude connector
 *   directory. Every tool except the ones that take exchange API credentials.
 * - `chatgpt` (`/chatgpt/mcp`): the set submitted to the ChatGPT plugin
 *   directory. The Claude set, minus third-party news aggregation, with a
 *   few inputs narrowed further.
 *
 * Both directory profiles validate every call's arguments against the
 * advertised schema and drop anything else.
 */
export interface ToolProfile {
    name: 'default' | 'claude' | 'chatgpt';
    /** URL path the profile is served at. */
    path: string;
    tools: ToolConfig<any>[];
    /** Validate `tools/call` arguments with the tool's schema and pass on only the parsed result. */
    strictArguments: boolean;
}

type ToolOverride = (cfg: ToolConfig<any>) => ToolConfig<any>;

/** Tools that take exchange API keys and secrets. Directory profiles leave them out. */
export const EXCHANGE_CREDENTIAL_TOOLS: ReadonlySet<string> = new Set([
    // Takes exchange API keys and secrets as tool input.
    'connect-portfolio-exchange',
    // Lists connectable exchanges and the credential fields each needs; only useful for the tool above.
    'get-exchanges',
]);

/** Aggregated third-party news. Left out of the ChatGPT profile. */
export const NEWS_TOOLS: ReadonlySet<string> = new Set([
    'get-news',
    'get-news-by-type',
    'get-news-by-id',
    'get-news-sources',
]);

/** Tools the Claude profile leaves out entirely (hidden from tools/list and rejected on tools/call). */
export const CLAUDE_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([...EXCHANGE_CREDENTIAL_TOOLS]);

/** Tools the ChatGPT profile leaves out entirely (hidden from tools/list and rejected on tools/call). */
export const CHATGPT_EXCLUDED_TOOLS: ReadonlySet<string> = new Set([...EXCHANGE_CREDENTIAL_TOOLS, ...NEWS_TOOLS]);

/** get-coins inputs kept for ChatGPT: search, paging, currency and the main filters. */
const CHATGPT_GET_COINS_PARAMETERS = ['name', 'symbol', 'blockchains', 'categories', 'sortBy', 'sortDir', 'page', 'limit', 'currency'];

function pick<T extends Record<string, unknown>>(obj: T, keys: string[]): Partial<T> {
    const out: Partial<T> = {};
    for (const key of keys) {
        if (key in obj) (out as any)[key] = obj[key];
    }
    return out;
}

/** Changes every directory profile needs once the exchange-credential tools are gone. */
const DIRECTORY_OVERRIDES: Record<string, ToolOverride> = {
    // The default description points at get-exchanges.
    'get-ticker-exchanges': (cfg) => ({
        ...cfg,
        description:
            'List the exchanges CoinStats has market price (ticker) data for. Use these names with get-ticker-markets and get-coin-exchange-price.',
    }),
};

/** Further per-tool changes for the ChatGPT profile. */
const CHATGPT_OVERRIDES: Record<string, ToolOverride> = {
    ...DIRECTORY_OVERRIDES,
    'get-coins': (cfg) => ({ ...cfg, parameters: pick(cfg.parameters, CHATGPT_GET_COINS_PARAMETERS) as any }),
    'search-prediction-markets': (cfg) => ({
        ...cfg,
        description:
            'Full-text search across prediction-market events and markets on Polymarket and Kalshi. Use it to find markets on a topic (e.g. "bitcoin", "fed rate"); each market carries a `slug` to pass to `get-prediction-market`. Prices are probabilities from 0 to 1; money is USD. Costs 3 API credits.',
        parameters: {
            ...cfg.parameters,
            // Always set, so results never include individual traders.
            type: z
                .enum(['markets', 'events'])
                .default('markets')
                .describe('Kind of result to return: `markets` (default) or `events`.'),
        },
    }),
};

/**
 * Build a directory profile: drop the excluded tools, apply the overrides,
 * and point empty-portfolio guidance at wallet connections only.
 */
function directoryProfile(
    name: ToolProfile['name'],
    path: string,
    excluded: ReadonlySet<string>,
    overrides: Record<string, ToolOverride>
): ToolProfile {
    const tools = allToolConfigs
        .filter((cfg) => !excluded.has(cfg.name))
        .map((cfg) => {
            const override = overrides[cfg.name];
            const out = override ? override(cfg) : { ...cfg };
            if (out.emptyGuidance) out.emptyGuidance = PORTFOLIO_EMPTY_GUIDANCE_WALLET_ONLY;
            return out;
        });
    return { name, path, tools, strictArguments: true };
}

export const DEFAULT_PROFILE: ToolProfile = {
    name: 'default',
    path: '/mcp',
    tools: allToolConfigs,
    strictArguments: false,
};

export const CLAUDE_PROFILE = directoryProfile('claude', '/claude/mcp', CLAUDE_EXCLUDED_TOOLS, DIRECTORY_OVERRIDES);

export const CHATGPT_PROFILE = directoryProfile('chatgpt', '/chatgpt/mcp', CHATGPT_EXCLUDED_TOOLS, CHATGPT_OVERRIDES);

/** Every profile the worker serves, matched on the request path. */
export const PROFILES: readonly ToolProfile[] = [DEFAULT_PROFILE, CLAUDE_PROFILE, CHATGPT_PROFILE];
