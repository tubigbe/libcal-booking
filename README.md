# LibCal Booking — Newcastle University Library

**SCRIPT: REUSABLE** · zero npm dependencies · Node 24 + Microsoft Edge on Windows

One user-facing entry: **`libcal.cmd`** (or `node libcal.mjs`). Login, ranked room search, favorites, booking, multi-day series, automatic rules, status and help all live behind it. The files inside are implementation modules, not additional entry points.

## Quick start

Run from `D:/deepseek_harness/tools/libcal-space`, or add that directory to PATH and type `libcal.cmd`.

```bat
libcal.cmd login
libcal.cmd
```

1. `login` opens a script-controlled Edge on the official university sign-in page if there is no saved session. Enter your password only in the browser; Edge keeps the session in its dedicated profile. The script never asks for, stores, prints or exports your password or cookies.
2. Running the entry with no arguments opens the English home menu. Pick **Book**, enter a date (Enter = today) and the requested start/end time, then type the row number to book. Type `f N` to save a room as a favorite, `r N` to remove a saved favorite, `m A B` to move one.
3. `libcal.cmd help` prints the one-screen quick start. Every subcommand has its own help, for example `libcal.cmd help auto` or `libcal.cmd book --help`.

Terminal output is English by design, to avoid Windows code-page surprises. Times are Europe/London wall-clock times, aligned to 15 minutes.

### Everyday commands

```bat
REM rooms that fully cover tomorrow 10:00-12:00 (default scope: all three libraries, rooms)
libcal.cmd book --date tomorrow --from 10:00 --to 12:00 --explain
libcal.cmd book --date 2026-12-18 --from 14:00 --to 16:00 --location pr --capacity 6 --select 1

REM single-seat mode is still available
libcal.cmd book --kind seat --date tomorrow --from 09:00 --to 10:00

REM saved defaults used by later queries
libcal.cmd setup --locations pr,marjorie,walton --kind room --capacity any

REM favorites
libcal.cmd favorites
libcal.cmd favorites move 2 1
libcal.cmd favorites remove 2

REM multi-day: only rooms 1 and 3 from the first listed date, in that order
libcal.cmd series --dates 2026-12-15..2026-12-19 --weekdays mon-fri --from 10:00 --to 12:00 --rooms 1,3
libcal.cmd series --days 5 --from 14:00 --to 16:00 --favorites

REM automation with saved favorites (without a TTY, --yes records explicit consent)
libcal.cmd auto add --time 07:00 --days mon-fri --offsets 14-14 --from 10:00 --to 12:00 --rooms-favorites --yes
libcal.cmd auto list
libcal.cmd auto disable r-...
libcal.cmd status
```

With no arguments `series` and `auto add` start guided flows. In `book`, providing `--from` and `--to` together selects direct mode. `--dry-run` creates a temporary hold and removes it without submitting. It is still a server-side action and needs a saved valid login.

## Ranking: every room, two sections

For a request `R = [a,b)` of `D = b-a` minutes, all rooms in the selected scope/date are included, even those with no free slots. Free slots returned by LibCal are usable only when they have no `className`; touching/overlapping free blocks form one contiguous period.

**Section 1 — FULL.** A single merged free period covers the entire requested interval. Favorites come first in their saved order, then other full matches.

**Section 2 — not full, ordered by relevance.** For each free block, let `u` be its contiguous length inside `R` and `gap` its distance from `R` (zero when touching or intersecting):

- `L = max(u)` — longest continuous usable part; weight **0.70**
- `O = sum(u)` — total free time inside the request; weight **0.20**
- `P = max(max(0, 1 - gap/D))` — proximity of the nearest free block; weight **0.10**, zero when the day has no usable free block

**`S = 0.70·L/D + 0.20·O/D + 0.10·P`.** Full matches are classified separately with `S=1`. Among non-matches, ties are broken by shortfall to a full match, nearest gap, total usable free minutes that day, favorite status, then location/name/id. Favoritism never inflates `S`.

