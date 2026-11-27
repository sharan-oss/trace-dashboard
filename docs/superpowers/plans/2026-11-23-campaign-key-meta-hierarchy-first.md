# Campaign Key: Meta's Hierarchy First — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Attribute each session and payment to its ad's real Meta campaign, so that Astro Arun Pandit's one live campaign stops splitting into 763 (sessions) and 88 (payments) campaign keys. No other client's numbers may change.

**Architecture:** Two migrations. The first adds a guard to the `metric_campaign_id_from_url` / `_from_params` extraction functions, rejecting `<digits>_…`-shaped values so the URL fallback skips them. The second flips `campaign_key` in `v_sessions_attributed` and `v_payments_attributed` to `coalesce(ads.meta_campaign_id, <URL campaign id>)`. Nothing writes to Trace's tables.

**Tech Stack:** Postgres (Supabase), applied through the Supabase MCP `apply_migration` (project `ggfkbcdegkpqrjmqjfyw`); Vitest live-DB tests via `tests/helpers/supabase.ts`.

**Spec:** `docs/superpowers/specs/2026-11-23-campaign-key-meta-hierarchy-first-design.md`

## Global Constraints

- Read-only against `sessions`, `payments`, `clients`, `products`, `events`: no writes, no backfill.
- Both views keep `security_invoker = true`. `CREATE OR REPLACE VIEW` without the `WITH` clause resets it, and a view without it is a tenant data leak.
- Column lists and column order of both views stay exactly as they are live, so dependent views and RPCs keep compiling.
- Ad set and ad keys are untouched. Only `campaign_key` and the campaign branch of `attribution_tier` change.
- Tests assert relationships, never absolute row counts (rows arrive mid-run).
- Astro Arun Pandit client id: `7b2c3954-48e0-43b4-b753-a165e75370ce`. Its real campaigns: `120246787295620187` (ABO) and `120246773813760187` (CBO).

## Review Focus

1. **A URL carrying a suffix-shaped `utm_id` *and* a clean `campaign_id`.** The clean one must win, whichever comes first in the URL. In jsonb, `utm_id` always sorts before `campaign_id` (jsonb orders keys by length first), so the params path hits this case every time. Pinned in Task 1.
2. **`security_invoker` silently dropped by the replace.** A client user would then see every tenant's rows. Pinned in Task 2 by a reloptions check and the existing client-scoped tests.
3. **Name-resolved rows (`ad_key_type = 'ad_name'`).** Their `campaign_key` must not change, since the name match is already scoped to the URL campaign, which equals `ads.meta_campaign_id` by construction. Covered by the Task 2 before/after comparison over Love School.
4. **Sessions with no resolvable ad (tier `adset`/`campaign`/`none`).** They keep the URL value, so an unguarded suffix value would still leak through. The guard in Task 1 nulls it. Pinned in Task 2: no `campaign_key` anywhere matches `^[0-9]{6,}_`.
5. **The test client's slug campaign `june-test-01`.** It must still extract (there is no numeric guard). This test already exists; keep it green.

---

### Task 1: Guard the campaign-id extraction against suffix-shaped values

**Files:**
- Create: `supabase/migrations/20261123090000_campaign_id_reject_suffix_shape.sql`
- Test: `tests/metric-helpers.test.ts` (append a `describe`)

**Interfaces:**
- Produces: `public.metric_campaign_id_from_url(url text) returns text` and `public.metric_campaign_id_from_params(params jsonb) returns text`, with the same signatures as today, now returning null for any value matching `^[0-9]{6,}_`, and moving on to the next matching key when one is rejected.

- [ ] **Step 1: Write the failing tests** — append to `tests/metric-helpers.test.ts`, using the file's existing `rpc()` helper:

