# Branch Pipeline Policy

Production is deployed **off AWS**: Cloudflare Workers serves
`pixelatedempathy.com` as the sole production origin (and 301-redirects
`www.pixelatedempathy.com/*` to the apex), and app/agent images publish to
Docker Hub from green staging CI. Both the former AWS EKS deployment and the
billing-blocked Vercel `Wutang` standby have been retired.

## Branches

| Branch      | Purpose             | Cloudflare?          | Images?                    |
| ----------- | ------------------- | -------------------- | -------------------------- |
| `staging`   | **The main branch** | Yes (prod, after CI) | Yes (auto-publish from CI) |
| `feature/*` | Feature development | No                   | No                         |
| `agent/*`   | Agent work          | No                   | No                         |

## Pipeline Flow

```
feature branch
    ↓ PR / merge to staging (the main branch)
staging
    ├─ CI workflow (lint, test, security)                      → .github/workflows/ci.yml
    ├─ Build and Publish Images (app + agents → Docker Hub)    → .github/workflows/build-images.yml
    └─ Deploy to Cloudflare Workers (production origin)        → .github/workflows/deploy-cloudflare.yml
```

## Rules

1. **Production serves from Cloudflare Workers** — `deploy-cloudflare.yml` builds
   the `@astrojs/cloudflare` bundle, syncs the runtime env from the
   `CF_WORKER_*` repository secrets, and routes `pixelatedempathy.com` and
   `www.pixelatedempathy.com/*` to the Worker via zone routes (`wrangler.jsonc`).
   Deploys skip pushes with no app-facing changes since the last deployed head;
   `workflow_dispatch` always deploys.
2. **Vercel standby is retired** — `.github/workflows/vercel.yml`,
   `.github/workflows/vercel-policy.md`, and the `VERCEL_TOKEN` /
   `VERCEL_PROJECT_ID` repository secrets have been removed.
3. **Manual dispatch is always allowed** for emergency production verification.
