# Notice

The usage card in this plugin (`app.tsx`, `server.ts`, `settings.tsx`,
`usage-*.ts(x)`) is a fork of bb's built-in **Provider usage** plugin,
`plugins/provider-usage` in https://github.com/get-bb/bb at tag
`desktop-v0.49.0`, used under the MIT License (see `LICENSE.bb`).

Changes from upstream:
- `UsageWindow` (app.tsx): a tick at even pace, a red band for usage ahead of
  pace, `used% / time%`, and pace/projection lines when a row is expanded.
- `lib/pace.ts`: the pace math (new).
- `server.ts`: a "Hide these providers" setting and the `bb usage-pace` CLI.
- Footer item renamed to "Usage pace" with a clock icon.
- Account Pooler accounts: Error and Disabled badges with last known usage,
  and listed in routing order (active account first, then failover order).
