# Database Migration Policy

Until the first production release, every environment (dev and test) is rebuilt from empty via `infra/db/migrations/*.sql` (`dbmate up` / `db:test:reset`).
Once the first release ships, all previously applied migrations are **frozen** and any schema or privilege changes must be delivered exclusively as new forward migrations.

`apps/web/db/schema.sql` is a **reference-only** snapshot of the base tables; `infra/db/migrations/*.sql` is the single source of truth for deployed databases.
