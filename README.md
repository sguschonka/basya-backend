# Basya backend

NestJS REST API for private pet profiles. Node 22.21+ (22.x), PostgreSQL 17.
No email verification, recovery, invitations, magic links, family access, or photos in BE-01.

## Local start

1. `npm ci`
2. `npm run build`
3. Set the environment from `.env.example` with private local values. Run
   `node --env-file=.env dist/src/database/migrate.js`, then
   `node --env-file=.env dist/src/main.js`.

Use a dedicated database. Apply migrations as its schema owner (optional
`MIGRATION_DATABASE_URL`), then apply `database/runtime-grants.sql` with
`psql -v runtime_role=your_application_role`. The runtime connection must not
own the schema, hold DDL privileges or be a superuser. Real secrets stay outside
Git. Default bind is loopback. Use HTTPS at the proxy and a trusted PostgreSQL
connection in deployed environments. Only set `TRUSTED_PROXY_IP` for the single
direct proxy if it overwrites forwarded addresses; otherwise client IP rules
use the direct connection. No cross-origin browser requests are enabled by
default.

`GOOGLE_CLIENT_IDS` takes a comma-separated list of allowed OAuth client IDs,
not a Google client secret. Missing configuration fails at startup; the app
never sends email. Tests replace Google with a local stand-in.
`AUTH_HMAC_KEY` is 32 random bytes, stored as 64 hex characters; share it
across API instances. Coordinate rotation because it resets active rate buckets
and invalidates outstanding deletion challenges. Session tokens are separate
random 256-bit values.

## API

Base: `/api/v1`. `GET /openapi.json` serves OpenAPI 3.1.

- `POST /auth/register` with `{email,password}`: **201** and
  `{token,expiresAt,account}`. Passwords must have at least 12 characters.
  There is no confirmation code or verification link. This email is an
  **unverified sign-in identifier**, never proof of mailbox ownership. A
  duplicate password registration returns 409 `AUTH_REGISTRATION_UNAVAILABLE`
  without replacing the old password or opening its account.
- `POST /auth/login` with `{email,password}` or `POST /auth/google` with
  `{idToken}`: **200** with the same session shape. Google checks the signed
  token, allowed audience, issuer, expiry and asserted verified email, then
  authenticates by Google subject. The displayed Google email is not proof
  of mailbox ownership in Basya. The same displayed email can intentionally
  have both a password account and a separate Google account, each with its
  own pets. Sign in using the method used when creating that space. Accounts
  are not linked, merged, recovered, or reset by matching an email address.
- `GET /account` returns `{id,email,method}`; `POST /auth/logout` revokes the
  active session. Protected requests use `Authorization: Bearer <token>`.
  Treat this token as secret; store it in the client platform's secure storage.
- `GET /pets`, `POST /pets`, `GET/PATCH/DELETE /pets/:id` are owner-scoped.
  On create send a client-generated UUID `id`, name, species
  (`cat`, `dog`, or `other`) and optional date-only `birthDate` (or null).
  Same ID and unchanged profile can be retried without a duplicate; an
  incompatible create gives 409. PATCH can clear birthDate with null.
  `GET /pets` lists active pets; `GET /pets?status=archived` lists the
  owner's archived pets and includes `archivedAt`. `DELETE /pets/:id`
  archives the pet and returns 204, including on repeat. Archive keeps
  history and private photos readable by the owner. The extended overview
  includes `pet.archivedAt` only for archived pets. Archived profiles and
  their related records are read-only (`409 PET_ARCHIVED`); a different
  owner still sees 404. There is no restore endpoint.
- `DELETE /account` permanently removes the account, its pets and all
  sessions in one transaction. Send `{method:"password",password}` for a
  password account. For Google, first call `POST /auth/delete-challenge` with the
  active Basya session, then request a new signed Google ID token from the SDK
  with that five-minute `nonce`. Send `{method:"google",idToken}` on **the same
  Basya session**. Use a fresh account-selection/reauthentication interaction,
  not a cached sign-in token. Success is **204**. No provider revocation or
  Google-account deletion is attempted.

Errors expose only a stable `code`. `AUTH_FAILED` for invalid credentials
or incompatible authentication proofs is deliberately generic.
`AUTH_RATE_LIMITED` is 429 with `Retry-After`; honor it. Private API responses
are not cached. Keep authorization, cookies, request bodies, SQL parameters,
provider output, and database connection strings out of proxy/APM logs. Bodies
are limited to 16 KiB and compressed JSON is rejected. Passwords use salted
scrypt (N=65,536, r=8, p=2) with bounded in-process work.