```ts
describe("metric_campaign_id_* — rejects the adset-id-plus-suffix utm_id shape", () => {
  const SUFFIX = "120246787350440187_v2_s01_i97938884_af2";
  it("url: suffix-shaped utm_id alone yields null", async () => {
    expect(await rpc("metric_campaign_id_from_url", { url: `https://x.com/?utm_id=${SUFFIX}` })).toBeNull();
  });
  it("url: skips a suffix-shaped utm_id and takes a later clean campaign_id", async () => {
    expect(await rpc("metric_campaign_id_from_url", {
      url: `https://x.com/?utm_id=${SUFFIX}&campaign_id=120246787295620187`,
    })).toBe("120246787295620187");
  });
  it("params: suffix-shaped utm_id alone yields null", async () => {
    expect(await rpc("metric_campaign_id_from_params", { params: { utm_id: SUFFIX } })).toBeNull();
  });
  it("params: clean campaign_id wins over a suffix-shaped utm_id", async () => {
    expect(await rpc("metric_campaign_id_from_params", {
      params: { utm_id: SUFFIX, campaign_id: "120246787295620187" },
    })).toBe("120246787295620187");
  });
  it("still accepts a plain numeric id and the test client's slug", async () => {
    expect(await rpc("metric_campaign_id_from_url", { url: "https://x.com/?utm_id=120987654321" })).toBe("120987654321");
    expect(await rpc("metric_campaign_id_from_url", { url: "https://x.com/?utm_id=june-test-01" })).toBe("june-test-01");
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `npx vitest run tests/metric-helpers.test.ts -t "rejects the adset-id-plus-suffix"`
Expected: the four suffix cases FAIL (they currently return the suffix string). The fifth passes.

- [ ] **Step 3: Write the migration.** `create or replace function` for both functions, keeping each body as in `supabase/migrations/20260809140000_metric_helpers_adset_and_campaign.sql:38-62` but adding one predicate to the `where`: `and public.metric_normalize_key(<value>) !~ '^[0-9]{6,}_'` (`m[1]` for url, `e.value` for params). Comment why: an agency template (TeamPumpkin, 2026-11) put `<adset id>_v2_…` in `utm_id`, and it is never a campaign id. Re-state the existing `grant execute … to anon, authenticated` for both.

- [ ] **Step 4: Apply it** through the Supabase MCP `apply_migration`, name `campaign_id_reject_suffix_shape`, with the file's SQL.

- [ ] **Step 5: Run the tests to see them pass**

Run: `npx vitest run tests/metric-helpers.test.ts`
Expected: all PASS, including the pre-existing `metric_campaign_id_*` cases.

- [ ] **Step 6: Commit**

```bash
git add supabase/migrations/20261123090000_campaign_id_reject_suffix_shape.sql tests/metric-helpers.test.ts
git commit -m "fix(attribution): campaign-id extraction rejects adset-id-plus-suffix utm_id"
```

---

### Task 2: Views take the campaign from Meta's hierarchy first

**Files:**
- Create: `supabase/migrations/20261123090100_campaign_key_meta_hierarchy_first.sql`
- Test: `tests/v-sessions-attributed.test.ts`, `tests/v-payments-attributed.test.ts` (append a `describe` to each)
- Modify: `docs/STATUS.md` (one line under the Meta ads section)

**Interfaces:**
- Consumes: the guarded functions from Task 1.
- Produces: `v_sessions_attributed.campaign_key` and `v_payments_attributed.campaign_key` = `coalesce(a.meta_campaign_id, k.campaign_id_resolved)`. Same column names, types and order as live.

- [ ] **Step 1: Snapshot the before-state** for the zero-change check. Through the Supabase MCP `execute_sql`, for every client except Astro Arun Pandit, record `client_id, campaign_key, attribution_tier, count(*)` from `v_sessions_attributed`, plus the same from `v_payments_attributed where is_paid`. Save the output to the scratchpad as `before.json`.

- [ ] **Step 2: Write the failing tests**, one block per view file (`VIEW` is already defined in each). Use `adminClient()`:

```ts
describe(`${VIEW} — campaign_key follows Meta's hierarchy`, () => {
  const AAP = "7b2c3954-48e0-43b4-b753-a165e75370ce";
  it("every ad-tier Astro Arun Pandit row keys to its ad's real campaign", async () => {
    // select campaign_key, ad_key from VIEW where client_id = AAP and attribution_tier = 'ad'
    // (payments: also is_paid). Then read ads(meta_ad_id, meta_campaign_id) for those ad_keys.
    // expect(rows.length).toBeGreaterThan(0); for each row expect(row.campaign_key).toBe(adCampaign[row.ad_key])
  });
  it("no campaign_key anywhere carries the <digits>_ suffix shape", async () => {
    // count(*) where campaign_key ~ '^[0-9]{6,}_' — use .filter("campaign_key", "match", "^[0-9]{6,}_")
    // expect(count).toBe(0)
  });
});
```

- [ ] **Step 3: Run them to see them fail**

Run: `npx vitest run tests/v-sessions-attributed.test.ts tests/v-payments-attributed.test.ts -t "follows Meta's hierarchy"`
Expected: the first case FAILS in both files (the keys are suffix strings). The second already passes, because Task 1's guard reaches the URL path. It stays as a regression pin.

- [ ] **Step 4: Write the migration.** Base each view on its **live** definition (`select pg_get_viewdef('public.v_sessions_attributed'::regclass, true)`, and likewise for payments), not on an older migration file, because columns were added since. Change exactly two expressions per view, both in the outer select:
  - `COALESCE(k.campaign_id_resolved, a.meta_campaign_id) AS campaign_key` → `COALESCE(a.meta_campaign_id, k.campaign_id_resolved) AS campaign_key`
  - in `attribution_tier`, the `campaign` branch's `COALESCE(k.campaign_id_resolved, a.meta_campaign_id)` → the same flip.
  
  Write each as `create or replace view public.<name> with (security_invoker = true) as …`. Header comment: cite the spec and the evidence table (zero disagreements for Love School and Occultyogis).

- [ ] **Step 5: Apply it** through the Supabase MCP `apply_migration`, name `campaign_key_meta_hierarchy_first`.

- [ ] **Step 6: Verify security_invoker survived**

Run (MCP `execute_sql`): `select relname, reloptions from pg_class where relname in ('v_sessions_attributed','v_payments_attributed')`
Expected: both rows contain `security_invoker=true`.

- [ ] **Step 7: Zero-change check.** Re-run Step 1's query and compare it with `before.json`.
Expected: identical for every client other than Astro Arun Pandit. The only tolerated difference is rows that arrived between the two snapshots: new days only, never a changed count on an older `(campaign_key, tier)` that already existed. Any other difference means STOP: revert by re-applying the old definitions.

- [ ] **Step 8: Run the full suite**

Run: `npm test`
Expected: everything passes except the known pre-existing failure at `tests/v-sessions-attributed.test.ts:175` (truncated `ad_id` values `"1202"`/`""`). If you see many `AuthRetryableFetchError` failures, re-run once before believing them.

- [ ] **Step 9: Check the outcome on the data.** Through MCP: `select campaign_key, count(*) from v_sessions_attributed where client_id = '<AAP>' and attribution_tier = 'ad' group by 1`
Expected: only `120246787295620187` and/or `120246773813760187`. On the Ads page for Astro Arun Pandit, the range 2026-11-06 to 2026-11-22 shows two campaign rows, with spend ₹55,141.29 (ABO) and ₹3,852.52 (CBO).

- [ ] **Step 10: STATUS line + commit.** Add one line to `docs/STATUS.md` under the Meta ads section: the date, what changed (campaign from `ads` first, suffix guard), why (TeamPumpkin `utm_id`), and the spec path.

```bash
git add supabase/migrations/20261123090100_campaign_key_meta_hierarchy_first.sql tests/v-sessions-attributed.test.ts tests/v-payments-attributed.test.ts docs/STATUS.md docs/superpowers/specs/2026-11-23-campaign-key-meta-hierarchy-first-design.md docs/superpowers/plans/2026-11-23-campaign-key-meta-hierarchy-first.md
git commit -m "fix(attribution): campaign_key from Meta's hierarchy first, URL as fallback"
```
