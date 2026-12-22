# Tour Booking features

Self-hostable booking for tours, activities, and rentals. Start with the synthetic demo in the [deployment guide](DEPLOY.md).

## Contents

- [Feature overview](#feature-overview)
- [Daily work](#daily-work)
- [Live departure availability](#live-departure-availability)
- [Workflow screenshots](#workflow-screenshots)
- [Shared features](#shared-features)
- [How to verify](#how-to-verify)
- [Workflow references](#workflow-references)
- [Rolling schedule rules](#rolling-schedule-rules)
- [Booking windows and pre-departure email](#booking-windows-and-pre-departure-email)
- [Website booking widget](#website-booking-widget)
- [Traveler pricing and coupons](#traveler-pricing-and-coupons)
- [Trips, guests and payments](#trips-guests-and-payments)
- [Updated workflow screenshots](#updated-workflow-screenshots)
- [Supported features](#supported-features)

## Feature overview

- **Sell departures directly**. Publish trip pages and website embeds with live availability, booking windows, traveler pricing and coupons.
- **Manage guests and capacity**. Coordinate shared resources, checkout holds, waitlists, booking changes, signed waivers and check-in.
- **Reconcile the trip**. Track deposits, balances, refunds, receipts and booking trends by trip or destination.

## Daily work

- Publish a catalog of upcoming departures. Set activity types, price tiers, add-ons, fees, taxes, and coupon dates. Assign a capacity to each departure and each shared boat, piece of equipment, or guide pool. A resource's capacity represents concurrent guest places it can serve.
- Reserve places against an expiring checkout hold and confirm from a signed Stripe event. Track guest changes, cancellations, refunds, booking sources, and reconciliation tasks.
- Attach an activity's waiver template. A guest can review and accept its terms through a private link. Staff checks their status at departure and can print manifests with party sizes and waiver status.
- See upcoming departures, occupancy, payment totals, check-ins, and booking sources in the workspace and CSV data.

## Live departure availability

The public booking form shows remaining spots for each departure. The number accounts for the departure limit, overlapping shared equipment and guide allocations, and checkout holds that have yet to expire. Sold-out departures remain visible so guests can compare dates. Guests can explicitly join the waitlist when enabled. Public intake uses bounded option lists and durable attempt limits of 12 per supplied email in 15 minutes, 30 per authenticated account or Vercel-provided client network address in 15 minutes, 60 per offer in five minutes and 240 per installation in five minutes. Successful retries reopen the same current booking. The short-lived attempt table stores keyed hashes, and other hosts use the email, offer and installation limits. Distributed abuse or a shared network reaching a limit may temporarily affect genuine guests.

The guest count respects the selected departure’s remaining spots. When availability changes between loading the form and sending the request, the app checks capacity again as it creates the hold and refreshes the choices after a capacity error. Unpaid holds free their allocation when their hold expires.

## Workflow screenshots

These screenshots show the app in the seeded demo with fictional records.

### Tour operations overview

Operators can track upcoming departures, checkout holds, and who has checked in.

![Tour operator dashboard with departures on sale, checkout holds, bookings, and check-ins](screenshots/desktop-workspace.png)

### Choose a departure

Guests pick a departure and enter their details before reserving places.

![Mobile tour booking page listing upcoming departures and guest details](screenshots/mobile-request.png)

### Sign a waiver

The guest reviews the activity’s waiver and signs it from their booking link.

![Guest portal with a kayak participation waiver, name field, and agreement checkbox](screenshots/guest-waiver.png)

### Confirm the booking

The booking is confirmed after payment and the guest can review the details in their portal.

![Confirmed kayak booking in the guest portal after a simulated payment](screenshots/confirmed-booking.png)

### Review the departure manifest

The departure manifest shows who is checked in and whose waiver is signed.

![Printable tour manifest showing guest check-in and signed waiver status](screenshots/guest-manifest.png)

### See which departures still have space

A departure that fills up remains visible beside other dates with available spots.

![Booking form showing a sold-out kayak departure and available alternatives](screenshots/departure-availability.png)

## Shared features

- Private staff workspace, date and location controls, scoped access, responsive forms, and a printable view where an operational document is useful.
  Owners have installation-wide access. Managers and staff can be assigned to one location or to all locations. Vendors also need a record assignment. A location-scoped manager can invite users at that location. Guest email templates prefer the booking's location and use a global template as a fallback.
- Public request and customer pages use access scoped to the current record. Operator staff can share an expiring link. Transferring the record to a different guest invalidates earlier links, suppresses pending guest delivery and revokes unused automatic-balance consent. Unresolved payments require reconciliation first. An upgrade retains only initial, unchanged intake links with a recorded creation transaction. Staff must reissue other older links. A booking with signed participant waivers requires a separate booking to transfer guests, preserving the original signatures. Older public requests require a per-record identity decision before linked-account access and delivery. Use the Activity tab for updates and attachments, and Customer tools for payments or queued messages where applicable.
- CSV export for each record type, CSV preview and import, and repeatable imports using an optional `import_key`. Imports are limited to 100 rows per batch and save valid rows independently.
- Operational reporting summarizes the most recent 1,000 records visible to the current workspace. Full CSV export per record type supports up to 10,000 records. Payments are in USD with operator-entered fees and taxes.
- Google sign-in per installation with Supabase email fallback. A verified Resend sender enables live email. Twilio supports consent-based SMS, delivery updates, replies on existing records, and STOP and START handling with Advanced Opt-Out. The same business number can forward incoming calls to a configured phone. Use [setup](DEPLOY.md) to see each provider's steps.

## How to verify

Run `npm run check` for lint, types, unit tests and a production build. With a fresh local Supabase database and demo seed, run `npm run test:db` and `npm run test:e2e`. See [deployment and local setup](DEPLOY.md) for the required environment. The suites use fictional records and simulated providers.

The browser suite checks the final seat, participant waiver and manifest, a mixed party with a one-use coupon, Pay Later and a deposit followed by a signed automatic balance event. The payment test sends a synthetic webhook and checks that replay leaves the ledger unchanged.

## Workflow references

See the [comparison with other tools](COMPARISON.md) for examples of where the workflows overlap.

## Rolling schedule rules

Open **Schedule rules** and choose an existing departure. Set the publication horizon and optional blackout dates, then set the rule to **Active**. Scheduled processing publishes future copies in the location’s time zone. The same occurrence is only created once. Staff can pause the rule to stop generation.

## Booking windows and pre-departure email

Set advance booking days and the cutoff in **Tours and rentals**. The booking page and saved reservation both enforce the window. Enable **Email guests before departure** on an activity and set its reminder lead time. Confirmed guests receive the departure time and meeting instructions. The delivery queue suppresses a canceled or moved departure’s stale message.

## Website booking widget

Edit a location and list the HTTPS website origins allowed to frame its booking widget. Copy the embed snippet from that record. The widget shows published options from the location and links to the app to finish booking. Capacity and price are checked again during booking.

## Traveler pricing and coupons

The guest can book at the departure’s base price or enter counts across published traveler tiers. The app prices the mix on the server and uses its total guest count in the capacity check. Coupons can restrict their start, expiry and total number of bookings. Pending reservations hold a redemption until checkout expires.

## Trips, guests and payments

Mark an activity as published and enter a destination, itinerary and accessible photo descriptions. Guests can filter **Explore trips**, see open departures and ask about an individual trip. The operator can reply and convert an enquiry into a reservation from **Trip enquiries**.

Configure fixed or percentage deposits on an activity and specify when the balance is due. If enabled, guests can choose **Pay later**. A verified linked guest can reserve capacity while the booking remains unpaid. Other unpaid or free public requests await an operator’s approval before claiming capacity. Use the booking’s balance payment link or record an offline tender at the desk. An operator can enable automatic card reuse and offer it during deposit checkout. The guest must agree to the amount cap and charge date. If an already-created checkout saved a card for automatic balance payments and the guest revokes that approval, the checkout must expire or be resolved before starting a new deposit checkout. Saved balance approvals created before this authority upgrade are revoked unless a charge was already in flight, in which case the operator must reconcile it before transfer. The booking link includes an option to turn the charge off before it starts.

Guests can book multiple traveler types in one party. The booking link records each participant’s waiver separately, including the participant, signer and terms revision. Required signatures are checked at check-in. The manifest shows waiver completion for each party.

Each public request retains its submitted contact details and text permission. A signed-in guest with a confirmed matching email can use their linked contact. Staff can verify a guest’s current contact details in **Guests** and explicitly confirm the contact and any SMS permission on a specific request before switching its delivery or granting ambiguous legacy account access. Changing the confirmed contact channels or resolving an ambiguous identity revokes earlier links for that record; staff can issue a fresh link to the current verified guest. Changing SMS permission alone keeps an otherwise valid link. Staff may queue a fresh message after permission is confirmed if an earlier notice was suppressed. Older change requests tied to unresolved legacy identity remain staff history; a verified guest can submit a new change request. Shared contacts spanning locations require an unrestricted operator to change delivery details. If moves are enabled, the guest can move a matching-price booking to an available departure. Price changes remain requests for staff review.

Enable a waitlist on eligible activities. The scheduled job offers a canceled or released seat to the earliest eligible party that fits. The booking form distinguishes a full departure with a waitlist from an unavailable departure.

Publish **Guest email templates** to customize booking confirmation, cancellation, payment or reminder emails. Preview supported variables before publishing. The queued message retains its content and template revision. **Reports** breaks down bookings, capacity, and booked value by departure date. Receipts use payment dates. Refunds use the provider's event date or the date of an offline reversal, including when Stripe delivers partial refund events out of order. Group daily or monthly trends by trip or destination and download the summary or underlying rows.

## Updated workflow screenshots

### Departure schedule rule

![An operator selects cadence, publication horizon and blackout dates.](screenshots/tour-schedule-rule.png)

### Trip discovery

![Guests can explore published trips and filter by destination and activity type.](screenshots/tour-discovery.png)

### Booking balance

![The booking portal presents the deposit and describes the optional balance authorization.](screenshots/tour-balance.png)

### Operations report

![The workspace shows dated metrics and the records included in the CSV export.](screenshots/operations-report.png)

### Check sellable seats in the operator calendar

Filter **Calendar** or **Departures** by seats available. Both use the guest booking rules for shared equipment and guide capacity, and ignore expired checkout holds. **Departures** also supports a date range and activity. Update the counts after changes made by someone else with **Refresh seat counts**. Open a departure for scheduling and linked bookings.

![The operations calendar marks a departure full when another departure uses its shared boat.](screenshots/shared-capacity-calendar.png)

### Ask booking questions for a trip

Open an activity in **Tours and rentals** and add up to eight booking questions. Use one line per question. For example, use **Pickup point | Choice | Required | Pier A, Pier B**. Text and Yes/No questions use the first three fields. Guests answer once per booking. Staff can review the saved prompt and answer on the booking and departure manifest, including after the activity's questions change.

![The reservation form asks for a pickup point and optional group notes.](screenshots/trip-booking-questions.png)

### Record a no-show

After a departure ends, open a confirmed booking and choose **Mark as no-show**. The manifest shows the attendance mark. Staff can remove it if they make a mistake. The mark records attendance independently of payment and reservation status.

![A confirmed party has been marked as a no-show in the staff workspace.](screenshots/departure-no-show.png)

### Save a reservation to a calendar

Guests can download an iCalendar file from a confirmed reservation. It contains the current booking times and a generic event title. To update a saved event after a change, download the current version again.

## Supported features

- **Catalog and schedule**. Public trip discovery, destination and itinerary details, images with alt text, trip inquiries and conversion, website booking widgets, departure availability, shared resource capacity, booking cutoffs, weekly and monthly schedule rules and blackout dates.
- **Reservations and pricing**. Expiring checkout holds, public availability calendar, waitlists and capacity offers, party sizes and traveler tiers, add-ons, coupons with limits, fees and taxes, fixed and percentage deposits, pay-later holds, and trip-specific booking questions.
- **Guest and field operations**. Guest booking links and linked accounts, eligible same-price departure moves, staff review of other change requests, cancellations, no-shows, per-participant versioned waivers, check-in signature checks, printable manifests and add-to-calendar links.
- **Payments and communication**. Stripe checkout and refund reconciliation, signed provider events, balance payment links, offline tenders and reversals, opt-in automatic balance charges with amount cap and date, published email templates, pre-departure reminders and suppression of stale queued reminders.
- **Reporting**. Capacity, bookings and booking source, dated booking value and payment receipts, refund activity, daily and monthly trends by trip or destination, CSV summaries and detail.
- **Access and communication**. Private staff workspace and scoped locations and roles, invite-based Supabase email or optional Google sign-in, responsive pages, expiring customer links, activity logs, private attachments, record-level access, Resend email, consent-based two-way Twilio SMS with delivery status and STOP/START, optional forwarding to a business phone, mapped CSV previews and exports, and local provider simulation.
