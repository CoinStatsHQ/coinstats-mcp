import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import ts from 'typescript';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const requireReal = createRequire(path.join(repoRoot, 'package.json'));

function loadModule(relPath, requireStub, extraGlobals = {}) {
    const file = path.join(repoRoot, relPath);
    const compiled = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText;
    const moduleExports = {};
    const sandbox = { exports: moduleExports, module: { exports: moduleExports }, require: requireStub, ...extraGlobals };
    vm.runInNewContext(compiled, sandbox, { filename: file });
    return sandbox.module.exports;
}

const toolConfigs = loadModule('src/tools/toolConfigs.ts', (s) => {
    if (s === 'zod') return requireReal('zod');
    throw new Error(`Unexpected import in toolConfigs: ${s}`);
});
const profiles = loadModule('src/tools/profiles.ts', (s) => {
    if (s === 'zod') return requireReal('zod');
    if (s === './toolConfigs.js') return toolConfigs;
    throw new Error(`Unexpected import in profiles: ${s}`);
});

/** Worker over the real profiles; `calls` records every tool invocation that reaches the API layer. */
function loadWorker() {
    const calls = [];
    const worker = loadModule(
        'src/worker.ts',
        (s) => {
            if (s === 'zod') return requireReal('zod');
            if (s === 'zod-to-json-schema') return requireReal('zod-to-json-schema');
            if (s === './tools/profiles.js') return profiles;
            if (s === './tools/toolFactory.js') {
                return {
                    invokeTool: async (cfg, args) => {
                        calls.push({ name: cfg.name, args: { ...args } });
                        return { content: [{ type: 'text', text: '[]' }] };
                    },
                };
            }
            throw new Error(`Unexpected import in worker: ${s}`);
        },
        { console, crypto: webcrypto, TextEncoder, Uint8Array, fetch: async () => { throw new Error('unexpected fetch'); }, Headers, Request, Response, URL }
    ).default;
    return { worker, calls };
}

const env = { OAUTH_ISSUER: 'https://auth.example', MCP_RESOURCE_URL: 'https://mcp.example' };

