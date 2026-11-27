# Tour Booking features

Self-hostable booking for tours, activities, and rentals. Start with the synthetic demo in the [deployment guide](DEPLOY.md).

## Daily work

- Publish a catalog of upcoming departures. Set activity types, price tiers, add-ons, fees, taxes, and coupon dates. Assign a capacity to each departure and each shared boat, piece of equipment, or guide pool. A resource's capacity represents concurrent guest places it can serve.
- Reserve places against an expiring checkout hold and confirm from a signed Stripe event. Track guest changes, cancellations, refunds, booking sources, and reconciliation tasks.
- Attach an activity's waiver template. A guest can review and accept its terms through a private link. Staff checks their status at departure and can print manifests with party sizes and waiver status.
- See upcoming departures, occupancy, payment totals, check-ins, and booking sources in the workspace and CSV data.

## Shared features

- Private staff workspace, date and location controls, scoped access, responsive forms, and a printable view where an operational document is useful.
- Public request and customer pages use access scoped to the current record. Operator staff can share an expiring link. Use the Activity tab for updates and attachments, and Customer tools for payments or queued messages where applicable.
- CSV export for each record type, CSV preview and import, and repeatable imports using an optional `import_key`. Imports are limited to 100 rows per batch and save valid rows independently.
- Operational reporting summarizes the most recent 1,000 records visible to the current workspace. Full CSV export per record type supports up to 10,000 records. Payments are in USD with operator-entered fees and taxes.
- Google sign-in per installation with Supabase email fallback. A verified Resend sender and a Linq API line enable live notifications. Use [setup](DEPLOY.md) to see each provider's steps.

## How to verify

The browser test reserves the last place, signs its waiver, records a signed test payment, verifies a second request is rejected, and checks the first guest into the manifest. The database suite verifies row access and concurrent booking and reconciliation behavior. Automated tests use local Auth and database services with synthetic records, a simulated Stripe Checkout, and a local delivery queue.

## Workflow references

[FareHarbor](https://fareharbor.com/) · [FareHarbor manifest](https://help.fareharbor.com/hc/en-us/articles/58719784405531-New-Manifest-overview) · [Bókun resources](https://www.bokun.io/resource-management) · [Checkfront waivers](https://www.checkfront.com/features/waivers/)

The shared scope covers day-to-day first-party workflows. Vendor-operated marketplaces, live OTA and accounting sync, native mobile apps, payroll, and general-purpose website builders are separate products or integrations.
