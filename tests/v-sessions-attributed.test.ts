import { describe, expect, it } from "vitest";
import {
  adminClient,
  clientClient,
  countRows,
  expectStableEqualCounts,
} from "./helpers/supabase";

const VIEW = "v_sessions_attributed";

describe(`${VIEW} — shape`, () => {
  it("returns exactly one row per session, adding and dropping none", async () => {
    await expectStableEqualCounts(await adminClient(), VIEW, "sessions");
  });

  it("exposes every base sessions column alongside the derived ones", async () => {
    const admin = await adminClient();
    const [viewRow, tableRow] = await Promise.all([
      admin.from(VIEW).select("*").limit(1).single(),
      admin.from("sessions").select("*").limit(1).single(),
    ]);
    if (viewRow.error) throw new Error(viewRow.error.message);
    if (tableRow.error) throw new Error(tableRow.error.message);
    for (const column of Object.keys(tableRow.data)) {
      expect(Object.keys(viewRow.data)).toContain(column);
    }
  });

  it("sets day_ist on every row", async () => {
    const admin = await adminClient();
    const { count, error } = await admin
      .from(VIEW)
      .select("*", { count: "exact", head: true })
      .is("day_ist", null);
    if (error) throw new Error(error.message);
    expect(count).toBe(0);
  });

  it("leaves no utm_source_clean carrying the leaked prefix", async () => {
    const admin = await adminClient();
    const { data, error } = await admin
      .from(VIEW)
      .select("utm_source_clean")
      .not("utm_source_clean", "is", null)
      .limit(5000);
    if (error) throw new Error(error.message);
    expect(data!.length).toBeGreaterThan(0);
    for (const row of data!) {
      expect(row.utm_source_clean.startsWith("utm_source=")).toBe(false);
    }
  });
});