Before enabling the project in any deployment, arrange periodic
`npm run auth:cleanup` with the runtime database credential. It deletes up to
500 expired entries per auth table per pass and prints only the count. Short-lived
keyed rate buckets intentionally expire even after account deletion. No
scheduler or external service is configured by this repository.

## Reproducible local check

On macOS or Linux, use Node 22.21+ (22.x) and PostgreSQL 17 server tools
(`pg_config`, `postgres`, `initdb`, `pg_ctl`, and `psql`). In the backend
checkout:

```sh
npm ci
npm run check:local
```

If `pg_config` is not on PATH or selects another version, point
`BASYA_POSTGRES_BIN` to the absolute PostgreSQL 17 bin directory, for example
`BASYA_POSTGRES_BIN=/opt/homebrew/opt/postgresql@17/bin npm run check:local`.

The check never reads `.env` or accepts an existing database. It rejects
inherited database URLs and `PG*` overrides before setup. It uses a new private
temporary PostgreSQL cluster on loopback with random fixture credentials,
applies migrations twice (fresh and no-op), and runs the committed grants for
a separate non-owner runtime role. It runs lint, format checking, typechecking,
build, unit tests, real PostgreSQL HTTP integration tests, and a loopback Nest
smoke with no real Google request. It stops and removes only the cluster it
created. This command is not a long-running dev server.

For individual checks, keep using `npm run lint`, `npm run format`,
`npm run typecheck` and `npm test`. Integration tests may also use a manually
created **disposable** loopback database named `basya_fixture_…` with owner
`basya_fixture` via `TEST_DATABASE_URL`; the suite truncates test tables.
`TEST_RUNTIME_DATABASE_URL` may use `basya_fixture_runtime` on that **same
fixture** with the grants above. Do not put these values in a shared environment.

In the separate PWA checkout: `npm ci`, then `npm run lint`,
`npm run format`, `npm run typecheck`, `npm test` and `npm run build`. For
live browser acceptance, use the synthetic fixture in the PWA README.

Local verification does not provision hosted staging, photo storage or CI.

## Care schedules (BE-02)

All care routes are under `/api/v1/pets/:petId/care` and require an owner
session. A missing or foreign pet or occurrence looks the same to the caller.

- `GET /schedules` lists active schedules; `POST /schedules` creates a schedule
  with a client-generated UUID `id`. Send `title`, a `kind` (`feeding`, `care`,
  `appointment`, `vaccination`, or `medication`), `timeZone` (an IANA name or
  `UTC`), `startsOn`, optional inclusive `endsOn`, `recurrence`, and optional
  `remind` (default false). Recurrence has `kind: "once" | "daily" | "weekly"`,
  local times as `HH:mm`, and for weekly, ISO `weekdays` (Monday = 1).
  A one-time schedule has one time; repeats accept up to eight distinct times
  and there's a limit of 32 active schedules per pet. A repeat create using
  the same UUID and unchanged values does not duplicate the schedule.
- `PUT /schedules/:id` replaces schedule fields with `expectedVersion`.
  `POST /schedules/:id/cancel` needs only `{expectedVersion}`.
  Edits/cancellation replace or retire only future pending events and stop
  unsent reminders. Edits never change the time, title or outcome of past
  events. A zone change doesn't reopen or send another reminder for an
  already marked or elapsed slot at the same local date and time. The
  phone's time zone doesn't move the schedule; use an explicit
  edit to change it. Concurrent or stale edits get 409.
- `GET /occurrences?from=YYYY-MM-DD&to=YYYY-MM-DD&timeZone=...` filters by
  inclusive local calendar dates in the requested display zone, at most 62
  days and 56 days into the future. Each item carries its original schedule
  zone, local day/time and UTC instant. The result has `items` and an optional
  opaque `nextCursor`; pass its non-null value as `after` for the next page with
  the same dates and display zone. An overdue event is still pending, not given.
- `PUT /occurrences/:id/outcome` records `{"status":"done"}` or
  `{"status":"skipped"}` once after the scheduled instant. Retrying the same
  outcome returns the existing mark (including its timestamp); a different
  outcome returns 409. The API does not infer that anything was given, replace
  a marked outcome, or schedule a compensating dose.

