import {
  normalizeUsageMeasurement,
  selectUsageResources,
} from "./usage-normalization.js";
import {
  cliCommand,
  defineCli,
  defineRpcContract,
  type BbPluginApi,
} from "@get-bb/plugin-sdk";
import {
  computePace,
  describeDisabled,
  describePace,
  formatDuration,
} from "./lib/pace";
import { z } from "zod/mini";
import { execFile } from "node:child_process";
import { parsePoolAccounts, type PoolAccountState, type PoolRoutingConfig } from "./lib/pool-state.js";
import {
  usageSnapshotSchema,
  type ProviderUsage,
  type UsageMachine,
  type UsageProvider,
  type UsageSnapshot,
} from "./usage-schema.js";

import {
  usageListMethod,
  usageFetchMethod,
  type UsageResourceList,
  type UsageMeasurement,
  usageSourceRpcContract,
  type UsageResource as Resource,
} from "./usage-source-contract.js";

interface SourceResult {
  pluginId: string;
  label: string | null;
  resources: UsageResourceList["resources"];
  error: string | null;
}

const TINT_COLOR_PATTERN =
  /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla|hwb|lab|lch|oklab|oklch|color)\([-+.%\w\s,/]*\)|[a-z]{3,20})$/iu;

export const providerUsageRpcContract = defineRpcContract({
  getUsage: {
    input: z.strictObject({
      force: z.boolean(),
      machineIds: z.nullable(z.array(z.string().check(z.minLength(1)))),
      providerIds: z.array(z.string().check(z.minLength(1))),
      maxAgeMs: z.number().check(z.int(), z.nonnegative()),
    }),
    output: usageSnapshotSchema,
  },
});

export type UsageRequest = z.infer<
  typeof providerUsageRpcContract.getUsage.input
>;
function normalizedTint(
  tint: { light: string; dark: string } | undefined,
): { light: string; dark: string } | null {
  if (
    tint === undefined ||
    !TINT_COLOR_PATTERN.test(tint.light.trim()) ||
    !TINT_COLOR_PATTERN.test(tint.dark.trim())
  ) {
    return null;
  }
  return { light: tint.light.trim(), dark: tint.dark.trim() };
}

function normalizedUsage(
  usage: Resource["usage"] | undefined,
): ProviderUsage | null {
  if (usage === undefined) return null;
  switch (usage.status) {
    case "ok":
      return {
        status: "ok",
        accountEmail: usage.accountEmail || null,
        planLabel: usage.planLabel || null,
        windows: usage.windows.map((window) => ({
          label: window.label,
          usedPercent: window.usedPercent,
          resetsAt: window.resetsAt || null,
          cost: window.cost ?? null,
        })),
      };
    case "not_installed":
      return { status: "not_installed" };
    case "unauthenticated":
      return { status: "unauthenticated" };
    case "expired":
      return { status: "expired" };
    case "error":
      return {
        status: "error",
        message: usage.message || "Usage could not be collected.",
      };
  }
}

type Provider = Awaited<
  ReturnType<BbPluginApi["sdk"]["providers"]["list"]>
>[number];

function normalizedProvider(
  provider: Pick<
    Provider,
    "id" | "displayName" | "logoUrl" | "icon" | "strings"
  >,
  usage: Resource["usage"] | undefined,
): UsageProvider {
  return {
    id: provider.id,
    providerId: provider.id,
    accountLabel: null,
    displayName: provider.displayName,
    logoUrl: provider.logoUrl,
    icon: provider.icon ?? null,
    strings: { iconTint: normalizedTint(provider.strings?.iconTint) },
    signInHint:
      provider.strings?.signInHint ??
      "Sign in to " + provider.displayName + ", then reload usage.",
    expiredHint:
      provider.strings?.expiredHint ??
      "Your " +
        provider.displayName +
        " session expired. Sign in again, then reload usage.",
    usage: normalizedUsage(usage),
  };
}

const ACCOUNT_POOL_PLUGIN_ID = "account-pool";
const POOL_STATE_TTL_MS = 30_000;