describe(`${VIEW} — key resolution`, () => {
  it("classifies every row as ad_id, ad_name or none, with the key agreeing", async () => {
    const admin = await adminClient();
    const { data, error } = await admin.from(VIEW).select("ad_key, ad_key_type").limit(3000);
    if (error) throw new Error(error.message);
    expect(data!.length).toBeGreaterThan(0);
    for (const row of data!) {
      expect(["ad_id", "ad_name", "none"]).toContain(row.ad_key_type);
      if (row.ad_key_type === "none") expect(row.ad_key).toBeNull();
      else expect(row.ad_key).not.toBeNull();
    }
  });

  it("emits only numeric identifiers when ad_key_type is ad_id", async () => {
    const admin = await adminClient();
    const { data, error } = await admin
      .from(VIEW)
      .select("ad_key")
      .eq("ad_key_type", "ad_id")
      .limit(1000);
    if (error) throw new Error(error.message);
    expect(data!.length).toBeGreaterThan(0);
    for (const row of data!) expect(row.ad_key).toMatch(/^[0-9]{6,}$/);
  });

  it("prefers a VALID stored id over extraction; garbage stored ids are guarded out", async () => {
    // Trace's capture stores raw URL params, and clicks on unexpanded URL
    // templates deliver literal '{{ad.id}}' macros (live rows since
    // 2026-08-09, '_removed_' too). The 20260813091000 guard passes stored
    // ids through metric_normalize_ad_id, so a well-formed stored id must
    // still win, while a malformed one must never surface as the ad_key.
    const admin = await adminClient();
    const { data, error } = await admin
      .from(VIEW)
      .select("ad_id, ad_key, ad_key_type")
      .not("ad_id", "is", null)
      .limit(2000);
    if (error) throw new Error(error.message);
    expect(data!.length).toBeGreaterThan(0);
    const valid = data!.filter((r) => /^[0-9]{6,}$/.test(r.ad_id));
    expect(valid.length).toBeGreaterThan(0); // the backfill guarantees these exist
    for (const row of valid) {
      expect(row.ad_key).toBe(row.ad_id);
      expect(row.ad_key_type).toBe("ad_id");
    }
    for (const row of data!.filter((r) => !/^[0-9]{6,}$/.test(r.ad_id))) {
      expect(row.ad_key).not.toBe(row.ad_id);
    }
  });

  it("resolves ad keys by extraction for a client with no stored ids", async () => {
    // Occultyogis Vastu: zero stored ids, but ~2,000 extractable ad ids. This
    // is the regression that would break a design reading only stored columns.
    // Their `ads` rows arrived with the 2026-08-17 sync, which is precisely why
    // the filter here is on a null stored id rather than on the client.
    const admin = await adminClient();
    const { data, error } = await admin
      .from(VIEW)
      .select("client_id, ad_key, ad_key_type, ad_name")
      .is("ad_id", null)
      .eq("ad_key_type", "ad_id")
      .limit(2000);
    if (error) throw new Error(error.message);
    expect(data!.length).toBeGreaterThan(0);
    for (const row of data!) expect(row.ad_key).toMatch(/^[0-9]{6,}$/);
  });

  it("never resolves an ad name that is ambiguous within its campaign", async () => {
    const admin = await adminClient();
    // Paged: PostgREST caps an un-ranged select at 1000 rows, and `ads` passed
    // that long ago (3,700+ after the 2026-08-17 Occultyogis sync). Truncation
    // here does not fail the test — it silently shrinks the set of ambiguous
    // names it knows about, so the assertion below quietly stops checking most
    // of them. Same bug class as the Slice C insight-row orphaning.
    const ads: { client_id: string; meta_campaign_id: string; ad_name: string; meta_ad_id: string }[] = [];
    const PAGE = 1000;
    for (let from = 0; ; from += PAGE) {
      const { data: page, error: adsError } = await admin
        .from("ads")
        .select("client_id, meta_campaign_id, ad_name, meta_ad_id")
        .order("meta_ad_id")
        .range(from, from + PAGE - 1);
      if (adsError) throw new Error(adsError.message);
      ads.push(...((page ?? []) as typeof ads));
      if (!page || page.length < PAGE) break;
    }

    const counts = new Map<string, Set<string>>();
    for (const ad of ads) {
      const key = `${ad.client_id}|${ad.meta_campaign_id}|${ad.ad_name}`;
      if (!counts.has(key)) counts.set(key, new Set());
      counts.get(key)!.add(ad.meta_ad_id);
    }
    const ambiguous = [...counts.entries()].filter(([, ids]) => ids.size > 1);
    expect(ambiguous.length).toBeGreaterThan(0); // the fixture this test needs exists

    const { data: named, error } = await admin
      .from(VIEW)
      .select("client_id, campaign_key, utm_content, ad_key")
      .eq("ad_key_type", "ad_name")
      .limit(3000);
    if (error) throw new Error(error.message);
    const ambiguousKeys = new Set(ambiguous.map(([key]) => key));
    for (const row of named!) {
      expect(ambiguousKeys.has(`${row.client_id}|${row.campaign_key}|${row.utm_content}`)).toBe(
        false
      );
    }
  });

  it("only ever name-matches a row that resolved no id", async () => {
    const admin = await adminClient();
    const { data, error } = await admin
      .from(VIEW)
      .select("ad_id, ad_key_type")
      .eq("ad_key_type", "ad_name")
      .limit(2000);
    if (error) throw new Error(error.message);
    // Without this, the assertion below is vacuously true the moment name
    // matching stops resolving any row at all.
    expect(data!.length).toBeGreaterThan(0);
    for (const row of data!) expect(row.ad_id).toBeNull();
  });
});

describe(`${VIEW} — three-tier attribution`, () => {
  it("assigns the most specific tier that resolved", async () => {
    const admin = await adminClient();
    const { data, error } = await admin
      .from(VIEW)
      .select("ad_key, adset_key, campaign_key, attribution_tier")
      .limit(3000);
    if (error) throw new Error(error.message);
    expect(data!.length).toBeGreaterThan(0);
    for (const row of data!) {
      const expected =
        row.ad_key !== null
          ? "ad"
          : row.adset_key !== null
            ? "adset"
            : row.campaign_key !== null
              ? "campaign"
              : "none";
      expect(row.attribution_tier).toBe(expected);
    }
  });

  it("resolves all three tiers for at least some rows", async () => {
    const admin = await adminClient();
    for (const tier of ["ad", "adset", "campaign"]) {
      const { count, error } = await admin
        .from(VIEW)
        .select("*", { count: "exact", head: true })
        .eq("attribution_tier", tier);
      if (error) throw new Error(error.message);
      expect(count, `expected at least one row at tier ${tier}`).toBeGreaterThan(0);
    }
  });

  it("fills the hierarchy from ads whenever the ad resolved to a seeded ad", async () => {
    const admin = await adminClient();
    const { data, error } = await admin
      .from(VIEW)
      .select("ad_key, adset_key, campaign_key, ad_name, campaign_name")
      .not("ad_name", "is", null)
      .limit(1000);
    if (error) throw new Error(error.message);
    expect(data!.length).toBeGreaterThan(0);
    for (const row of data!) {
      expect(row.adset_key).not.toBeNull();
      expect(row.campaign_key).not.toBeNull();
      expect(row.campaign_name).not.toBeNull();
    }
  });
});