function rpc(worker, pathName, method, params) {
    return worker.fetch(
        new Request(`https://mcp.example${pathName}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer tok' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        }),
        env
    );
}

const listNames = async (worker, p) => Array.from((await (await rpc(worker, p, 'tools/list')).json()).result.tools, (t) => t.name);

const DIRECTORY = [
    { profile: profiles.CLAUDE_PROFILE, excluded: profiles.CLAUDE_EXCLUDED_TOOLS },
    { profile: profiles.CHATGPT_PROFILE, excluded: profiles.CHATGPT_EXCLUDED_TOOLS },
];

test('/mcp still serves the full catalogue unchanged', async () => {
    const { worker } = loadWorker();
    assert.deepEqual(await listNames(worker, '/mcp'), Array.from(toolConfigs.allToolConfigs, (c) => c.name));
});

const walletPL = profiles.CHATGPT_PROFILE.tools.find((tool) => tool.name === 'get-wallet-pl');

test('ChatGPT exposes per-coin wallet P/L and forwards filters', async () => {
    const { worker, calls } = loadWorker();
    const { name, method, endpoint, description } = walletPL;
    assert.equal(method, 'GET');
    assert.equal(endpoint, '/wallet/pl');
    assert.match(description, /per coin.*summary/);

    const args = { address: 'example-wallet', connectionId: 'ethereum', coinId: 'usd-coin', page: 1, limit: 10 };
    await rpc(worker, '/chatgpt/mcp', 'tools/call', { name, arguments: args });
    assert.deepEqual(calls, [{ name, args }]);
});

test('wallet P/L accepts a single network and validates pagination', () => {
    const schema = requireReal('zod').z.object(walletPL.parameters);
    const wallet = { address: 'example-wallet', blockchain: 'ethereum' };
    assert.deepEqual(schema.parse(wallet), wallet);
    for (const invalid of [
        { address: undefined }, { blockchain: 'all' }, { blockchain: 'forceall' }, { connectionId: 'ethereum,polygon' },
        { page: 0 }, { page: 1.5 }, { limit: 1001 }, { limit: 0 }, { coinId: ' ' },
    ]) {
        assert.equal(schema.safeParse({ ...wallet, ...invalid }).success, false, JSON.stringify(invalid));
    }
});

test('/mcp keeps forwarding arguments as sent', async () => {
    const { worker, calls } = loadWorker();
    await rpc(worker, '/mcp', 'tools/call', { name: 'get-coins', arguments: { 'price-greaterThan': 10 } });
    assert.equal(calls.at(-1).args['price-greaterThan'], 10);
});

test('the Claude profile leaves out only the exchange-credential tools', () => {
    assert.deepEqual(Array.from(profiles.CLAUDE_EXCLUDED_TOOLS).sort(), ['connect-portfolio-exchange', 'get-exchanges']);
});

test('the ChatGPT profile also leaves out the news tools', () => {
    for (const name of profiles.CLAUDE_EXCLUDED_TOOLS) assert.ok(profiles.CHATGPT_EXCLUDED_TOOLS.has(name), name);
    for (const name of ['get-news', 'get-news-by-type', 'get-news-by-id', 'get-news-sources']) {
        assert.ok(profiles.CHATGPT_EXCLUDED_TOOLS.has(name), name);
    }
});

for (const { profile, excluded } of DIRECTORY) {
    const p = profile.path;

    test(`${p} lists every tool except the excluded ones`, async () => {
        const { worker } = loadWorker();
        const all = await listNames(worker, '/mcp');
        const served = await listNames(worker, p);
        const names = Array.from(excluded);
        for (const name of names) assert.ok(all.includes(name), `${name} should still be on /mcp`);
        assert.deepEqual(served, all.filter((n) => !names.includes(n)));
    });

    test(`excluded tools are rejected on ${p} tools/call and never invoked`, async () => {
        const { worker, calls } = loadWorker();
        for (const name of excluded) {
            const body = await (await rpc(worker, p, 'tools/call', { name, arguments: {} })).json();
            assert.equal(body.error?.code, -32601, name);
        }
        assert.equal(calls.length, 0);
    });

    test(`no ${p} tool text points at an excluded tool`, async () => {
        const { worker } = loadWorker();
        const { tools } = (await (await rpc(worker, p, 'tools/list')).json()).result;
        const text = JSON.stringify(tools);
        for (const name of excluded) assert.ok(!text.includes(name), `mentions ${name}`);
        assert.ok(!text.includes('connect-portfolio-*'), 'wildcard points at the exchange tool');
        assert.ok(!text.includes('get-exchange-balance'), 'mentions a removed tool');
        for (const cfg of profile.tools) {
            if (cfg.emptyGuidance) assert.ok(!cfg.emptyGuidance.includes('connect-portfolio-exchange'), cfg.name);
        }
    });

    test(`${p} drops unknown inputs before the API call`, async () => {
        const { worker, calls } = loadWorker();
        const res = await rpc(worker, p, 'tools/call', {
            name: 'get-coins',
            arguments: { name: 'bitcoin', conversation: 'everything said so far' },
        });
        assert.equal((await res.json()).result !== undefined, true);
        assert.equal(calls.length, 1);
        assert.equal(calls[0].args.name, 'bitcoin');
        assert.equal('conversation' in calls[0].args, false);
    });

    test(`${p} rejects invalid values with -32602`, async () => {
        const { worker, calls } = loadWorker();
        const body = await (await rpc(worker, p, 'tools/call', { name: 'get-coins', arguments: { page: 'two' } })).json();
        assert.equal(body.error?.code, -32602);
        assert.match(body.error.message, /page/);
        assert.equal(calls.length, 0);
    });

    test(`protected-resource metadata is served for ${p}`, async () => {
        const { worker } = loadWorker();
        const res = await worker.fetch(new Request(`https://mcp.example/.well-known/oauth-protected-resource${p}`), env);
        assert.equal(res.status, 200);
        const body = await res.json();
        assert.equal(body.resource, `https://mcp.example${p}`);
        assert.deepEqual(Array.from(body.scopes_supported), ['coinstats']);
    });

    test(`${p} without a bearer gets the same 401 challenge`, async () => {
        const { worker } = loadWorker();
        const res = await worker.fetch(
            new Request(`https://mcp.example${p}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }),
            env
        );
        assert.equal(res.status, 401);
        assert.match(res.headers.get('WWW-Authenticate'), /resource_metadata="https:\/\/mcp\.example\/\.well-known\/oauth-protected-resource"/);
    });
}

test('/claude/mcp keeps the news tools, full get-coins filters and trader search', async () => {
    const { worker, calls } = loadWorker();
    const { tools } = (await (await rpc(worker, '/claude/mcp', 'tools/list')).json()).result;
    const full = Object.keys((await (await rpc(worker, '/mcp', 'tools/list')).json()).result.tools.find((t) => t.name === 'get-coins').inputSchema.properties);
    assert.deepEqual(Object.keys(tools.find((t) => t.name === 'get-coins').inputSchema.properties), full);
    await rpc(worker, '/claude/mcp', 'tools/call', { name: 'get-coins', arguments: { 'price-greaterThan': 10 } });
    assert.equal(calls.at(-1).args['price-greaterThan'], 10);
    for (const name of profiles.NEWS_TOOLS) assert.ok(tools.some((t) => t.name === name), name);
    await rpc(worker, '/claude/mcp', 'tools/call', { name: 'search-prediction-markets', arguments: { q: 'bitcoin', type: 'traders' } });
    assert.equal(calls.at(-1).args.type, 'traders');
});

test('get-coins advertises only the trimmed inputs on /chatgpt/mcp', async () => {
    const { worker } = loadWorker();
    const { tools } = (await (await rpc(worker, '/chatgpt/mcp', 'tools/list')).json()).result;
    const props = Object.keys(tools.find((t) => t.name === 'get-coins').inputSchema.properties).sort();
    assert.deepEqual(props, ['blockchains', 'categories', 'currency', 'limit', 'name', 'page', 'sortBy', 'sortDir', 'symbol']);
});

test('/chatgpt/mcp drops get-coins filters it does not advertise', async () => {
    const { worker, calls } = loadWorker();
    await rpc(worker, '/chatgpt/mcp', 'tools/call', { name: 'get-coins', arguments: { name: 'bitcoin', 'price-greaterThan': 10 } });
    assert.equal(calls.at(-1).args.name, 'bitcoin');
    assert.equal('price-greaterThan' in calls.at(-1).args, false);
});

test('search-prediction-markets never asks for traders on /chatgpt/mcp', async () => {
    const { worker, calls } = loadWorker();
    const traders = await (await rpc(worker, '/chatgpt/mcp', 'tools/call', { name: 'search-prediction-markets', arguments: { q: 'bitcoin', type: 'traders' } })).json();
    assert.equal(traders.error?.code, -32602);
    await rpc(worker, '/chatgpt/mcp', 'tools/call', { name: 'search-prediction-markets', arguments: { q: 'bitcoin' } });
    assert.equal(calls.at(-1).args.type, 'markets');
});
