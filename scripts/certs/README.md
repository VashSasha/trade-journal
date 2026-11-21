# Supabase database trust root

`supabase-root-2021.crt` is a public CA certificate, not a credential.

Downloaded over verified HTTPS on 2026-11-21 from the same production URL used by
the official Supabase dashboard:

https://supabase-downloads.s3-ap-southeast-1.amazonaws.com/prod/ssl/prod-ca-2021.crt

Source of that URL:
https://github.com/supabase/supabase/blob/master/apps/studio/hooks/custom-content/custom-content.json
(`ssl:certificate_url`, production environment).

SHA-256 certificate fingerprint:
`80:70:25:AD:50:D4:ED:21:9D:2C:9C:7D:29:9C:00:4F:82:4E:B0:0C:F7:F6:5A:FE:F6:07:D0:7B:72:E6:CA:FA`

Subject/issuer: Supabase Root 2021 CA. Expires 2031-04-26.

The backup runner uses this certificate for its own PostgreSQL connections only.
It does not install it into system/browser trust stores. Both certificate chain
and server hostname verification stay enabled (`sslmode=verify-full`).

Before asking the owner to retry, the pooler certificate chain and hostname were
verified successfully against this root using a credential-free TLS handshake.
See https://supabase.com/docs/guides/database/psql for Supabase's SSL instructions.