**[PARTIAL]** has some overlap but cannot cover the interval. **[OUTSIDE]** has only availability elsewhere that day; the gap is shown. **[NONE]** has no usable availability that day. Only FULL rows can be booked. The script never silently shortens the requested interval. `--explain` shows `L/D, O/D, P, S`.

A favorite's identity is `(location lid, kind, id)`; the display name is only cached metadata. Renames do not create duplicates. Automatic rules store a snapshot of the selected saved rooms, so later favorite edits do not change an enabled rule.

## Booking safety

- One write engine, one append-only ledger, one single-writer lock shared by interactive, series and automatic runs. Only the Edge child launched by the current run is closed; unrelated Edge windows are never killed.
- A batch uses one dedicated Edge. Before every reservation the script fetches a fresh grid/checksum inside the authenticated page and drives the site's own booking flow. Never reuse a checksum from an earlier listing or reservation.
- **BOOKING CONFIRMED** is printed only after the official confirmation page is detected. The room, floor, date and time come from that page. An HTTP 200 or a hold is not success.
- Immediately before the final **Submit my Booking** click, a `submitting` intent with an attempt id is durably appended. Only then is the button clicked, once. If the outcome cannot be established (timeout, crash, lost confirmation page), it becomes `needs_review` and automatic submissions stop. Check the university email, then resolve explicitly:

  ```bat
  libcal.cmd status
  libcal.cmd resolve auto-xxxx confirmed
  libcal.cmd resolve auto-xxxx not_booked
  ```

  Confirmed and uncertain intents both consume quota; `not_booked` releases it. A confirmed booking is never auto-retried.
- Expired login stops a run. Background tasks never open a login prompt. Run `libcal.cmd login` again, then retry deliberately.
- No cancellation/check-in automation, password storage, CAPTCHA bypass, multi-account pooling, parallel browsers or repeated probing of rejected limits.

### Published limits and manual bookings

As checked on **2026-12-14**, Newcastle University's official guidance lists the same limits for Philip Robinson, Marjorie Robinson and Walton: 15 minutes to 4 hours per booking; at most 2 bookings and 8 hours (480 minutes) per day; up to 14 days ahead. Source: <https://www.ncl.ac.uk/library/visiting-the-library/philip-robinson-library/book-a-study-space/> (also linked by the LibCal booking form).

The constants live once in `libcal-store.mjs` (`POLICY`). The local planner counts confirmed, submitting and needs-review records per calendar day across all libraries and all rules. The official server is authoritative when stricter; an explicit quota refusal stops rather than encourages more attempts. Bookings or cancellations you make manually on the website are invisible to the local ledger. Declare known manual bookings:

```bat
libcal.cmd account hold --date 2026-12-18 --from 10:00 --to 12:00 --note "booked on website"
libcal.cmd account release m-xxxx
```

These commands only update the local quota planner. They never book, cancel or modify anything on LibCal.

## Multi-day series

`series` ranks the first eligible date, lets you select an ordered list of desired rooms (row numbers or fitting saved favorites), and tries that order on every selected date. A day goes to the first desired room that fully matches and books successfully. If none fits, that day is skipped and later dates continue. It does not substitute unselected rooms or promise contiguous calendar days with no gaps. The final report lists each date as `confirmed / dry_run / no_match / unavailable / skipped_quota / skipped_past / skipped_window`; partial completion is visible and exits with code 7.

Each series run requests one reservation per eligible date. To use a second time block on the same day, create another explicit series or auto rule. All runs share the same daily account quota.

## Automatic rules

`libcal.cmd auto add` stores a rule and registers one per-user Windows Task Scheduler task named `LibCal-<ruleId>`. There is no resident Node daemon. At the saved local time it launches the same entry through `libcal-silent.vbs` as `libcal.mjs auto run <ruleId>`. Rules only use saved favorite rooms of the chosen kind, in saved order; they never book a non-favorite.

Rule fields:

- **Booking interval:** `--from HH:MM --to HH:MM`, 15–240 minutes.
- **Targets:** explicit dates `--dates YYYY-MM-DD..YYYY-MM-DD`, or rolling day offsets relative to the run date `--offsets 7-14`; optional target weekday filter `--weekdays mon-fri`. The first target run may book several consecutive eligible dates.
- **Trigger:** one-off `--at YYYY-MM-DDTHH:MM`, or weekly local `--time HH:MM --days mon-fri`. Omitting `--days` with `--weekdays` uses those weekdays for the trigger as well.
- **Rooms:** `--rooms-favorites` snapshots all saved favorites of the default kind (or `--kind room|seat` override). Interactive `auto add` uses the same snapshot.
- **Consent:** interactive preview asks yes/no. Non-interactive creation requires `--yes`; without it the preview is shown and nothing is saved or registered.

The task uses the current user's interactive logon token and no stored Windows password. It runs only while that user is logged on; missed triggers while asleep/off is not replayed (`StartWhenAvailable=false`). Scheduled runs never prompt. Expired login is recorded as `auth_required`, no availability as `no_availability`. `libcal.cmd status` shows recent runs; the confirmation email remains authoritative. `auto enable/disable/remove` updates the OS task together with the rule; failed task changes roll back the rule change. Registering the first rule is the only step that creates a Task Scheduler task.

## State and privacy

Default state directory: `%USERPROFILE%\\.dsh\\state\\libcal-book`. Override for isolated tests with `LIBCAL_STATE_DIR`.

| Path | Contents |
|---|---|
| `preferences.json` | defaults, ordered favorites, automatic rules with a snapshot of their rooms |
| `bookings.jsonl` | append-only reservation attempts: legacy successful bookings plus new `submitted / confirmed / failed / needs_review` and resolution events |
| `runs.jsonl` | automatic-run outcome summaries |
| `bookings.lock` | transient single-writer PID/token lock; dead-PID stale locks are reclaimed |
| `profile\\` | dedicated Edge profile containing sign-in state, managed only by Edge |

No cookies, passwords, API keys or GitHub tokens belong in preferences, ledger, logs or Git. Configuration writes use a temporary file and rename; ledger appends fsync. Exit codes for the unified entry: 0 all done, 1 usage/config, 2 login required, 3 unavailable/duplicate, 4 browser/network/query, 5 server/quota refusal, 6 uncertain outcome, 7 partial batch. Legacy `libcal-space.mjs` and `libcal-book.mjs` keep their original command-line uses while delegating to the shared engine/policy.

## Files and development

- `libcal.cmd` → `libcal.mjs`: single entry/router + ranking fetch + execution orchestration.
- `libcal-rank.mjs`: pure time matching and score; `libcal-ui.mjs`: English help/menu/rendering.
- `libcal-store.mjs`: preferences, ledger, quota, lock; `libcal-auto.mjs`: rule expansion and scheduled-task XML.
- `libcal-book.mjs` + `cdp.mjs`: authenticated Edge session and booking page flow; `libcal-space.mjs`: original read-only HTTP/parsing base.
- `libcal-silent.vbs`: internal hidden launcher used only by registered tasks.
- `test/libcal-booking.test.mjs`: offline tests for ranking, favorites, quota, state, task XML, help and CLI. `test/libcal-space.test.mjs`: original fixtures tests.

```powershell
node --test test/libcal-space.test.mjs test/libcal-booking.test.mjs
```

Tests never contact LibCal, open Edge, make a reservation or register a scheduled task. Real usage starts with read-only listing and `--dry-run`; any real test reservation or enabled rule needs a specific confirmation from the account owner. See `CONTRIBUTING.md` for the proposed owner/collaborator split.

### Legacy interface notes

The old `libcal-space.mjs` output and options remain available for read-only scripts. `libcal-book.mjs --check/--dry-run/--id ...` remains a single-booking compatibility entry; new work should use the unified entry. LibCal still requires a real browser session for writes; raw HTTP replay of the SSO/token/checksum chain is intentionally not implemented. If LibCal changes its page, start from the protocol notes in the earlier module headers and fixtures, recapture only public/redacted shapes, and update the offline tests before trying real writes.
