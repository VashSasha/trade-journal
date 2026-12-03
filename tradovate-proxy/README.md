# Tradovate gateway prelive rollout

The authenticated gateway is opt-in and separate from the existing broker proxy. Push previews and normal production builds still use the existing proxy. Electron's direct REST transport and broker WebSockets are unchanged. No Supabase migration, OAuth secret, or service-role key is needed.

The gateway accepts current Tradovate sign-in, **GET** renewal, account/balance and instrument reads, and the journal's Performance and Orders reports. Hosted OAuth and order submission are not exposed. The gateway verifies the NVZN user with Supabase, sends only the broker credential to Tradovate, limits requests by source IP and verified user, and never follows an upstream redirect. The [rate counters](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/) are approximate and per location; observe legitimate multi-account imports before changing them.

## Verify locally

From the repository root, using the existing npm lockfile:

```bash
npx wrangler types --config tradovate-proxy/wrangler.gateway.jsonc tradovate-proxy/gateway-configuration.d.ts
npx tsc -p tradovate-proxy/tsconfig.gateway.json
node --test tradovate-proxy/gateway.test.mjs
npx wrangler deploy --dry-run --config tradovate-proxy/wrangler.gateway.jsonc
```

The Worker tests use local workerd and mocked providers. They do not use real credentials or place orders.

## Run a prelive smoke test

1. Confirm Cloudflare access for an isolated Worker and the free staging hostname `tv-proxy-prelive.nvzn-journal.com`. Deploy the staging config explicitly: `npx wrangler deploy --config tradovate-proxy/wrangler.gateway.jsonc`. This is **not** `npm run deploy:tradovate`, which still targets the legacy proxy.
2. In GitHub Actions, run **Deploy: Preview** on the broker gateway release branch with **Use the isolated Tradovate gateway** enabled. The workflow tests and publishes this opt-in build. Do not run **Deploy: Production** for this check.
3. Use a test NVZN login and a Tradovate Simulation account first. Check login, wake/renewal, balances, a historical sync, and a repeat sync with no duplicate trades. Verify that an expired NVZN session asks for an NVZN sign-in and doesn't clear valid broker credentials. Test a funded Live account only after Simulation passes and the account owner approves.
4. If the preview fails, rerun **Deploy: Preview** without the opt-in. Production and saved trades are unaffected. Avoid sending credentials or unredacted network logs while debugging.

Production migration of the proxy is a separate decision after these checks. Do not switch live clients or remove the legacy route until the staged app and Worker are verified together.
