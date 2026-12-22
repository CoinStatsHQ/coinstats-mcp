import { z, ZodType } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { universalApiHandler } from '../services/request.js';
import { COINSTATS_API_BASE } from '../config/constants.js';

/**
 * MCP tool annotations, with every hint required so no tool can ship
 * without them (directory reviews flag missing ones). See toolConfigs.ts
 * for how each hint is chosen.
 */
export interface ToolAnnotations {
    title: string;
    readOnlyHint: boolean;
    destructiveHint: boolean;
    openWorldHint: boolean;
}

export interface ToolConfig<T> {
    name: string;
    description: string;
    annotations: ToolAnnotations;
    endpoint: string;
    method?: string;
    basePath?: string;
    parameters: Record<string, ZodType>;
    /**
     * Route params to the query string even for body methods (POST/PUT/
     * PATCH/DELETE). Some CoinStats write endpoints take their inputs as
     * query params with no JSON body — e.g. `PATCH /portfolio/sync` and the
     * single-wallet form of `PATCH /wallet/transactions`. Without this the
     * factory would put them in the body, the API would see no query params,
     * and the call would silently misbehave (or 400).
     */
    paramsInQuery?: boolean;
    /**
     * For a tool that fronts several related routes: the value of `param`
     * picks the route from `endpoints`, and is not sent to the API. Lets one
     * tool cover a family like `/insights/*` instead of one tool per route.
     * A value with no entry is a tool error, never a call to another route:
     * the Worker does not run the zod schema, so a typo must not quietly
     * return a different indicator.
     */
    endpointBy?: { param: string; endpoints: Record<string, string> };
    /**
     * Optional human-facing message returned in place of an empty payload.
     * Used by the portfolio read tools: when the caller supplies no portfolio
     * selector (`portfolioId`) and the API returns nothing, we
     * surface actionable instructions (pick a portfolio, or connect one)
     * instead of a bare `[]` the model would misreport as "you have none".
     */
    emptyGuidance?: string;
}

/**
 * Detect an "empty" CoinStats payload so we can swap in `emptyGuidance`.
 * Covers the shapes the public API returns for an empty portfolio:
 * `[]`, `{}`, `{ result: [] }`, `{ result: null }`, `{ data: [] }`.
 * Errors are never treated as empty — their message is more useful.
 */
export function isEmptyPayload(result: ToolResult): boolean {
    const block = result.content?.[0];
    if (result.isError || !block || block.isError) return false;
    let parsed: any;
    try {
        parsed = JSON.parse(block.text);
    } catch {
        return false;
    }
    if (parsed == null) return true;
    if (Array.isArray(parsed)) return parsed.length === 0;
    if (typeof parsed === 'object') {
        for (const key of ['result', 'data']) {
            if (key in parsed) {
                const inner = parsed[key];
                if (inner == null) return true;
                if (Array.isArray(inner)) return inner.length === 0;
            }
        }
        return Object.keys(parsed).length === 0;
    }
    return false;
}

export interface ToolResult {
    content: Array<{ type: 'text'; text: string; isError?: boolean }>;
    isError?: boolean;
}

export type TokenResolver = () => string | undefined;

/**
 * Run a single tool. Used by both the stdio entry (via the McpServer
 * wrapper in `registerTools`) and the Workers fetch handler (which
 * dispatches JSON-RPC `tools/call` directly without going through the
 * SDK's transport).
 */
export async function invokeTool(
    config: ToolConfig<any>,
    params: Record<string, any>,
    token?: string
): Promise<ToolResult> {
    const basePath = config.basePath || COINSTATS_API_BASE;
    const method = config.method || 'GET';
    const bodyMethods = ['POST', 'PUT', 'PATCH', 'DELETE'];
    const sendAsBody = bodyMethods.includes(method.toUpperCase()) && !config.paramsInQuery;

    let endpoint = config.endpoint;
    let apiParams = params;
    if (config.endpointBy) {
        const { param, endpoints } = config.endpointBy;
        const { [param]: selector, ...rest } = params;
        if (!Object.hasOwn(endpoints, selector)) {
            const message = `Error: unknown ${param} '${selector}'; expected one of ${Object.keys(endpoints).join(', ')}`;
            return { content: [{ type: 'text', text: message, isError: true }], isError: true };
        }
        endpoint = endpoints[selector];
        apiParams = rest;
    }

    // Both transports use this path. The Worker does not apply Zod defaults.
    let personalOnly = false;
    if (config.parameters.portfolioScope) {
        const { portfolioScope = 'personal', ...rest } = apiParams;
        if (portfolioScope !== 'personal' && portfolioScope !== 'all') {
            return { content: [{ type: 'text', text: 'Expected portfolioScope to be personal or all.' }], isError: true };
        }
        personalOnly = portfolioScope === 'personal' && !rest.portfolioId;
        apiParams = rest;
    }

    const result = sendAsBody
        ? await universalApiHandler(basePath, endpoint, method, {}, apiParams, token)
        : await universalApiHandler(basePath, endpoint, method, apiParams, undefined, token, personalOnly);

    // When a portfolio read is called without a selector and comes back
    // empty, return actionable guidance instead of the bare empty payload
    // so the MCP client tells the user how to proceed (pick a portfolio
    // from get-portfolio-list, or connect a new wallet/exchange).
    if (
        config.emptyGuidance &&
        !params.portfolioId &&
        isEmptyPayload(result)
    ) {
        return { content: [{ type: 'text', text: config.emptyGuidance }] };
    }

    return result;
}

/**
 * Register every tool from `toolConfigs` on the given MCP server. The
 * stdio entry point uses this; the Worker entry point dispatches
 * `tools/call` directly to `invokeTool` without an `McpServer`.
 *
 * `getToken` resolves the caller's bearer token at invocation time
 * (omitted on stdio — `request.ts` then falls back to `COINSTATS_API_KEY`).
 */
export function registerTools(
    server: McpServer,
    toolConfigs: ToolConfig<any>[],
    getToken?: TokenResolver
) {
    toolConfigs.forEach((config) => {
        // Cast to any to short-circuit the SDK's deep ZodRawShape inference,
        // which TS otherwise refuses to resolve for a heterogeneous tool list.
        (server.registerTool as any)(
            config.name,
            {
                title: config.annotations.title,
                description: config.description,
                inputSchema: config.parameters,
                annotations: config.annotations,
            },
            (params: Record<string, any>) => invokeTool(config, params, getToken?.())
        );
    });
}
