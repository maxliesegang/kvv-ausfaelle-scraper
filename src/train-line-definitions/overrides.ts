/**
 * Curated train-number → line escape hatch, consulted at lookup time (see
 * `src/train-lines.ts`).
 *
 * The seeded GTFS lists are authoritative: a multi-line article reports a cancellation
 * under every mentioned line the number runs on, so through-running / reused numbers need
 * no entry here. This map exists only for the rare case where GTFS maps a number to NONE
 * of an article's mentioned lines (a feed gap or genuine KVV-vs-GTFS conflict that would
 * otherwise be a hard parse error). An entry forces that number onto the given line when
 * that line is mentioned by the article; unmentioned override lines are ignored.
 *
 * Overrides are **scoped to a single article** by its KVV `detailID` (e.g.
 * `Nettro_CMS_271521`). This is deliberate: a conflict is usually a one-off KVV typo in
 * that one notice, so forcing the number line-wide would misfile a *different* article
 * where the same number is correct in GTFS. An entry therefore only fires for the exact
 * article that needs it.
 *
 * Keep it empty when GTFS is complete. Keyed by Fahrplan year (train numbers are reassigned
 * between years), then by article id, then by train number → forced line.
 */
export const TRAIN_LINE_OVERRIDES: Readonly<
  Record<number, Readonly<Record<string, Readonly<Record<string, string>>>>>
