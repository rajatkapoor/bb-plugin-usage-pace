import assert from "node:assert/strict";
import { test } from "node:test";
import { parsePoolAccounts } from "./pool-state.ts";

test("retains routing errors even when quota is still available", () => {
  const state = parsePoolAccounts({ accounts: [{
    id: "team-account", enabled: true, status: "error",
    error: "OAuth refresh failed: Refresh token expired.",
    limitWindows: [{ utilization: 0.92, status: "allowed" }],
  }] });
  assert.deepEqual(state.get("team-account"), {
    disabled: false, accountError: "OAuth refresh failed: Refresh token expired.", routeRank: 0,
  });
});

test("recovered and exhausted accounts are not marked as login errors", () => {
  for (const status of ["ready", "exhausted"]) {
    assert.deepEqual(parsePoolAccounts({ accounts: [{
      id: "account", enabled: true, status, error: null,
    }] }).get("account"), { disabled: false, accountError: null, routeRank: 0 });
  }
});

test("disabled accounts can independently have an error", () => {
  assert.deepEqual(parsePoolAccounts({ accounts: [{
    id: "account", enabled: false, status: "error", error: "  ",
  }] }).get("account"), {
    disabled: true, accountError: "Account Pooler could not use this account.", routeRank: 0,
  });
});

test("rejects malformed CLI output so it cannot clear cached health", () => {
  for (const input of [{}, { accounts: [{}] }, { accounts: [{ id: 2, enabled: true }] }]) {
    assert.throws(() => parsePoolAccounts(input));
  }
  assert.equal(parsePoolAccounts({ accounts: [] }).size, 0);
});

test("ranks the active account first, then the failover order per provider", () => {
  const week = (utilization, resetAt) => [{ windowMinutes: 10080, utilization, resetAt }];
  const accounts = [
    { id: "errored", provider: "claude", enabled: true, status: "error", limitWindows: week(1, 1) },
    { id: "exhausted", provider: "claude", enabled: true, status: "exhausted", limitWindows: week(1, 2) },
    { id: "late", provider: "claude", enabled: true, status: "ready", limitWindows: week(0, 30) },
    { id: "off", provider: "claude", enabled: false, status: "ready", limitWindows: week(0, 5) },
    { id: "soon", provider: "claude", enabled: true, status: "ready", limitWindows: week(0.7, 10) },
    { id: "hot", provider: "claude", enabled: true, status: "ready", limitWindows: week(0.99, 3) },
    { id: "active", provider: "claude", enabled: true, status: "ready", active: true, limitWindows: week(0.9, 20) },
    { id: "codex", provider: "codex", enabled: true, status: "ready", active: true },
  ];
  const order = (accountSelection) => {
    const state = parsePoolAccounts({ accounts }, { accountSelection, switchThreshold: 0.98 });
    return accounts.filter((a) => a.provider === "claude")
      .sort((a, b) => state.get(a.id).routeRank - state.get(b.id).routeRank)
      .map((a) => a.id);
  };
  assert.deepEqual(order("expiring-first"),
    ["active", "soon", "late", "hot", "exhausted", "errored", "off"]);
  assert.deepEqual(order("stay"),
    ["active", "late", "soon", "hot", "exhausted", "errored", "off"]);
  assert.equal(parsePoolAccounts({ accounts }).get("codex").routeRank, 0);
});