Schedules use wall-clock times in their saved zone, not fixed 24-hour UTC
increments. If a clock moves forward and a selected wall-clock time does not
exist, there is **no event or reminder** for that slot. It is not later
shifted, marked given, or duplicated. If the clock repeats a time when moving
back, that slot occurs **once**, at the later instant. Dates outside the
effective schedule and its inclusive end are never generated.

The database materializes the next 60 days at create/edit. A bounded
`npm run care:extend` extends standing schedules; run it periodically when
setting up a beta. It uses only the runtime database connection and does not
send or retroactively create overdue events beyond the materialized window.
The runner remains inert without an explicitly enabled transport. It allows up to
three attempts after confirmed retryable rejection, never after uncertain
delivery or expiry. Opting in cannot replay an already-due reminder, and a
retry uses only the exact device version already recorded. A send that has
already started cannot be recalled. Push does not change the care outcome.

## Optional Web Push (OPS-02)

The API exposes one enabled browser per account. It is off by default
(`GET /api/v1/account/push/config` returns `enabled: false`). Enabling a
different browser requires explicit confirmation of the current subscription
ID and version; a stale confirmation fails without changing the device.
Explicit device removal is owner-scoped. Signing out revokes only the
browser bound to that exact session. A revoked/expired session stops
notifications from that binding, and deleting the account removes its
subscriptions. The previous endpoint cannot be transferred to another account.

A future deployment can set `BASYA_PUSH_ENABLED=true` with
`BASYA_PUSH_PUBLIC_KEY`. Only the one-shot worker also needs the matching
`BASYA_PUSH_PRIVATE_KEY` and `BASYA_PUSH_SUBJECT` (operator contact as
`mailto:`). Keep private values outside the repo and logs; the API does not
receive the private key. `npm run care:send-push` is inert unless explicitly
enabled and is not run by the API or any timer in this repository. It uses
the existing short due window and the exact scheduled local time selected by the
owner; there is no compensating dose or backlog fan-out.

The only browser payload is a generic care marker, without name, pet,
medication, date, or account information. A provider acknowledgment is not
proof a notification reached a device. Local tests use a fake transport.
Actual iPhone Home Screen/Android delivery and closed-beta infrastructure
are separate release checks and are not enabled here.

## One-occurrence actions and Today (BE-07/08)

Calendar requests can opt in to action metadata with `details=actions`.
Optional `kind` and `status` filters apply before the normal 200-row page;
start without a cursor after changing a filter. Per-occurrence actions use
a client command UUID and an exact current revision. Retrying an acknowledged
command returns its original revision without changing later state or history.
The latest twenty action entries are available with an exclusive revision cursor.

Only ordinary feeding, care and appointment events may move, snooze or have a
mistaken mark undone. Medication and vaccination still use their original
explicit outcome controls; this feature never prescribes or repeats a dose.
Moving affects one future occurrence in its recorded time zone, not the rule.
A moved one-time occurrence stays active through its effective day. To change
its time again, move that occurrence instead of changing the one-time rule.
A recurring schedule with an unresolved moved event cannot become one-time.
Switching reminders off or cancelling a schedule suppresses its unsent
reminders. A send already started keeps its actual result, with no further retry.
A skipped DST time is rejected; a repeated local time follows the same later
instant as schedule generation. Only a completely unattempted reminder can
follow a move or be snoozed within its existing reminder window. Correcting a
mark does not re-enable its reminder.

Today shows the selected pet's exact progress for the current date in the
requested zone. It counts all today's outcomes (including skipped separately
from done and today’s overdue in pending). The three disjoint preview groups
cover seven prior local dates, today, and seven future dates; each shows at
most eight entries and reports whether it has more. Use Calendar to see beyond
the preview and find earlier pending items.

Migration 004 is additive with no history backfill. Before a future rollout
snapshot the database and stop earlier API/worker versions rather than running
mixed binaries for enabled actions. There is no supported destructive down once
the action journal contains history. This task does not migrate live data or
enable any external notifications.

### Mobile dashboard and calendar

