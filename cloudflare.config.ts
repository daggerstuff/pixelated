// Cloudflare Workers deployment for the Pixelated Empathy Astro app.
//
// @astrojs/cloudflare 15 reads this file through the Cloudflare Vite plugin and
// no longer reads wrangler.jsonc. The adapter fills in the entrypoint, the
// ASSETS binding and the SESSION/IMAGES bindings from astro.config.mjs; what
// stays here is the Worker's identity and the bindings it must carry.
//
// Zone routes are managed outside this file: the deploy token carries Workers
// Scripts:Edit but not Routes:Edit, so scripts/ci/verify-worker-routes.mjs
// checks the live routes and the deploy never writes them.
//
//   - NO secrets live here. Non-secret vars may be added under env with
//     { type: 'text' }; secrets are pushed with `cf deploy --secrets-file` / CI
//     and never committed.
export default {
  worker: {
    name: 'pixelated-empathy',
    compatibilityDate: '2026-10-30',
    compatibilityFlags: ['nodejs_compat'],
    entrypoint: '@astrojs/cloudflare/entrypoints/server',
    workersDev: true,
    env: {
      // CSRF token store (one-hour TTL). Redis is unreachable from the Worker,
      // so tokens are written here; see apps/web/src/lib/security/csrf-store.ts.
      // Non-secret identifier only — no credential material in this file.
      CSRF_TOKENS: { type: 'kv', id: '1643bc8555e74fb7bb0eac0d7c1cb1e0' },
      // Workers AI has no local simulation; proxy local dev calls remotely.
      AI: { type: 'ai', dev: { remote: true } },
      // Non-secret, non-PUBLIC_ config only. PUBLIC_* values are inlined at
      // build time by Vite; secrets come from the CF_WORKER_* repo secrets.
      DEPLOY_TARGET: { type: 'text', value: 'cloudflare' },
      NODE_ENV: { type: 'text', value: 'production' },
      // Excludes EHR, scheduling, payer and FHIR routes/pages from this release.
      PILOT_EXCLUDED_SURFACE: { type: 'text', value: '1' },
    },
  },
}