function runBbJson(args: string[]): Promise<unknown | null> {
  return new Promise((resolve) => {
    execFile(
      process.env.BB_CLI || "bb",
      args,
      { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error) return resolve(null);
        try {
          resolve(JSON.parse(stdout));
        } catch {
          resolve(null);
        }
      },
    );
  });
}

/** Read pool routing health and failover order, which the usage contract does not carry. */
async function readPoolAccounts(): Promise<Map<string, PoolAccountState> | null> {
  const [accounts, config] = await Promise.all([
    runBbJson(["pool", "account", "list", "--json"]),
    runBbJson(["pool", "config", "--json"]),
  ]);
  if (accounts === null) return null;
  try {
    const routing = (config as { config?: PoolRoutingConfig } | null)?.config ?? {};
    return parsePoolAccounts(accounts, routing);
  } catch {
    return null;
  }
}

function resourceProvider(
  resource: UsageResourceList["resources"][number],
  measurement: UsageMeasurement | undefined,
  pluginId: string,
  providers: Provider[],
  poolAccount: PoolAccountState | undefined,
): UsageProvider {
  const metadata = providers.find(
    (provider) => provider.id === resource.providerId,
  );
  return {
    ...normalizedProvider(
      metadata ?? {
        id: resource.providerId,
        displayName: resource.providerId,
        logoUrl: null,
      },
      measurement?.usage,
    ),
    ...(resource.scope.kind === "shared"
      ? {
          signInHint:
            "Sign in to this account in the source plugin’s settings, then reload usage.",
          expiredHint:
            "This account’s session expired. Sign in again in the source plugin’s settings, then reload usage.",
        }
      : {}),
    id: `${pluginId}:${resource.id}`,
    accountLabel:
      resource.scope.kind === "shared"
        ? (measurement?.usage.accountEmail ?? resource.label)
        : null,
    disabled: poolAccount?.disabled ?? false,
    accountError: poolAccount?.accountError ?? null,
    observedAt: measurement?.observedAt ?? null,
  };
}