Use GET /api/v1/pets/:petId/care/today?timeZone=Europe%2FMinsk for
localDate and progress (total, done, skipped, pending). Each preview
(today, overdue, upcoming) has at most eight items. A pending task from
earlier today may be in overdue. For a complete list including such tasks
use GET /api/v1/pets/:petId/care/occurrences?from=2026-12-17&to=2026-12-17&timeZone=Europe%2FMinsk&details=actions.
Use the same endpoint for the visible calendar grid and follow nextCursor
as after without changing filters. Keep the 62-day range and 56-day
lookahead limits. Refresh at local midnight and on pet or zone change.
Read birthDate from the pet, omit age for null. Until display names are
available, greet without using the account email.

### Weight tracking (migration 005)

Apply migrations and refresh database/runtime-grants.sql before starting
the API. All routes below require a session and are scoped to one owned pet
under /api/v1/pets/:petId/weights.

- POST accepts a client UUID, positive integer grams, an ISO instant with
  offset (at most millisecond precision, no future dates) and an optional
  nullable comment of up to 1000 characters. For example:

  ```json
  {
    "id": "da7a9a62-e20b-4683-961a-362ccece856f",
    "weightGrams": 1800,
    "measuredAt": "2026-12-17T09:00:00+03:00"
  }
  ```

  A retry matching the stored values returns the same record (201).
  A different payload for an existing ID returns 409. PATCH /:id accepts
  a nonempty subset of weightGrams, measuredAt and comment. DELETE /:id
  removes the measurement (204). An inaccessible pet or record returns 404.

- GET returns up to 50 items, most recent first, breaking ties by descending
  UUID. Pass nextCursor as after on the same pet until nextCursor is null.
- GET /summary?period=month&timeZone=Europe%2FMinsk returns latest across
  all dates, points in ascending order, from, to, period, timeZone and
  changeGrams. The window includes both local dates from one week, month,
  quarter or year ago through today (week includes both today and the same
  weekday seven days ago). Change is last minus first within the window,
  null for fewer than two points. An empty history has latest null and
  points []. After any write refresh both history and summary.
- A care schedule of kind care may carry measurement "weight". Each
  occurrence retains the marker at generation time. Unmarked objects
  omit the property. Recording weight does not complete an occurrence.

### Private avatars (migration 006)

