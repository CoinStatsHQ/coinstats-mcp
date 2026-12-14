# Contributing

Thanks for helping improve coinstats-mcp. Before you start, please read [README.md](README.md) and [AGENTS.md](AGENTS.md) — the rules in AGENTS.md apply to every change.

## This is a public repository

Never commit secrets, internal details or real user data. That includes tokens, private keys, passwords, session cookies, OAuth client secrets and API keys. If a test needs example data, use clearly fake fixtures instead.

## Local setup

You will need Node.js 18 or newer (see `engines` in `package.json`).

```bash
# Build the stdio CLI
npm run build

# Run the tests
npm test

# Run the Worker locally (the README notes this needs `wrangler login` first)
npm run dev
```

## Pull requests

- Keep each pull request to one clean commit, with no co-author trailers or AI attribution.
- In the pull request description, explain what you changed and how you tested it.
- Before opening it, check your diff once more for anything that should not be in a public repository.
