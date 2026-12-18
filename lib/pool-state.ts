import { z } from "zod/mini";

const poolAccountsSchema = z.object({
  accounts: z.array(z.object({
    id: z.string().check(z.minLength(1)),
    enabled: z.boolean(),
    provider: z.optional(z.string()),
    status: z.optional(z.string()),
    error: z.optional(z.nullable(z.string())),
    active: z.optional(z.boolean()),
    priority: z.optional(z.number()),
    limitWindows: z.optional(z.array(z.object({
      windowMinutes: z.optional(z.nullable(z.number())),
      utilization: z.optional(z.nullable(z.number())),
      resetAt: z.optional(z.nullable(z.number())),
    }))),
  })),
});

export interface PoolAccountState {
  provider?: string;
  disabled: boolean;
  accountError: string | null;
  /** Position in the pooler's failover sequence for its provider: 0 = active. */
  routeRank?: number;
}

export interface PoolRoutingConfig {
  accountSelection?: string;
  switchThreshold?: number;
}

type PoolAccount = z.infer<typeof poolAccountsSchema>["accounts"][number];

/**
 * Rank accounts the way Account Pooler picks them: the active account first,
 * then eligible accounts in the order the selection mode would try them, then
 * accounts past the switch threshold, exhausted, errored, and disabled ones.
 */
function routeRanks(
  accounts: PoolAccount[],
  config: PoolRoutingConfig,
): Map<string, number> {
  const threshold = config.switchThreshold ?? 0.98;
  const mode = config.accountSelection ?? "stay";
  const maxUsed = (a: PoolAccount) =>
    Math.max(0, ...(a.limitWindows ?? []).map((w) => w.utilization ?? 0));
  const longest = (a: PoolAccount) =>
    [...(a.limitWindows ?? [])].sort(
      (x, y) => (y.windowMinutes ?? 0) - (x.windowMinutes ?? 0),
    )[0];
  const tier = (a: PoolAccount) => {
    if (a.active) return 0;
    if (!a.enabled) return 5;
    if (a.status === "error" || a.error) return 4;
    if (a.status === "exhausted") return 3;
    return maxUsed(a) >= threshold ? 2 : 1;
  };
  const modeKey = (a: PoolAccount): number => {
    if (mode === "expiring-first")
      return longest(a)?.resetAt ?? Number.MAX_SAFE_INTEGER;
    if (mode === "spread") return longest(a)?.utilization ?? 0;
    return 0; // stay / first: plain priority order
  };
  const ranks = new Map<string, number>();
  for (const provider of new Set(accounts.map((a) => a.provider ?? ""))) {
    accounts
      .map((account, index) => ({ account, index }))
      .filter(({ account }) => (account.provider ?? "") === provider)
      .sort((x, y) => {
        const a = x.account;
        const b = y.account;
        return (
          tier(a) - tier(b) ||
          (tier(a) === 1 ? modeKey(a) - modeKey(b) : 0) ||
          (a.priority ?? 0) - (b.priority ?? 0) ||
          x.index - y.index
        );
      })
      .forEach(({ account }, rank) => ranks.set(account.id, rank));
  }
  return ranks;
}

/** Read routing health separately from the last successful quota reading. */
export function parsePoolAccounts(
  input: unknown,
  config: PoolRoutingConfig = {},
): Map<string, PoolAccountState> {
  const { accounts } = poolAccountsSchema.parse(input);
  const ranks = routeRanks(accounts, config);
  return new Map(accounts.map((account) => [account.id, {
    ...(account.provider ? { provider: account.provider } : {}),
    disabled: !account.enabled,
    accountError: account.error?.trim() ||
      (account.status === "error" ? "Account Pooler could not use this account." : null),
    routeRank: ranks.get(account.id),
  }]));
}
