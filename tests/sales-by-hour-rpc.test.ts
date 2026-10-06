import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { describe, expect, it } from "vitest";
import { presetState, type RangeState } from "@/lib/range";
import { adminClient, clientClient } from "./helpers/supabase";
import { getClients, getOverviewKpis } from "@/lib/queries/overview";
import { getSalesByHour } from "@/lib/queries/hourly";

/**
 * Live tests for public.sales_by_hour (migration 20261006090000) through the
 * app's own wrapper. Read-only. Relationships, never absolute counts: rows
 * arrive while the suite runs, so reconciliations retry a few times.
 */

function anonClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!
  );
}

async function attemptStable(check: () => Promise<void>, attempts = 3) {
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      await check();
      return;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError;
}

async function loveSchoolId(admin: SupabaseClient): Promise<string> {
  const ls = (await getClients(admin)).find((c) => c.name === "Love School");
  if (!ls) throw new Error("Love School client not found");
  return ls.id;
}

async function pageAll<T>(
  fetchPage: (from: number, to: number) => Promise<T[]>,
  pageSize = 1000
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += pageSize) {
    const page = await fetchPage(from, from + pageSize - 1);
    all.push(...page);
    if (page.length < pageSize) return all;
  }
}

/** IST hour of an ISO timestamp, computed independently of Postgres. */
function istHour(iso: string): number {
  return new Date(Date.parse(iso) + 5.5 * 3600_000).getUTCHours();
}

const custom = (from: string, to: string): RangeState => ({
  l1: { kind: "custom", from, to },
  l2: null,
});

const WINDOWS: Array<[string, RangeState]> = [
  ["7d", presetState("7d")],
  ["30d", presetState("30d")],
  ["all", presetState("all")],
  ["custom Aug 2026", custom("2026-08-01", "2026-08-31")],
];

describe("sales_by_hour — shape", () => {
  it.each(WINDOWS)("returns exactly 24 ordered, non-negative rows (%s)", async (_label, state) => {
    const admin = await adminClient();
    const rows = await getSalesByHour(admin, await loveSchoolId(admin), state);
    expect(rows.map((r) => r.hour_ist)).toEqual(Array.from({ length: 24 }, (_, h) => h));
    for (const r of rows) {
      expect(r.visits).toBeGreaterThanOrEqual(0);
      expect(r.sales).toBeGreaterThanOrEqual(0);
    }
  });

  it("returns 24 zero rows for a window with no data", async () => {
    // Catches: an inner join that returns 0 rows instead of 24 zeros, which
    // would leave the card with nothing to draw its empty state from.
    const admin = await adminClient();
    const rows = await getSalesByHour(admin, await loveSchoolId(admin), custom("2020-01-01", "2020-01-02"));
    expect(rows).toHaveLength(24);
    expect(rows.every((r) => r.visits === 0 && r.sales === 0)).toBe(true);
  });
});

describe("sales_by_hour — reconciles with the Overview tiles", () => {
  it.each(WINDOWS)("sums to l1_paid_count and sessions_count (%s)", async (_label, state) => {
    // Catches: any drift between this function's filters and overview_kpis',
    // including the sessions-table shortcut no longer matching the view.
    const admin = await adminClient();
    const ls = await loveSchoolId(admin);
    await attemptStable(async () => {
      const [rows, kpis] = await Promise.all([
        getSalesByHour(admin, ls, state),
        getOverviewKpis(admin, ls, state),
      ]);
      expect(rows.reduce((s, r) => s + r.sales, 0)).toBe(kpis.l1_paid_count);
      expect(rows.reduce((s, r) => s + r.visits, 0)).toBe(kpis.sessions_count);
    });
  });

  it("ignores Overview's L2 window — L1 only", async () => {
    const admin = await adminClient();
    const ls = await loveSchoolId(admin);
    const base = custom("2026-08-01", "2026-08-31");
    const split: RangeState = { ...base, l2: { from: "2026-09-01", to: "2026-09-30" } };
    await attemptStable(async () => {
      const [a, b] = await Promise.all([
        getSalesByHour(admin, ls, base),
        getSalesByHour(admin, ls, split),
      ]);
      expect(b).toEqual(a);
    });
  });
});

describe("sales_by_hour — IST hour bucketing", () => {
  it("buckets each paid sale by the IST hour of coalesce(paid_at, created_at)", async () => {
    // Catches: bucketing in UTC (everything shifted 5h30m), bucketing by
    // created_at alone, or a timestamp other than the one day_ist uses —
    // which would put a 23:59 IST payment on a different day than the
    // daily chart. Oracle computed in JS from raw rows.
    const admin = await adminClient();
    const ls = await loveSchoolId(admin);
    await attemptStable(async () => {
      const rows = await getSalesByHour(admin, ls, custom("2026-08-01", "2026-08-31"));
      const paid = await pageAll(async (from, to) => {
        const { data, error } = await admin
          .from("v_payments_attributed")
          .select("paid_at, created_at")
          .eq("client_id", ls)
          .eq("is_paid", true)
          .gte("day_ist", "2026-08-01")
          .lte("day_ist", "2026-08-31")
          .range(from, to);
        if (error) throw new Error(error.message);
        return data ?? [];
      });
      const oracle = Array<number>(24).fill(0);
      for (const p of paid) oracle[istHour(p.paid_at ?? p.created_at)]++;
      expect(rows.map((r) => r.sales)).toEqual(oracle);
    });
  });

  it("buckets each visit by the IST hour its session started", async () => {
    const admin = await adminClient();
    const ls = await loveSchoolId(admin);
    await attemptStable(async () => {
      const rows = await getSalesByHour(admin, ls, custom("2026-08-10", "2026-08-12"));
      const sessions = await pageAll(async (from, to) => {
        const { data, error } = await admin
          .from("v_sessions_attributed")
          .select("created_at")
          .eq("client_id", ls)
          .gte("day_ist", "2026-08-10")
          .lte("day_ist", "2026-08-12")
          .range(from, to);
        if (error) throw new Error(error.message);
        return data ?? [];
      });
      const oracle = Array<number>(24).fill(0);
      for (const s of sessions) oracle[istHour(s.created_at)]++;
      expect(rows.map((r) => r.visits)).toEqual(oracle);
    });
  });
});

describe("sales_by_hour — tenancy and grants", () => {
  it("returns 24 zero rows to a client identity asking about another tenant", async () => {
    // Catches: the function being created security definer — a cross-tenant leak.
    const [admin, client] = await Promise.all([adminClient(), clientClient()]);
    const { data: own, error } = await client.from("clients").select("id");
    if (error) throw new Error(error.message);
    const ownIds = new Set((own ?? []).map((r) => r.id));
    // The test client user is Love School, so the other tenant is pinned to
    // Occultyogis: it has real data, so the admin half proves non-zero.
    const other = (await getClients(admin)).find((c) => c.name === "Occultyogis Vastu");
    if (!other) throw new Error("Occultyogis client not found");
    expect(ownIds.has(other.id)).toBe(false);

    const asClient = await getSalesByHour(client, other.id, presetState("all"));
    expect(asClient).toHaveLength(24);
    expect(asClient.every((r) => r.visits === 0 && r.sales === 0)).toBe(true);

    const asAdmin = await getSalesByHour(admin, other.id, presetState("all"));
    expect(asAdmin.some((r) => r.visits > 0 || r.sales > 0)).toBe(true);
  });

  it("denies the anon role", async () => {
    const { error } = await anonClient().rpc("sales_by_hour", {
      p_client_id: "00000000-0000-0000-0000-000000000000",
      p_days: null,
    });
    expect(error).not.toBeNull();
  });
});