After migrations, reapply database/runtime-grants.sql. Configure AVATAR_BUCKET,
AWS_REGION and standard AWS credentials via the runtime role. Optionally set
AVATAR_S3_ENDPOINT to an HTTPS S3-compatible endpoint. Use a private bucket
with public access blocked and GetObject, PutObject, DeleteObject restricted
to avatars/*. Configure bucket CORS for GET from the PWA origin only. Without
a bucket, uploads and signing return 503. All routes require the owner's token.

- PUT /api/v1/pets/:petId/avatar accepts a raw JPEG, PNG or WebP body,
  matching Content-Type, up to 5 MiB and 24 MP. The server re-encodes to
  WebP (up to 1600 px, 192 px thumbnail), strips metadata and returns
  avatarVersion. A failed replacement leaves the old pointer intact.
- GET the same URL with size=full or size=thumb. Follow the 302 to a signed
  GET valid for 60 seconds. Never log the redirect or forward bearer headers
  to storage. Already issued links can remain usable until expiry.
- DELETE clears the pointer (204). Schedule npm run avatars:cleanup every
  five minutes after build. Each invocation handles up to 50 jobs. Replaced
  or removed versions become eligible after two minutes, unattached uploads
  after one hour. Failed jobs retry after five minutes. Monitor failures.
- Back up PostgreSQL and the private prefix together. During restore pause
  cleanup and writes, restore referenced pairs and database to the same point,
  verify both sizes via an owner session, then resume workers. If bucket
  versioning is enabled configure expiry for non-current objects as well.

### Profile overview (migration 007)

POST /api/v1/pets and PATCH /api/v1/pets/:id accept optional breed
(1–100 characters) and sex (male or female). Send null to clear a field.
Existing responses keep their original shape. Read the extended profile via
GET /api/v1/pets/:id/overview. It returns pet (including nullable breed
and sex), avatarVersion (UUID or null) and latestWeight (id, weightGrams,
measuredAt or null for the entire object). Refresh after changes to the pet,
avatar or weights. Use avatarVersion in client cache keys, never as a public URL.

### Pet archive rollout (010)

Stop all API and care workers before this upgrade. Back up PostgreSQL and the
private avatar prefix together, apply migrations including 010, and reapply
`database/runtime-grants.sql` with the new release. Verify the runtime role
has no direct DELETE privilege on `pets` before starting only the new API and
workers. Do not reuse old grant scripts or the old hard-delete API. If there is
a problem after archive is in use, recover forward with the archive column,
rows and avatar objects intact. Explicit `DELETE /account` still permanently
deletes through the account cascade.

Archive retains past records and terminal outcomes, cancels only future pending
care, and stops unsent reminders. Already-started delivery may still complete;
its outcome is preserved and no retry is scheduled. Archive does not delete
images or record a treatment, vaccination or task outcome.

### Dated medical notes and health history (011)

Apply migration 011 and refresh runtime grants before starting the API. Notes
are dated and written by the owner, not a diagnosis or a scheduled action.
`POST /api/v1/pets/:petId/medical-notes` accepts a client UUID `id`, a title
(1–100 characters), `occurredOn` (date only) and optional nullable plain text
`note` (1–2,000 characters). Identical create can be retried without another
row. GET/PATCH/DELETE on `/:id` refer to that note; PATCH requires
`expectedVersion`. Null clears the note text. Deleting a note removes its
contents and retains only an ID marker until pet/account removal so delayed
requests cannot recreate it (`409 MEDICAL_NOTE_RETIRED` on POST).
One photo can be uploaded,
viewed or removed on `/:id/photo` using the same private image contract and
cleanup rules as the avatar. Responses never include permanent storage URLs.
Keep signed redirects, private content and auth headers out of all logs.
Explicit note deletion and account deletion retire attached images for cleanup.
A committed photo clear or replacement is not undone by an earlier upload;
the superseded upload returns 409 and its staged image is eligible for cleanup.

`GET /api/v1/pets/:petId/health/history?from=YYYY-MM-DD&to=YYYY-MM-DD&timeZone=…`
reads at most 62 inclusive local days. It returns at most 50 summaries plus an
opaque `nextCursor` for the same account, pet, range and time zone. Newest
dates first; ties order notes, documented vaccinations, started treatments,
then weight and, within a kind, by ID descending. Vaccination plans without an
actual given date and future treatment starts are not historical events. Only
weight instants are converted to the requested time zone. The list omits full
note text, dosage and signed URLs. Pet archive keeps the notes, history and
photo reads for the owner but refuses edits, deletions and uploads.

### Vaccination records (008)

Under /api/v1/pets/:petId/vaccinations use GET for history and POST with
a client UUID id, name, timeZone, givenOn (local date or null), and next
(null or an object with date and HH:MM time). Provide at least one of
givenOn and next. A future appointment is not a recorded vaccination.
PATCH /:id requires expectedVersion. Clear next to remove a planned
reminder on a historical record, or DELETE /:id to remove the record.
Only this module manages the associated care schedule. Completed
occurrences keep their history. PUT, GET and DELETE /:id/photo use the
same private image contract and cleanup process as pet avatars.

### Treatments (009)

GET or POST /api/v1/pets/:petId/treatments. Supply id (UUID), name,
timeZone, startsOn, endsOn (inclusive or null), and medications (1–8).
Each medication has name, owner-entered dosage text and times (1–8 unique
local HH:MM values per day). The API neither calculates doses nor creates
past administrations. Daily reminders follow the existing care DST rules.

GET /:id under that collection returns the assignments and schedule IDs,
local currentDay/totalDays, nextIntakeAt and overdueCount. Confirm a dose
only through the existing care occurrence outcome route. POST /:id/stop
is idempotent and retires outstanding slots, preserving explicit outcomes.
A retry of the original creation does not restart a stopped course.

### Health dashboard (008 and 009)

Apply both migrations, then refresh database/runtime-grants.sql.
GET /api/v1/pets/:petId/health/summary?timeZone=Europe%2FMinsk returns:

- nextVaccination (id, name, local date or null for the entire object),
  from the stored reminder instant even beyond the calendar horizon.
- activeTreatments (id, name, currentDay, totalDays, nextIntakeAt,
  overdueCount). Planned, stopped and completed courses are omitted.
  Days use the course time zone. nextIntakeAt is an absolute instant or
  null when no upcoming intake is materialized. Keep care:extend running.
- weight.latest (id, measuredAt, weightGrams or null) and weight.points
  (up to seven samples from the selected local month window including
  both endpoints). No dosage, file URL or weight comment is included.

When the pet has no records, the response is:

```json
{
  "nextVaccination": null,
  "activeTreatments": [],
  "weight": { "latest": null, "points": [] }
}
```
