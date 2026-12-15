# LibCal Booking

A small command-line tool for booking study rooms at Newcastle University libraries.

You just type when you want a room. It checks what's free at Philip Robinson by default, puts your favorite rooms at the top when they fit, and books whichever one you pick. You can also use it to book the same slot across several days, or let it run on a timer.

## Install

You need:

- Windows 10 or 11
- Microsoft Edge
- Node.js 24 (the project is tested on Node 24)
- A GitHub account that can see this repo. It's private right now.

Grab it and check Node:

```powershell
git clone https://github.com/tubigbe/libcal-booking.git
cd libcal-booking
node --version
```

It should print something like v24.x.x. That's it. There is no npm install step and nothing to build. No packages either. The scripts only use what Node already gives us plus your local Edge.

All the commands below are meant to be run from inside the libcal-booking folder. If you don't want to do that, add the folder to your PATH and you can just type libcal.cmd from anywhere.

## Usage

### First run: log in

```powershell
.\libcal.cmd login
```

This opens Edge on the uni's real login page. Sign in there like you normally would. The script never asks for your password, and it doesn't read or save it either. Edge keeps the login in a separate profile for this tool. When you're signed in, close the window. Your login will stick around for the next commands and for scheduled runs too.

If you're already signed in, it'll just say ALREADY SIGNED IN. If the session expires later, run login again.

### Book one room

Just run the entry point:

```powershell
.\libcal.cmd
```

Pick Book. It asks for a date and a time range. Leave the date blank if you mean today. For the times, something like 10:00 to 12:00 works.

Then it prints a list of rooms. Type the row number of a [FULL] room, like 1, and it goes ahead and books it. Other little things you can type there:

- f 3 saves row 3 as a favorite.
- r 2 removes saved favorite number 2.
- m 2 1 moves saved favorite 2 ahead of 1.
- q quits without booking anything.

You can also skip the menu and pass things straight in:

```powershell
# See what's free tomorrow from 10:00 to 12:00
.\libcal.cmd book --date tomorrow --from 10:00 --to 12:00

# Same thing, just the up-to-6-people rooms. Philip Robinson is already the default.
.\libcal.cmd book --date 2026-12-18 --from 14:00 --to 16:00 --capacity 6

# You've seen the list and want row 1. This actually books it.
.\libcal.cmd book --date tomorrow --from 10:00 --to 12:00 --select 1

# Pretend to book so you can see the flow. It makes a temporary hold and removes it. Nothing is submitted.
.\libcal.cmd book --date tomorrow --from 10:00 --to 12:00 --select 1 --dry-run
```

Every row starts with [FULL] or [PARTIAL]. [FULL] covers your whole time range. [PARTIAL] does not cover the whole range, but it still scores above zero. Anything with a score of zero is left out of the list. Only [FULL] rooms can actually be booked. The script won't quietly shorten your booking or move it somewhere else. Scores only decide the order; they are not printed in the list.

By default it only looks at Philip Robinson (PR). If you want another library, say so with --location. You can also change the saved default:

```powershell
.\libcal.cmd setup --locations pr,marjorie,walton --kind room --capacity any
```

For example, --location marjorie or --location walton checks just that library. --location pr,walton checks both. --location all checks all three. For a single seat, add --kind seat to book.

### Favorites

The easy way to add a favorite is to type f and the row number while looking at results. There are a few commands for managing them later:

```powershell
.\libcal.cmd favorites             # show them, highest priority first
.\libcal.cmd favorites move 2 1    # move favorite 2 to the top
.\libcal.cmd favorites remove 2    # delete favorite 2
```

A favorite is tied to the library, type (room or seat) and room id. If the room gets renamed, the favorite still points to the same room.

### Change the ranking weights

Rooms that are not [FULL] are sorted by a simple score. Right now the score has three weights:

```text
score = longest * (L/D) + total * (O/D) + near * P
```

- L is the longest continuous free block inside your time range, in minutes.
- O is all the free time inside your time range added together, in minutes.
- D is the length of your time range, in minutes.
- P is how close the nearest free block is to your range, from 0 to 1. Free time inside your range gives P = 1.

The defaults are longest = 0.7, total = 0.2 and near = 0.1. You can look at them or change them:

```powershell
.\libcal.cmd formula                         # show the current weights
.\libcal.cmd formula set 0.8 0.2 0          # longest, total, near (in that order)
.\libcal.cmd formula reset                  # go back to 0.7 0.2 0.1
```

Weights must be numbers at least 0, and at least one must be above 0. If you type something bad, the old weights stay. These weights only change how non-full rooms are ordered and whether they make the cut. [FULL] rooms always come first: fitting favorites in your saved order, then other full rooms. A non-full room needs a score above 0 to appear. Scores are only for sorting, so you won't see them in the room list.

### Book several days at once

Use series when you want the same room or time slot on more than one day.

```powershell
# Weekdays from Dec 15 to 19, 10:00-12:00. Try [FULL] rooms 1 and 3 from the first list, in that order.
.\libcal.cmd series --dates 2026-12-15..2026-12-19 --weekdays mon-fri --from 10:00 --to 12:00 --rooms 1,3

# Next 5 days starting today, 14:00-16:00, only rooms in your favorites that fit
.\libcal.cmd series --days 5 --from 14:00 --to 16:00 --favorites

# Just a dry run. No real bookings.
.\libcal.cmd series --dates 2026-12-15..2026-12-19 --from 10:00 --to 12:00 --favorites --dry-run
```

The room numbers for --rooms come from the list for the first bookable date. Each day it tries the rooms in the order you picked. If the first one's taken, it tries the next. If none of them work that day, it skips that day and carries on with the rest. You can also just run series with no arguments and it'll ask you for each thing.

