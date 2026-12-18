---
name: usage-pace
description: Check Claude/Codex/other usage limits and whether they last until reset (pace), via `bb usage-pace status`.
---

# Usage Pace

`bb usage-pace status` prints every usage limit for every account bb knows
about (Account Pooler accounts and per-machine logins) with:

- `used% / time%`: percent of the limit used vs percent of the window's time
  elapsed. Used above time means usage is ahead of even pace.
- points and time ahead of / under pace
- `Runs out <when> · <duration> without quota`, or
  `Lasts until reset · budget N%/day`

Options: `--machine "Account Pooler"` (one group), `--refresh` (fresh numbers
from providers), `--json`.

Use it before starting heavy work to pick an account or decide whether to
slow down. The sidebar card (clock icon) shows the same thing visually.

Account Pooler login and routing failures appear as an Error badge with the
failure message. Quota readings remain visible as last known usage, with their
measurement time. The CLI exposes the same message as `accountError` in JSON.
Pool account health is cached for up to 30 seconds; a failed health lookup keeps
the last successful state. Sign in again through Account Pooler settings for an
expired login, then reload usage.

Account Pooler accounts are listed in routing order per provider: the active
account first, then the accounts the pooler would fail over to next, following
its `accountSelection` mode and `switchThreshold` (`bb pool config`). Accounts
past the threshold, exhausted, errored and disabled come last, in that order.