> = {
  2026: {
    // S5/S51 AVG staffing cancellations, 2026-07-04. GTFS files these Söllingen–Wörth
    // Badepark runs under sibling short-workings (85758→S41, 85855→S42) or omits them
    // (85096), while every neighbouring Zugnummer in the same notice is S5. Scoped to this
    // article in case the numbers are genuinely S41/S42 in other runs.
    Nettro_CMS_271521: {
      '85758': 'S5',
      '85855': 'S5',
      '85096': 'S5',
    },
    // DB-Regio S6 runs in this staffing notice. GTFS reuses these numbers on unrelated
    // S4/S8/S41/S71/S81 services and has no matching S6 signature for the reported times.
    Nettro_CMS_272859: {
      '74351': 'S6',
      '74352': 'S6',
    },
    // AVG staffing notice for S1/S11 (Ettlingen Albgaubad–Hochstetten), 2026-07-27. The
    // KA Tullastraße–Ittersbach Rathaus run 40014 is an S12 in GTFS — S12 is the
    // reinforcement line on the S11 Ittersbach corridor, so KVV reports it under S11.
    Nettro_CMS_273364: {
      '40014': 'S11',
    },
    // Same S12-on-the-S11-corridor case as Nettro_CMS_273364, re-reported in the AVG
    // staffing notice for S1/S11 (Ettlingen Stadt–Hochstetten) of 2026-07-30.
    Nettro_CMS_273610: {
      '40014': 'S11',
    },
    // Same S12-on-the-S11-corridor case in the AVG staffing notice for S1/S11 of 2026-08-03.
    // The Ittersbach Rathaus–KA Tullastraße run 40015 is listed as S12 in GTFS, while KVV
    // reports it under the S11 corridor.
    Nettro_CMS_273841: {
      '40015': 'S11',
    },
    // AVG staffing notice for S5/S51 (Pforzheim Hbf–Wörth Badepark bzw. Germersheim),
    // 2026-07-29. GTFS knows the Germersheim–KA Marktplatz run 85481 only as an S52 — the
    // sibling short-working on the S51 Germersheim corridor, which the article never
    // mentions — while every neighbouring Germersheim run in the same notice (84892, 84896,
    // 84901, 84917) carries both S52 and S51 and resolves to S51.
    Nettro_CMS_273506: {
      '85481': 'S51',
    },
    // AVG staffing notice for S5/S51 (Söllingen–Germersheim), 2026-08-13. Same S52-on-the-
    // S51-Germersheim-corridor case as Nettro_CMS_273506: GTFS knows the Germersheim–KA
    // Marktplatz run 84885 only as an S52, while its outbound counterpart in the same
    // notice (84874, KA Albtalbahnhof–Germersheim) is an S51. GTFS has no 80702 at all;
    // it is the KA Marktplatz–Albtalbahnhof continuation of 84885 on the same corridor,
    // which the S5 (Söllingen–Wörth/Pforzheim) services never touch.
    Nettro_CMS_274370: {
      '84885': 'S51',
      '80702': 'S51',
    },
    // AVG staffing notice for S1/S11, 2026-08-17. Both Ittersbach–Tullastraße runs are
    // S12 reinforcements in GTFS, while KVV publishes them under the S11 corridor and never
    // mentions S12. Same source-scoped corridor rule as 40014/40015 above.
    Nettro_CMS_274705: {
      '40017': 'S11',
      '40016': 'S11',
    },
    // AVG staffing notice for S1/S11 (Neureut Kirchfeld–Bad Herrenalb/Ittersbach),
    // 2026-08-24. GTFS files the Rheinhafen–Neureut Kirchfeld run 44057 under route `E`
    // ("E-Wagen A-Plan"), a reinforcement working the seeder never records on an S-line, so
    // it maps to neither mentioned line. Its stop list (Rheinhafen 17:38 → Neureut
    // Kirchfeld 17:59) matches the notice exactly and it terminates six minutes before
    // 20058 leaves Neureut Kirchfeld for Ittersbach Rathaus in this same notice — it is the
    // positioning run that becomes that S11.
    Nettro_CMS_275034: {
      '44057': 'S11',
    },
    // AVG staffing notice for S51/S52 (Germersheim–KA Marktplatz), 2026-08-27. Same `E`
    // route gap: GTFS knows 80702 only as "E-Wagen B-Plan" (KA Marktplatz 08:39 → Karlsruhe
    // Albtalbahnhof 08:48, matching the notice). It is the depot continuation of 84885,
    // which GTFS calls S52 and which this notice does mention — unlike Nettro_CMS_274370,
    // where the same pair had to go to S51 because that notice named S5/S51 only.
    Nettro_CMS_275214: {
      '80702': 'S52',
    },
    // AVG staffing notice for S5/S51 (Wörth Badepark–Pforzheim Hbf), 2026-09-03. Same
    // S52-on-the-S51-Germersheim-corridor case as Nettro_CMS_273506: GTFS knows the
    // Germersheim–KA Marktplatz run 85483 only as an S52 — the sibling short-working the
    // notice never mentions — while it is listed under the notice's own `S51` heading next
    // to 84910, whose 16:37 Germersheim departure matches its GTFS signature.
    Nettro_CMS_275817: {
      '85483': 'S51',
    },
    // AVG staffing notice for S1/S11, 2026-09-17. Same S12-on-the-S11-corridor case as
    // Nettro_CMS_273364: GTFS files the KA Tullastraße–Ittersbach Rathaus run 40014 as an
    // S12 (the reinforcement line on the Ittersbach corridor), while KVV reports it under
    // the S11 corridor the notice names.
    Nettro_CMS_276704: {
      '40014': 'S11',
    },
    // AVG staffing notice for S1/S11 (Neureut Kirchfeld–Ettlingen Albgaubad), 2026-09-20.
    // Same `E` route gap as Nettro_CMS_275214: GTFS knows 47051 only on route "E-Wagen
    // A-Plan", which is neither mentioned line. The notice lists one continuous night
    // vehicle cycle — 47051 Rheinhafen 01:11 → Neureut Kirchfeld 01:32, then 56004 out of
    // Neureut Kirchfeld at 01:33, 56007, 56012 — and GTFS files all three continuations as
    // S1, so 47051 is that cycle's first leg.
    Nettro_CMS_276842: {
      '47051': 'S1',
    },
    // AVG staffing notice for S1/S11 (Bad Herrenalb–Hochstetten), 2026-09-25. Same
    // S12-on-the-S11-corridor case as Nettro_CMS_273841: GTFS files the Ittersbach
    // Rathaus–KA Tullastraße run 40015 as an S12, while KVV reports it under the S11 corridor
    // the notice names.
    Nettro_CMS_277170: {
      '40015': 'S11',
    },
    // AVG staffing notice for S5/S51/S52 (Germersheim–Wörth Badepark–Pforzheim Hbf), 2026-10-08.
    // Same `E` route gap as Nettro_CMS_275214: GTFS knows 80702 only as "E-Wagen B-Plan"
    // (KA Marktplatz 08:39 → Albtalbahnhof 08:48, matching the notice). It is the depot
    // continuation of 84885, which GTFS calls S52 and this notice also lists.
    Nettro_CMS_278308: {
      '80702': 'S52',
    },
    // AVG staffing notice for S5/S51 (Wörth Badepark–Pforzheim Hbf), 2026-10-09. GTFS has no
    // 81851. The row (Wörth Badepark 22:04 → Söllingen Bf 23:06) mirrors 84851, which GTFS
    // files as an S5 at Wörth Badepark 22:05 → Söllingen Bf 23:06 and which follows 84860 in
    // the same evening cycle, so it is the S5 run under a deviating Zugnummer.
    Nettro_CMS_278427: {
      '81851': 'S5',
    },
    // AVG staffing notice for S5/S51/S52/S6 (Bad Wildbad Kurpark–Wörth Badepark), 2026-10-10.
    // GTFS has no 80705. It is the KA Albtalbahnhof → Karlsruhe Marktplatz depot continuation
    // (01:19 → 01:27) of 84859, the S5 run listed just above it that ends at Albtalbahnhof at
    // 00:21 — the same positioning-run pattern as 80702 after 84885.
    Nettro_CMS_278475: {
      '80705': 'S5',
    },
    // AVG staffing notice for S1/S11 (Hochstetten–Ittersbach Rathaus), 2026-10-16. GTFS has no
    // 33058. Its row (Ettlingen Albgaubad 20:32 → Bad Herrenalb 20:53) matches only S1 runs in
    // GTFS (30058/36032/37044, Albgaubad 20:32 → Bad Herrenalb 20:53), and the same vehicle
    // turns at Bad Herrenalb into 30061 (21:03), the S1 run listed just below it.
    Nettro_CMS_278824: {
      '33058': 'S1',
    },
    // AVG staffing notice for S1/S11 (Hochstetten–Ittersbach Rathaus), 2026-11-25. Same
    // S12-on-the-S11-corridor case as Nettro_CMS_274705: GTFS files the KA Tullastraße–Ittersbach
    // Rathaus run 40016 only as an S12, while KVV reports it under the S11 corridor and never
    // mentions S12.
    Nettro_CMS_281372: {
      '40016': 'S11',
    },
    // AVG staffing notice for S5/S51 (Wörth Badepark–Pforzheim Hbf), 2026-12-07. Same case
    // as 85758 in Nettro_CMS_271521: GTFS files the Söllingen Bf–Rheinbergstraße run 85746
    // only as an S41, a line the notice never mentions, while the row runs the S5
    // Söllingen–Wörth corridor and every neighbouring run in the notice is S5/S51.
    Nettro_CMS_282286: {
      '85746': 'S5',
    },
    // DB construction notice for S8/S81 (Forbach–Freudenstadt), 2026-10-29. KVV numbers the
    // Murgtal runs 85946/85948/85949/85951, which GTFS uses only for unrelated S5
    // Pforzheim–KA Albtalbahnhof runs. Every GTFS run at the reported times is an S8 (e.g.
    // 85634 Freudenstadt Hbf 09:53 → Forbach 10:39, 85623 Forbach 09:17 → Freudenstadt Hbf
    // 10:07); none is an S81. GTFS has no 85788; its row (Freudenstadt Hbf 10:06 → Freudenstadt
    // Stadt 10:20) is the outbound leg of the shuttle that returns as 85627 at 10:32, and every
    // Hbf–Stadt shuttle in GTFS is an S8.
    Nettro_CMS_279494: {
      '85946': 'S8',
      '85948': 'S8',
      '85949': 'S8',
      '85951': 'S8',
      '85788': 'S8',
    },
  },
  2027: {
    // AVG staffing notice for S5/S51 (Pforzheim Hbf–Germersheim), 2026-12-17. Same
    // S52-on-the-S51-Germersheim-corridor case as Nettro_CMS_273506 (2026): GTFS knows the
    // Germersheim–KA Marktplatz run 84879 only as an S52, a line the notice never mentions,
    // while KVV lists it under the notice's own `S51` heading and its odd-numbered
    // neighbours 84877/84883 are S51 runs.
    Nettro_CMS_283073: {
      '84879': 'S51',
    },
  },
};
