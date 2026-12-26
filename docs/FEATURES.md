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

The public booking form shows remaining spots for each departure. The count accounts for the departure limit, shared equipment, guide allocations, and active checkout holds. Guests can select a full departure when it offers a waitlist.

For mixed tickets, the guest count is the total from the selected tiers. Guests can opt into the waitlist when their party exceeds the remaining spots and the operator enabled it. Checkout rechecks capacity before creating a hold. The form can refresh availability while keeping contact details, and unpaid checkout holds release their places when they expire.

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
- Public request and customer pages use access scoped to the current record. Operator staff can share an expiring link. Use the Activity tab for updates and attachments, and Customer tools for payments or queued messages where applicable.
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

Configure fixed or percentage deposits on an activity and specify when the balance is due. If enabled, guests can choose **Pay later**. A signed-in guest whose account matches the booking contact can reserve capacity immediately. A public Pay Later or free booking from an unverified contact appears as **Requested** in Bookings. The operator can confirm it if places are available. When confirmed, use the balance payment link or record an offline tender. An operator can enable automatic card reuse during deposit checkout. The guest must agree to the amount cap and charge date, and can turn off the charge through the booking link before it starts.

Guests review updated terms before signing a changed waiver or agreeing to a changed automatic balance. A posted receipt reduces the amount still due. The automatic payment never exceeds the amount the guest approved, including when a receipt is reversed later. Resolve an active checkout before changing the booking price. If a Stripe payment settles for an earlier amount, it appears for reconciliation. Resolve existing allocations before changing a departure's equipment or guide pools.

The upgrade withdraws older unused automatic-balance permissions because the previous version did not always capture the displayed limit. Guests can pay the balance manually. The app can check a known Stripe intent from an earlier attempt. Attempts with an unknown outcome stay in payment review until the installation operator can reconcile them.

Guests can book multiple traveler types in one party. The booking link records each participant’s waiver separately, including the participant, signer and terms revision. Required signatures are checked at check-in. The manifest shows waiver completion for each party.

Invite a guest to the matching contact through **Team access** for verified access to their bookings. If moves are enabled, the guest can move a matching-price booking to an available departure. Price changes remain requests for staff review.

Anonymous requests keep the contact details and text consent provided with that request. To reconcile a booking or enquiry with a guest account, verify the guest, select their contact on the record, and select **Confirm guest contact**. This enables messaging and guest account access. An operator needs access to both records. Ask an operator with access to all locations to verify an older contact that has no assigned location. Earlier public requests with an uncertain contact require verification before messaging, guest account access, or automatic waitlist promotion. Reconciliation keeps text messages off unless the request and the verified contact have both opted in for the same number.

Changing the guest invalidates previous guest links, suppresses notices that have yet to start delivery, and revokes unused automatic payment permission. A checkout that has reached the payment provider or a charge still in progress requires reconciliation before reassignment. Transfer bookings with required waivers before check-in so the new guest can sign. Confirm the guest contact before writing any new notes or sharing a new link. Previous guest text and signatures remain in the installation for audit. Older records with uncertain ownership require a verified contact and a fresh link. An upcoming party may need to sign again before check-in if its earlier signatures cannot be attributed.

Enable a waitlist on eligible activities. The scheduled job offers a canceled or released seat to the earliest eligible party that fits. Unverified contacts on free waitlists need operator review before confirmation. Within 15 minutes, the app limits submissions by email and, for signed-in guests, by account. The limit is 12 public forms and up to four unresolved unverified bookings for one departure. Each departure accepts up to 24 unverified requests awaiting review or waitlist offers in that window. Retrying an existing submission returns the same booking.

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