describe(`${VIEW} — RLS (AC-6)`, () => {
  it("scopes the client identity strictly below admin", async () => {
    const [admin, client] = await Promise.all([adminClient(), clientClient()]);
    const [adminCount, clientCount] = await Promise.all([
      countRows(admin, VIEW),
      countRows(client, VIEW),
    ]);
    expect(clientCount).toBeGreaterThan(0);
    expect(clientCount).toBeLessThan(adminCount);
  });

  it("returns exactly one client_id to the client identity", async () => {
    const client = await clientClient();
    const { data, error } = await client.from(VIEW).select("client_id").limit(3000);
    if (error) throw new Error(error.message);
    expect(new Set(data!.map((r) => r.client_id)).size).toBe(1);
  });
});

// Spec: docs/superpowers/specs/2026-11-23-campaign-key-meta-hierarchy-first-design.md
// TeamPumpkin's utm_id carried <adset id>_v2_…, so a URL-first campaign_key
// split Astro Arun Pandit's one campaign into hundreds. Meta's own hierarchy
// (ads.meta_campaign_id) must win whenever the ad resolves.
describe(`${VIEW} — campaign_key follows Meta's hierarchy`, () => {
  const AAP = "7b2c3954-48e0-43b4-b753-a165e75370ce";

  it("every ad-tier Astro Arun Pandit row keys to its ad's real campaign", async () => {
    const admin = await adminClient();
    const { data: ads, error } = await admin
      .from("ads")
      .select("meta_ad_id, meta_campaign_id")
      .eq("client_id", AAP);
    if (error) throw new Error(error.message);
    const adsByCampaign = new Map<string, string[]>();
    for (const ad of ads!) {
      const list = adsByCampaign.get(ad.meta_campaign_id) ?? [];
      list.push(ad.meta_ad_id);
      adsByCampaign.set(ad.meta_campaign_id, list);
    }
    expect(adsByCampaign.size).toBeGreaterThan(0);

    // Head counts only. Fetching the rows page by page recomputes the view on
    // every page, so its cost grows with the square of the client's rows and
    // would outlast the test timeout within weeks of live traffic.
    let compared = 0;
    for (const [campaign, adIds] of adsByCampaign) {
      for (let i = 0; i < adIds.length; i += 100) {
        const scoped = () =>
          admin
            .from(VIEW)
            .select("*", { count: "exact", head: true })
            .eq("client_id", AAP)
            .eq("attribution_tier", "ad")
            .in("ad_key", adIds.slice(i, i + 100));
        const [all, wrong] = await Promise.all([
          scoped(),
          scoped().or(`campaign_key.is.null,campaign_key.neq.${campaign}`),
        ]);
        if (all.error) throw new Error(all.error.message);
        if (wrong.error) throw new Error(wrong.error.message);
        compared += all.count ?? 0;
        expect(wrong.count, `rows of campaign ${campaign} keyed elsewhere`).toBe(0);
      }
    }
    // A floor, so an empty ads read or an all-unattributed client cannot pass.
    expect(compared).toBeGreaterThan(0);
  });

  it("no Astro Arun Pandit campaign_key carries the <digits>_ suffix shape", async () => {
    const admin = await adminClient();
    const { count, error } = await admin
      .from(VIEW)
      .select("*", { count: "exact", head: true })
      .eq("client_id", AAP)
      .filter("campaign_key", "match", "^[0-9]{6,}_");
    if (error) throw new Error(error.message);
    expect(count).toBe(0);
  });
});