export default function providerUsagePlugin(bb: BbPluginApi): void {
  const inventories = new Map<string, SourceResult>();
  const measurements = new Map<
    string,
    { value: UsageMeasurement; loadedAt: number }
  >();
  const failures = new Set<string>();
  const pending = new Map<
    string,
    { force: boolean; promise: Promise<UsageMeasurement> }
  >();
  let poolState: { value: Map<string, PoolAccountState> | null; loadedAt: number } | null =
    null;
  let poolStatePending: Promise<Map<string, PoolAccountState> | null> | null = null;
  const poolAccounts = async (): Promise<Map<string, PoolAccountState>> => {
    if (poolState && Date.now() - poolState.loadedAt < POOL_STATE_TTL_MS)
      return poolState.value ?? new Map();
    poolStatePending ??= readPoolAccounts().finally(() => {
      poolStatePending = null;
    });
    const value = await poolStatePending;
    // Keep the last good answer if the CLI fails once.
    if (value !== null || poolState === null)
      poolState = { value, loadedAt: Date.now() };
    return poolState.value ?? new Map();
  };
  const keyOf = (pluginId: string, resourceId: string) =>
    JSON.stringify([pluginId, resourceId]);
  const fetchResource = async (
    pluginId: string,
    resourceId: string,
    force: boolean,
  ): Promise<UsageMeasurement> => {
    const key = keyOf(pluginId, resourceId);
    const running = pending.get(key);
    if (running) {
      if (!force || running.force) return running.promise;
      await running.promise.catch(() => undefined);
      return fetchResource(pluginId, resourceId, force);
    }
    const promise = bb.sdk.plugins
      .callRpc({
        pluginId,
        method: usageFetchMethod,
        input: { resourceId, refresh: force },
        outputSchema: usageSourceRpcContract[usageFetchMethod].output,
        signal: AbortSignal.timeout(45_000),
      })
      .then((raw) => {
        const value = normalizeUsageMeasurement(raw);
        if (value.usage.status === "error")
          throw new Error("Usage could not be refreshed.");
        measurements.set(key, { value, loadedAt: Date.now() });
        failures.delete(key);
        return value;
      })
      .finally(() => pending.delete(key));
    pending.set(key, { force, promise });
    return promise;
  };
  const readUsage = async (request: UsageRequest): Promise<UsageSnapshot> => {
    const hostId = request.machineIds?.find((id) => !id.startsWith("source:"));
    const [hosts, sources, providers, config] = await Promise.all([
      bb.sdk.hosts
        .list()
        .then((hosts) => hosts.filter((host) => host.type !== "ephemeral")),
      bb.sdk.plugins.experimental_discoverRpc({ method: usageListMethod }),
      bb.sdk.providers
        .list(
          hostId === undefined
            ? { capability: "usage" }
            : { capability: "usage", hostId },
        )
        .catch(() => []),
      bb.sdk.system.config().catch(() => null),
    ]);
    hosts.sort(
      (a, b) =>
        Number(b.id === config?.primaryHostId) -
        Number(a.id === config?.primaryHostId),
    );
    for (const id of inventories.keys())
      if (!sources.some((source) => source.pluginId === id))
        inventories.delete(id);
    for (let offset = 0; offset < sources.length; offset += 3) {
      await Promise.all(
        sources.slice(offset, offset + 3).map(async (source) => {
          try {
            const inventory = await bb.sdk.plugins.callRpc({
              pluginId: source.pluginId,
              method: usageListMethod,
              input: {},
              outputSchema: usageSourceRpcContract[usageListMethod].output,
              signal: AbortSignal.timeout(45_000),
            });
            inventories.set(source.pluginId, {
              pluginId: source.pluginId,
              label: inventory.label ?? null,
              resources: inventory.resources,
              error: null,
            });
          } catch {
            const previous = inventories.get(source.pluginId);
            inventories.set(source.pluginId, {
              pluginId: source.pluginId,
              label: previous?.label ?? null,
              resources: previous?.resources ?? [],
              error: "Usage resources could not be listed.",
            });
          }
        }),
      );
    }
    const keys = new Set(
      [...inventories.values()].flatMap((source) =>
        source.resources.map((resource) => keyOf(source.pluginId, resource.id)),
      ),
    );
    for (const key of measurements.keys())
      if (!keys.has(key)) {
        measurements.delete(key);
        failures.delete(key);
      }
    const selected = [...inventories.values()].flatMap((source) =>
      source.resources
        .filter((resource) => {
          const machineId =
            resource.scope.kind === "shared"
              ? `source:${source.pluginId}`
              : resource.scope.hostId;
          return (
            request.providerIds.includes(resource.providerId) &&
            (request.machineIds === null ||
              request.machineIds.includes(machineId)) &&
            (resource.scope.kind === "shared" ||
              hosts.some(
                (host) =>
                  resource.scope.kind === "host" &&
                  host.id === resource.scope.hostId &&
                  host.status === "connected",
              ))
          );
        })
        .map((resource) => ({ source, resource })),
    );
    for (let offset = 0; offset < selected.length; offset += 3) {
      await Promise.all(
        selected.slice(offset, offset + 3).map(async ({ source, resource }) => {
          const key = keyOf(source.pluginId, resource.id);
          const cached = measurements.get(key);
          if (
            !request.force &&
            cached &&
            Date.now() - cached.loadedAt < request.maxAgeMs
          )
            return;
          try {
            await fetchResource(source.pluginId, resource.id, request.force);
          } catch {
            failures.add(key);
          }
        }),
      );
    }
    const poolAccountStates = inventories.has(ACCOUNT_POOL_PLUGIN_ID)
      ? await poolAccounts()
      : new Map<string, PoolAccountState>();
    const machines: UsageMachine[] = hosts.map((host) => ({
      id: host.id,
      displayName: host.name,
      status: host.status,
      providers: [],
      error: null,
    }));
    const candidates: Array<{
      source: SourceResult;
      resource: UsageResourceList["resources"][number];
      machineId: string;
    }> = [];
    for (const source of inventories.values()) {
      const hasShared =
        source.label !== null ||
        source.resources.some((resource) => resource.scope.kind === "shared");
      if (hasShared || (source.error !== null && source.resources.length === 0))
        machines.push({
          id: `source:${source.pluginId}`,
          displayName:
            source.label ??
            sources.find((item) => item.pluginId === source.pluginId)
              ?.displayName ??
            source.pluginId,
          status: "connected",
          providers: [],
          error: source.error,
        });
      for (const resource of source.resources) {
        const machineId =
          resource.scope.kind === "shared"
            ? `source:${source.pluginId}`
            : resource.scope.hostId;
        candidates.push({ source, resource, machineId });
      }
    }
    for (const machine of machines) {
      const visible = selectUsageResources(
        candidates.filter((candidate) => candidate.machineId === machine.id),
        ({ source, resource }) => ({
          ...resource,
          accountKey: measurements.has(keyOf(source.pluginId, resource.id))
            ? measurements.get(keyOf(source.pluginId, resource.id))!.value
                .accountKey
            : resource.accountKey,
        }),
      );
      for (const { source, resource } of visible) {
        const key = keyOf(source.pluginId, resource.id);
        const cached = measurements.get(key);
        const provider = resourceProvider(
            resource,
            cached?.value,
            source.pluginId,
            providers,
            source.pluginId === ACCOUNT_POOL_PLUGIN_ID
              ? poolAccountStates.get(resource.id)
              : undefined,
          );
        machine.providers.push(provider);
        if (source.error !== null || failures.has(key))
          machine.error = "Some usage could not be refreshed.";
      }
    }
    const providerOrder = new Map(
      providers.map((provider, index) => [provider.id, index]),
    );
    // Account Pooler: active account first, then the next failover targets.
    const poolPrefix = `${ACCOUNT_POOL_PLUGIN_ID}:`;
    const routeRank = (provider: UsageProvider) =>
      provider.id.startsWith(poolPrefix)
        ? (poolAccountStates.get(provider.id.slice(poolPrefix.length))?.routeRank ??
          Number.MAX_SAFE_INTEGER)
        : 0;
    for (const machine of machines)
      machine.providers.sort(
        (a, b) =>
          (providerOrder.get(a.providerId) ?? Number.MAX_SAFE_INTEGER) -
            (providerOrder.get(b.providerId) ?? Number.MAX_SAFE_INTEGER) ||
          routeRank(a) - routeRank(b),
      );
    return { machines };
  };
  // ---- Usage Pace additions: hide providers, and a `bb usage-pace` CLI.
  const settings = bb.settings.define({
    hiddenProviders: {
      type: "string",
      label: "Hide these providers",
      description:
        "Comma-separated provider names or ids to leave out, e.g. Cursor, opencode",
      default: "",
    },
  });
  const hiddenSet = async (): Promise<Set<string>> => {
    try {
      const { hiddenProviders } = await settings.get();
      return new Set(
        String(hiddenProviders ?? "")
          .split(",")
          .map((value) => value.trim().toLowerCase())
          .filter(Boolean),
      );
    } catch {
      return new Set();
    }
  };
  const readVisibleUsage = async (
    request: UsageRequest,
  ): Promise<UsageSnapshot> => {
    const snapshot = await readUsage(request);
    const hidden = await hiddenSet();
    if (hidden.size === 0) return snapshot;
    return {
      machines: snapshot.machines.map((machine) => ({
        ...machine,
        providers: machine.providers.filter((provider) => {
          const id = provider.providerId.toLowerCase();
          return !(
            hidden.has(id) ||
            hidden.has(id.replace(/^acp-/u, "")) ||
            hidden.has(provider.displayName.toLowerCase())
          );
        }),
      })),
    };
  };
  bb.rpc.register(providerUsageRpcContract, { getUsage: readVisibleUsage });

  bb.cli.register(
    defineCli({
      name: "usage-pace",
      summary:
        "Show usage limits with time elapsed and pace for every account (incl. Account Pooler)",
      commands: {
        status: cliCommand({
          summary:
            "Print each limit's used %, elapsed time %, and whether it lasts until reset",
          options: {
            refresh: {
              type: "boolean",
              description: "Ask providers for fresh numbers instead of cached ones",
            },
            machine: {
              type: "string",
              description:
                'Only this group, e.g. "Account Pooler" or a machine name',
            },
            json: { type: "boolean", description: "Emit machine-readable JSON" },
          },
          async run(input) {
            // An empty providerIds list only inventories; list first, then
            // fetch usage for every provider found.
            const inventory = await readVisibleUsage({
              force: false,
              machineIds: null,
              providerIds: [],
              maxAgeMs: 5 * 60_000,
            });
            const snapshot = await readVisibleUsage({
              force: input.options.refresh === true,
              machineIds: null,
              providerIds: [
                ...new Set(
                  inventory.machines.flatMap((machine) =>
                    machine.providers.map((provider) => provider.providerId),
                  ),
                ),
              ],
              maxAgeMs: 5 * 60_000,
            });
            const now = Date.now();
            const wanted = input.options.machine?.toLowerCase();
            const machines = snapshot.machines.filter(
              (machine) =>
                machine.providers.length > 0 &&
                (!wanted || machine.displayName.toLowerCase() === wanted),
            );
            const paced = machines.map((machine) => ({
              machine: machine.displayName,
              accounts: machine.providers.map((provider) => ({
                provider: provider.displayName,
                account:
                  provider.usage?.status === "ok"
                    ? (provider.usage.accountEmail ?? provider.accountLabel)
                    : provider.accountLabel,
                plan:
                  provider.usage?.status === "ok" ? provider.usage.planLabel : null,
                status: provider.accountError ? "error" : provider.usage?.status ?? "unknown",
                accountError: provider.accountError ?? null,
                disabled: provider.disabled === true,
                observedAt: provider.observedAt ?? null,
                note: describeDisabled(provider, now),
                windows:
                  provider.usage?.status === "ok"
                    ? provider.usage.windows.map((window) => {
                        const siblings = provider.usage?.status === "ok" ? provider.usage.windows : [];
                        const pace = computePace({ ...window, kind: "custom" }, now, siblings.map((w) => ({ ...w, kind: "custom" })));
                        return { ...window, pace, summary: describePace({ ...window, kind: "custom" }, pace) };
                      })
                    : [],
              })),
            }));
            if (input.options.json) {
              return { exitCode: 0, stdout: JSON.stringify(paced, null, 2) + "\n" };
            }
            const lines: string[] = [];
            for (const machine of paced) {
              lines.push(machine.machine);
              for (const account of machine.accounts) {
                lines.push(
                  `  ${account.provider}  ${account.account ?? ""}${account.plan ? ` (${account.plan})` : ""}${account.disabled ? "  [disabled]" : ""}`,
                );
                if (account.accountError !== null)
                  lines.push(`    Error: ${account.accountError} · usage is last known`);
                if (account.note !== null) lines.push(`    ${account.note}`);
                if (account.status !== "ok" && account.windows.length === 0) {
                  lines.push(`    ${account.status}`);
                  continue;
                }
                for (const window of account.windows) {
                  const time =
                    window.pace.elapsedPercent === null
                      ? ""
                      : ` / ${Math.round(window.pace.elapsedPercent)}% time`;
                  const reset =
                    window.pace.remainingMs === null
                      ? ""
                      : `  resets in ${formatDuration(window.pace.remainingMs)}`;
                  lines.push(
                    `    ${window.label.padEnd(22)} ${Math.round(window.usedPercent)}% used${time}${reset}`,
                  );
                  for (const line of window.summary) lines.push(`      ${line}`);
                }
              }
              lines.push("");
            }
            return { exitCode: 0, stdout: lines.join("\n") };
          },
        }),
      },
    }),
  );
  const markDirty = () => {
    for (const value of measurements.values()) value.loadedAt = 0;
  };
  bb.events.on("thread.idle", markDirty);
  bb.events.on("thread.failed", markDirty);
}