### Let it book on a schedule

You can save a rule that checks rooms and books them for you at a set time. For example, at 07:00 every weekday it could book a 10:00-12:00 slot 14 days ahead using your favorite rooms.

```powershell
# Preview only. Without --yes this does not save the rule or register any Windows task.
.\libcal.cmd auto add --time 07:00 --days mon-fri --offsets 14-14 --from 10:00 --to 12:00 --rooms-favorites

# Happy with the preview? Add --yes to actually create it.
.\libcal.cmd auto add --time 07:00 --days mon-fri --offsets 14-14 --from 10:00 --to 12:00 --rooms-favorites --yes

# Look after your rules
.\libcal.cmd auto list
.\libcal.cmd auto disable <rule-id>
.\libcal.cmd auto enable <rule-id>
.\libcal.cmd auto remove <rule-id>
```

A few notes on the flags:

- --time 07:00 --days mon-fri means every weekday at 07:00. Want a one-off instead? Use something like --at 2026-12-20T07:00.
- --offsets 14-14 means book the day 14 days after the run. --offsets 7-14 checks days 7 through 14 after it. You can also list fixed dates with --dates 2026-12-20..2026-12-24.
- --rooms-favorites tells it to use your saved favorites, in your favorite order. It won't fall back to some random room you didn't save.
- Rules use your favorites in the default library, which is PR unless you changed it or added --location. For example, --location walton builds a rule from your Walton favorites.
- Run auto add with no flags if you want it to walk you through it.

When a rule is on, Windows Task Scheduler runs it in the background. You don't have to keep a terminal open, and there's no daemon sitting around. Times are London local time.

It won't try to catch up on a run it missed because your laptop was asleep, turned off or logged out. Background runs also can't pop up a login window. If the session died, run login again. Also, you need at least one saved favorite room before making a rule.

### Check what happened

```powershell
.\libcal.cmd status
```

This shows recent booking attempts, recent scheduled runs, and anything that needs your attention.

One case worth knowing: suppose the script clicked the final submit button but then the page timed out or something broke before it could see the confirmation. It marks that attempt needs_review. That's on purpose. It doesn't know whether the booking went through, so automatic booking pauses rather than risk double-booking. Check your uni email first. Then tell it what happened using the attempt id:

```powershell
.\libcal.cmd resolve <attemptId> confirmed
.\libcal.cmd resolve <attemptId> not_booked
```

If you booked something yourself on the library website and it eats into your daily limit, you can tell the script about it. This is only for the local quota check; it doesn't touch LibCal.

```powershell
.\libcal.cmd account hold --date 2026-12-18 --from 10:00 --to 12:00 --note "booked it myself"
.\libcal.cmd account release <id>
```

The uni's current rules are 15 minutes to 4 hours per booking, up to 2 bookings and 8 hours total per day, and up to 14 days ahead. If the website is stricter, the website wins.

Need a reminder of the commands? Try .\libcal.cmd help, .\libcal.cmd help formula, .\libcal.cmd help auto, or .\libcal.cmd book --help.

## What it actually looks like

You give it a time range. By default it only shows Philip Robinson. You get one flat list, one room per line. Each line starts with [FULL] or [PARTIAL]. A saved favorite gets [FAV] after that. There are no section headers, no room ID numbers, and no scores.

FULL rooms come first: fitting favorites in your saved order, then other full rooms. Next come PARTIAL rooms, sorted by the score from your current weights. If a room's score is 0, it is not shown at all. Only [FULL] rows can be booked.

Something like this (shortened example):

```text
Philip Robinson Library | 2026-12-15 | 20:00-22:00

  1 [FULL]    Philip Robinson Library | Level 3 SR324 | free 19:00-22:00
  2 [FULL]    Philip Robinson Library | Level 3 SR331 | free 19:30-22:00
  3 [FULL]    Philip Robinson Library | Level 3 SR333 | free 19:00-22:00
  4 [FULL]    Philip Robinson Library | Level 3 SR334 | free 19:00-22:00
  5 [FULL]    Philip Robinson Library | Level 4 SR432 | free 19:00-22:00
  6 [PARTIAL] Philip Robinson Library | Level 4 SR425 | free 21:00-22:00
```

Room 6 only has free time from 21:00 to 22:00, so it is PARTIAL and cannot be booked for the whole 20:00-22:00 slot. Rooms with no free time that day, or a score of 0, do not appear. If one of these rooms were a saved favorite, it would have [FAV] after [FULL] or [PARTIAL], like this: 1 [FULL]    [FAV] Philip Robinson Library | ...

You pick a [FULL] row, it checks the room is still free, and then it books it. You don't have to sit there and confirm a second time. When the official confirmation page shows up, the terminal prints:

```text
BOOKING CONFIRMED
  Location : Philip Robinson Library
  Floor    : Level 3
  Space    : Level 3 SR332
  Date     : Tuesday, December 15th, 2026
  Time     : 10:00 - 12:00
  Reference: b-xxxxxxxx-xxxxxxxx

Scan the QR code on arrival; cancel from the link in the confirmation email.
```

You'll get the usual confirmation email too. Scan the QR code when you show up. If you need to cancel, use the link in that email, because that's the only place LibCal gives you.

For multi-day runs, the final report is one line per date. You'll see confirmed for the ones that worked, no_match if none of the rooms you picked fit, unavailable if they were all taken, skipped_quota if you'd used up that day's allowance, and so on. It keeps whatever it managed to book and won't tack on rooms you didn't ask for just to fill the limit. For rules that run on a timer, the results land in .\libcal.cmd status.
