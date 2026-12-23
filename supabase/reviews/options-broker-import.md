# Options broker import foundation

This foundation adds a server-only ledger for equity options, without changing the existing journal or P&L. It stages recorded transactions, not orders or completed trades. Robinhood and Webull US use the [SnapTrade transactions API](https://docs.snaptrade.com/reference/Account%20Information/AccountInformation_getAccountTransactions) in a default-off preview. Robinhood also has a separate legacy single-owner pilot. Data coverage still needs statement reconciliation.

| Broker targets | Commercial API production access |
| --- | --- |
| Robinhood, Webull US, Interactive Brokers, E*TRADE | SnapTrade app production approval |
| Charles Schwab (thinkorswim), Fidelity, J.P. Morgan Self-Directed Investing (Chase), Wells Fargo Advisors | App approval and separate broker approval |

See the [Broker Access Guide](https://docs.snaptrade.com/docs/broker-access-guide) for current requirements. Access alone does not establish options transaction coverage. Chase and Wells Fargo refer to brokerage accounts, not bank transactions. Do not map by institution display name or enable a broker based on the catalog alone.

## Import contract

1. An integration supplies the verified NVZN owner, confirmed broker, and provider-side investment account ID. These values must come from the authenticated server flow, never from browser claims.
2. `importSnapTradeOptionWindow` reads the provider's UTC date window in bounded pages. It keeps contract identity, signed quantities, price per share, known multiplier, and source amounts and event types. Date-only events retain no execution time. A source fee of zero may mean the broker did not report a fee. The importer neither guesses missing values nor calculates P&L.
3. `createOptionImportStore` stages the complete window through one service-role-only call. The unique key scopes provider transaction IDs to one user's broker account. Exact retries are no-ops; missing stable IDs, inconsistent pages and changed transactions require review rather than a silent overwrite. An oversized window must be split and retried. No credentials, full account numbers, raw responses, or provider descriptions are written.

An ordinary reconnect should retain its provider account ID. SnapTrade issues a new ID if a connection is deleted and re-added. Do not merge different IDs by display name or automatically ingest a recreated account until durable identity and duplicate reconciliation are verified. An NVZN user deletion cascades to the staged accounts and transactions.

## Existing single-owner pilot

1. Point the preview build at a non-production Supabase project. A Pages preview URL alone does not isolate the database. Pick a signed-in test user with broker access and copy its UUID from Supabase **Authentication → Users**.
2. Get [SnapTrade Commercial API credentials](https://docs.snaptrade.com/docs/commercial-api-key). Using the [official registration endpoint](https://docs.snaptrade.com/reference/Authentication/Authentication_registerSnapTradeUser), register exactly `nvzn-robinhood-<lowercase-supabase-user-uuid>` as a **dedicated** SnapTrade user. Save its returned `userSecret` securely; do not reuse a shared broker account, paste a key into chat, or put keys in Angular environment files.
3. Apply the two additive migrations, [options staging](../migrations/20261203052328_options_broker_import.sql) and [pilot consent](../migrations/20261203053515_robinhood_pilot_consent.sql), in that order on the test project. Deploy `robinhood-pilot` to the test project with JWT verification on. It checks the caller against Supabase Auth again and uses the existing `SB_SECRET_KEY` (or runtime service-role key) server-side.
4. In **Edge Functions → Secrets** on the same project, enter the settings below. Leave `SNAPTRADE_PILOT_ENABLED` unset or false until the preview is ready.

| Secret | Value |
| --- | --- |
| `SNAPTRADE_PILOT_OWNER_ID` | The UUID from step 1 |
| `SNAPTRADE_PILOT_ORIGIN` | Exact trusted preview origin, without a trailing slash (or `http://localhost:4200` for a local web pilot) |
| `SNAPTRADE_CLIENT_ID` | Commercial client ID |
| `SNAPTRADE_CONSUMER_KEY` | Commercial consumer key |
| `SNAPTRADE_PILOT_USER_SECRET` | The dedicated user's secret from step 2 |
| `SNAPTRADE_PILOT_ENABLED` | `true` only for the test |

Open `/account/integrations/robinhood` while signed in as the allowlisted user. This URL isn't listed in the broker picker. Check the [SnapTrade End User Terms](https://snaptrade.com/terms-and-conditions) before accepting. The server saves the version and acceptance time, opens a read-only Robinhood portal, then checks the provider's currently enabled connections and investment accounts on return. Nothing imports automatically. The function rejects other origins and users, as well as paper, deposit, disabled, and trade-enabled accounts.

## Unlisted beta rollout

1. Prefer a non-production Supabase project. A Pages preview using the current project shares its database. Confirm that the options staging and consent migrations above exist; then apply the [beta members migration](../migrations/20261204054451_robinhood_beta_members.sql) and the [open-enrollment migration](../migrations/20261207050204_robinhood_beta_open_enrollment.sql), in that order, skipping any already applied. If applied in the SQL editor, verify the schema before recording versions as applied in CLI history. Do not approve a `db push` that would replay existing migrations.
2. Deploy the updated preview web app and redeploy **both** `robinhood-pilot` and `delete-account` from the repository root to that project. Keep the beta off until all are ready. Use the same commercial keys for registered identities; test and production keys are not interchangeable. Do not remove the legacy owner or secret to make room for another tester.
3. In Edge Function secrets, set `SNAPTRADE_BETA_ORIGIN` to one exact owned Pages preview origin (no trailing slash) or `http://localhost:4200`. Set `SNAPTRADE_BETA_KEYRING` to `{"active":"v1","keys":{"v1":"<base64-encoded-32-byte-key>"}}`. Generate the key locally with `openssl rand -base64 32`. Keep it out of source control and the browser. To rotate keys, retain old keys until every credential is re-encrypted. A DB backup alone cannot restore these credentials.
4. Set `SNAPTRADE_BETA_ENABLED=true` and `SNAPTRADE_BETA_OPEN_ENROLLMENT=true`. Open **Settings → Connections → Add broker** on that preview, or share `/account/integrations/robinhood` directly. The same NVZN broker tiers are required: **Premium, Premium+, Lifetime, or Admin**. No manual invite is needed. Discovery checks eligibility without contacting SnapTrade. Accepting the terms and continuing creates a dedicated identity. The Edge Function checks the effective plan on every request; anonymous, free, and wrong-origin users cannot connect or read the ledger.
5. Before sharing, check a paid user without an invite, a free user, and an off-preview request. Confirm connection capacity in SnapTrade: its [free plan limit](https://docs.snaptrade.com/docs/broker-access-guide) is five brokerage connections. The preview is not a public launch; a live customer rollout requires [production access and the relevant billing setup](https://docs.snaptrade.com/docs/commercial-api-key).

Setting `SNAPTRADE_BETA_OPEN_ENROLLMENT=false` stops new self-enrollment; existing approved members still work. Pause all beta access with `SNAPTRADE_BETA_ENABLED=false`, or pause one member by setting `invited=false`. Neither removes history or broker access at SnapTrade. In invite-only mode, add a verified Auth UUID with `insert into public.robinhood_beta_members (user_id) values ('<user-uuid>');`. If registration was interrupted, check provider state before touching the registration claim.

Disconnect stops new imports immediately after NVZN saves the request, then asks SnapTrade to unlink the connection. Test while connected and when a link has expired. A queued response is **not** confirmation; use **Refresh status** until SnapTrade's connection list no longer includes the link. Retry a failed request with **Retry disconnect**. Confirm the saved rows remain. If the broker connection is later created with a different ID, imports stay blocked until support verifies that they won't duplicate existing history.

After an import, open the header account picker and choose the broker account under **Options**, or choose **Options** in Journal or Analytics. These views read the existing saved ledger in pages and work after broker disconnect; they don't call SnapTrade, change the futures balance selection, or treat cash amounts as realized P&L. The daily view shows transactions for the selected UTC date. The history view uses the same beta gate.

Explicit deletion of an NVZN account queues deletion of its app-managed SnapTrade identity, including when the beta is paused. If SnapTrade doesn't confirm the request or the configured client ID no longer matches, the NVZN account is retained so deletion can be retried. Verify eventual removal in SnapTrade for a disposable test member. For administrative Auth deletions that bypass the app, request provider erasure first. The legacy single-owner pilot still needs provider-side cleanup by the operator. Do not drop the beta table or roll back the deletion function while beta identities remain registered.

## Enable Webull US on the preview

1. Check that Webull US is available to your existing commercial SnapTrade client ID. NVZN uses the `WEBULL` identifier and requests read-only access. SnapTrade lists [Webull US and its hosted sign-in flow](https://snaptrade.com/brokerage-integrations/webull-api) separately from Webull Canada. Users enter any requested credentials or PIN in the hosted flow, never in NVZN.
2. With the beta prerequisites above in place, apply only the new [broker links migration](../migrations/20261207061955_snaptrade_beta_broker_links.sql). Redeploy `robinhood-pilot` with JWT verification enabled and deploy the updated web app to the approved preview. Existing `delete-account` behavior covers both brokers under the same managed SnapTrade identity.
3. Set the Edge secret `SNAPTRADE_WEBULL_ENABLED=true`. On the exact `SNAPTRADE_BETA_ORIGIN`, open **Settings → Connections → Add broker** or visit `/account/integrations/webull` directly. The chooser only lists options brokers enabled for the signed-in user on that preview, using the same plan and enrollment rules as the direct links. Production access remains off.
4. Import a short window and compare it against a Webull options statement. Repeat the same window and expect zero new rows. If Robinhood is also connected, verify that both show in **Options** and that disconnecting Webull leaves Robinhood and both sets of saved rows intact. Stock and ETF imports are not part of this preview.

Set `SNAPTRADE_WEBULL_ENABLED=false` to pause Webull access, including its saved activity in the preview. This doesn't unlink Webull or delete saved data, and Robinhood remains available.

### Work locally without moving the preview

Deploy the updated `robinhood-pilot` function, then add `SNAPTRADE_BETA_EXTRA_ORIGINS=http://localhost:4200,http://127.0.0.1:4200` in Edge Function secrets. Keep `SNAPTRADE_BETA_ORIGIN` pointed at the release preview. The extra origins must be exact localhost URLs or owned Pages preview URLs. The public site, wildcard origins, and other projects are rejected. Sign in to the same eligible NVZN account; the existing link and saved records are shared with the release preview because both use the same Supabase and SnapTrade test configuration. Remove the extra origins to turn local access off without touching the preview.

### Production launch requirements

1. Complete the [SnapTrade Production Access Application and billing setup](https://docs.snaptrade.com/docs/commercial-api-key#go-to-production). Create an approved production Commercial API key and confirm access to Robinhood and Webull US. Store credentials only on the server.
2. Keep production credentials and identities separate from test credentials. Do not replace `SNAPTRADE_CLIENT_ID` in place: existing encrypted records are bound to that key. [SnapTrade does not transfer test connections](https://snaptrade.com/faq). Testers must authorize a new live link; retain their saved records and reconcile any overlapping imports before merging history.
3. Review SnapTrade’s [pre-launch checks](https://docs.snaptrade.com/docs/launch-guide), including polling limits, explicit read-only consent, reconnect, and unlink. Verify that account deletion queues removal of any provider credentials in both environments, and check the privacy notice covers the data transferred.
4. Compare a live import with a broker statement for each broker. Verify duplicate prevention, reconnect and disconnect, and access denial for free users and other sites. Then explicitly opt the exact public domain into production through a release. The test allowlist must not be used to launch the public site.

## Statement check and rollout gate

1. Choose a day covered by the provider sync date, using UTC for the comparison. Import it and compare the results with the options activity on the Robinhood statement: contract, side/type, exact quantity, unit price, recorded fee, currency and signed amount. The pilot shows up to 15 normalized records; the full set is in `broker_option_transactions` under the pilot owner. Treat unavailable fees and dates as unknown, not zero or a current timestamp.
2. Rerun that window: it should stage zero new rows. Verify that the regular journal and Tradovate views are unchanged and another eligible NVZN user only sees their own accounts and history. If a disabled link needs repair, reconnect it to its existing ID; avoid recreating it for the same brokerage account.
3. Report discrepancies using redacted rows only. Confirm option opens, closes, expirations, exercises and assignments as examples become available; do not infer coverage from an empty response or from a broker's presence in the catalog.

Set `SNAPTRADE_PILOT_ENABLED=false` to stop legacy pilot calls. This does not revoke the connection or delete staged history. For a legacy pilot teardown, the authorized operator must revoke the dedicated connection in SnapTrade and remove its secret.

Before a public rollout, obtain and review the actual SOC 2 Type II report (see [SnapTrade's security overview](https://snaptrade.com/security)) and confirm production access for each broker. Run the statement and unlink/erasure checks end-to-end with real accounts. Verify options trade matching for partial closes, shorts, and multi-leg fills before integrating the staged data into journal P&L or coaching. A direct CSV option needs real redacted statement samples and a tested deduplication rule; the existing Tradovate CSV import is separate.
