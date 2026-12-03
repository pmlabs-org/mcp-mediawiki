# Deployment

This MCP server is deployed to the Pathfinder DO droplet as a Docker container.

## Quick Reference

| Field | Value |
|---|---|
| Droplet | `mcp-server` (SSH alias) |
| Service name | `mediawiki` |
| URL | `https://mediawiki.mcp.pathfindermarketing.com.au/mcp` |
| Docker image | `ghcr.io/pmlabs-org/mcp-mediawiki:latest` |
| Env file | `/opt/pmin-mcpinfrastructure/env/mediawiki.env` |
| Full docs | [PM-Labs/pmin-mcpinfrastructure](https://github.com/PM-Labs/pmin-mcpinfrastructure) → `docs/runbooks/mediawiki.md` |

## Deploy

```bash
# Deployments are automated via CI — push to master triggers build + deploy.
# Manual deploy (if needed):
ssh mcp-server "cd /opt/pmin-mcpinfrastructure && docker compose pull mediawiki && docker compose up -d --force-recreate mediawiki"
```

## OAuth proxy (`oauth-proxy.cjs`)

Pathfinder-owned, not in upstream. `start.sh` runs the MCP server on port 8081 and this proxy on 8080 in front of it; the proxy checks the bearer token and forwards `/mcp`.

- **Buffered replies.** An ordinary `POST /mcp` reply with no `Content-Length` that comes back as `application/json` (the 2026-07-28 protocol Claude's connector uses) or `text/event-stream` (2025-era protocol) is collected and sent in one piece with a `Content-Length`. Piped chunk by chunk, Caddy logged `aborting with incomplete response ... reading: context canceled` for every request, because the client read the result and hung up before the end of the stream arrived (Trello aEbCa7PC). `subscriptions/listen` streams are never collected. A reply still open after 5 s, or larger than 8 MiB, is sent as received and streams from there, which is the old behaviour.
- **If upstream starts sending progress messages part-way through a tool call,** those messages are held until the reply ends or the 5 s window passes. Revisit the window if that happens.
- **Tests:** `tests/oauth-proxy.test.ts` (Pathfinder-owned). CI does not run the test suite; the lefthook pre-push hook does.

## Rollback

```bash
ssh mcp-server "cd /opt/pmin-mcpinfrastructure && docker compose stop mediawiki"
# Revert to previous image tag, then: docker compose up -d mediawiki
```

## Operational Docs

See [PM-Labs/pmin-mcpinfrastructure](https://github.com/PM-Labs/pmin-mcpinfrastructure) for:
- Architecture: `docs/ARCHITECTURE.md`
- Runbook: `docs/runbooks/mediawiki.md`
- Cron jobs: `docs/CRON-JOBS.md`
