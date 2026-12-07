# Deploying QLook

**Live:** https://qlook.jawab.sa · **Admin:** https://qlook.jawab.sa/admin

## How a change goes live

1. Merge or push to `main`.
2. Within about a minute the server notices the new commit, builds the Docker image, and runs the test suite inside the build.
3. If the build and tests pass, the new container replaces the old one. If its health check fails, the server rolls back to the previous version on its own.

A commit that fails is skipped until the next push. Nobody needs server access for any of this.

- **Check what's live:** `https://qlook.jawab.sa/healthz` returns the deployed commit SHA. The admin page shows it too.
- **Catch failures before they reach the server:** the `CI` workflow runs the same Docker build (tests included) on every push and pull request. If it's red, the server will reject that commit as well.

## OpenAI API key

Research runs on OpenAI (the Responses API with its web search tool). The key is not stored in the repo or in environment variables. Sign in at `/admin`, choose **OpenAI** under *Research provider*, and paste the key under *OpenAI API key*. OpenAI checks the key before it's saved, and it takes effect immediately, no redeploy needed. It's kept on the server's data volume and survives deploys.

Saving only proves the key is valid; it can't see whether the account has credit. Press **Test current key** after saving: it runs one small web search (about $0.01) and says plainly if the account is out of credit. If the key is later revoked, visitors see "search is temporarily unavailable" (the attempt isn't counted) and the server log says `OPENAI API KEY REJECTED`.

The model defaults to `gpt-6-luna`, OpenAI's lowest-cost current model. To change it, set `QL_OPENAI_MODEL` in `/opt/qlook/app.env` and restart the app container (for example `gpt-6.1-terra` for faster, deeper answers at ten times the token price). `QL_OPENAI_EFFORT` sets the reasoning effort (`none`, `low`, `medium`, `high`; default `low`), and `QL_OPENAI_TIMEOUT_MS` the time limit per request (default 60000).

QLook used Google Gemini before. A saved Gemini provider setting now means OpenAI, and the old Gemini key is ignored and removed from the settings file the next time anything is saved.

Claude (Anthropic) is still available as the other provider and has its own key on the admin page. The answer-discussion feature only works when the provider is Claude.

## Running locally

```sh
ADMIN_PASSWORD=change-me-locally node server.js   # http://localhost:8080
npm test
```

Rate limiting needs an Upstash-compatible Redis REST endpoint (`UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`). Without one, `/api/generate` answers 503 `RATE_LIMIT_UNAVAILABLE`.

## Server layout (for admins only)

| Path | Purpose |
|---|---|
| `/opt/qlook/docker-compose.yml` | app + Redis + Upstash-compatible REST shim (copy of `deploy/docker-compose.yml`) |
| `/opt/qlook/app.env`, `redis.env` | server secrets: bootstrap admin password, session secret, Redis token |
| `/opt/qlook/deploy.sh` | the deployer (copy of `deploy/deploy.sh`) |
| `qlook-deploy.timer` | runs the deployer every minute as user `qlook-deploy` |
| `/opt/qlook/deploy.log`, `state/build-<sha>.log` | deploy history and build output |

The server runs its own installed copies of the compose file and deploy script, not the ones in this repo, so a push can't change how the host itself is configured. If you change them here, an admin has to copy them over.
