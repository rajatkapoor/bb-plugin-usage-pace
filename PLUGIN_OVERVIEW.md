See at a glance whether you are using your Claude, Codex and other limits
faster or slower than each window allows.

## What you get

- bb's usage card, with pace added: every limit bar gets a tick at even pace
  (how much of the window's time has passed), a red band when usage is ahead
  of it, and a number that reads `used% / time%`.
- Click a row for the details: points and time ahead of or under pace, when
  the limit runs out at the current rate and how long you would be without
  quota, or the daily budget that lasts until the reset.
- A "Hide these providers" setting, e.g. `Cursor`.
- `bb usage-pace status` prints the same for agents and terminals.

## How it works

A fork of bb's built-in Provider usage card that reads the same data through
bb's public `provider-usage.v1` contract, so it covers Account Pooler accounts
and any provider that reports usage. Nothing leaves the machine.
