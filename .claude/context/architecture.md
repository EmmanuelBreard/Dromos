# Architecture Reference

> Updated 2026-12-28. Target architecture for the HealthKit and Coach rollout.

## App structure

The app target uses `PBXFileSystemSynchronizedRootGroup` for `Dromos/Dromos`. New Swift files under that root are target members automatically. `DromosTests` is a separate folder. The checked-in project has no XCTest target.

| Area | Responsibility |
|---|---|
| App | DromosApp creates HealthKitService at launch. RootView owns authentication. MainTabView shares PlanService, ProfileService, ChatService and HealthKitService's ActivityRepository. |
| Core/Models | User, TrainingPlan, PlanWeek, PlanSession, WorkoutActivity, WorkoutLap, SessionCompletionStatus, ChatMessage, PlanProposal and workout templates |
| Core/Services | Main-actor observable services, the shared Supabase client, HealthKit sync and workout library |
| Features/Onboarding | ConnectHealthView and OnboardingFlowView. Legacy question screens have no route. |
| Features/Home and Calendar | Day cards, schedule, completion, weekly totals, workout routes, laps, actual metrics and manual reordering |
| Features/Chat | Streaming chat, intake, proposal cards and explicit plan actions |
| Features/Profile and Tools | Profile editing, Health access, account management and pace calculator |

## Shared Materializer (DRO-215 Phase 1 + DRO-298 Phase 2)

**File:** `supabase/functions/_shared/materialize-structure.ts`

Pure TypeScript function `materialize(template: WorkoutTemplate) -> SessionStructure` with no runtime dependencies. Importable by:
- Edge Functions (`generate-plan/index.ts`)
- Deno CLI scripts (backfill script at `scripts/backfill-session-structure.ts`)

**Key transforms:**
- `mas_pct` (legacy) → `vma_pct` (canonical) silently at materialisation time
- `duration_minutes` XOR `distance_meters`: when both are present, duration wins
- Swim `pace` tags → `rpe` target (slow/easy→3, medium→6, quick/threshold→7, fast→8, very_quick→9)
- `cadence_rpm` and `cue` preserved verbatim
- `duration_seconds` converted to `duration_minutes` (ceiling)
- Nested repeat segments processed recursively (unlimited depth)

**Supported intensity source field families (Phase 2 additions):**
- `ftp_pct` — single value: `{ type: "ftp_pct", value }` / range form (`ftp_pct_min` + `ftp_pct_max`): `{ type: "ftp_pct", min, max }`
- `vma_pct` / `mas_pct` (legacy alias) — single value only
- `css_pct` — single value only
- `rpe` — single value only
- `hr_zone` — single value (clamped 1-5, rounds to integer)
- `hr_pct_max` — single value: `{ type: "hr_pct_max", value }` / range form (`hr_pct_max_min` + `hr_pct_max_max`): `{ type: "hr_pct_max", min, max }`
- `power_watts` — single value: `{ type: "power_watts", value }` / range form (`power_watts_min` + `power_watts_max`): `{ type: "power_watts", min, max }`
- `pace_per_km` — string passthrough e.g. `"4:15"`
- `pace_per_100m` — string passthrough e.g. `"1:50"`

**Priority order in `resolveTarget()`** (first match wins):
1. `ftp_pct_min` + `ftp_pct_max` (range) → `ftp_pct`
2. `ftp_pct` (single) → `ftp_pct`
3. `vma_pct` / `mas_pct` → `vma_pct`
4. `css_pct`
5. `rpe`
6. `hr_zone`
7. `hr_pct_max_min` + `hr_pct_max_max` (range) → `hr_pct_max`
8. `hr_pct_max` (single) → `hr_pct_max`
9. `power_watts_min` + `power_watts_max` (range) → `power_watts`
10. `power_watts` (single) → `power_watts`
11. `pace_per_km`
12. `pace_per_100m`
13. swim `pace` tag → `rpe`

**IMPORTANT — unpaired min/max fields silently drop:**
Range forms require BOTH `_min` AND `_max` to be set. If only one is present, the range branch is skipped and the materializer falls through to the next field. If no other intensity field is present, `target` is `undefined`. This is pinned by negative tests in the test suite.

**Tests:** `supabase/functions/_shared/__tests__/materialize-structure.test.ts` (42 tests, Deno test runner)

```
```

---

## Navigation and state

AuthView leads to a skippable Apple Health connection, then MainTabView regardless of plan status. Onboarding saves the device timezone and completion flag. Users without an active plan open Coach. Existing athletes with an active plan open Home. Calendar and Home re-selection reset the visible week or day. Profile offers Health access and links to Settings.

Services are injected as observed objects. Views own local state and use Swift concurrency. SupabaseClientProvider configures snake case conversion. The authenticated client manages profile reads, Health sync and the reorder RPC. Edge Functions validate the JWT with auth.getUser before using the service role.

## Workouts and completion

HealthKitService requests read-only access. A workout observer with immediate background delivery and a foreground refresh share one incremental sync. On first connection the lower bound is 90 days ago. The app persists that bound and a securely archived HKQueryAnchor per account in UserDefaults. The HealthKit change log is the retry queue. Each page advances only after successful uploads and deletions. When a locked phone blocks a read, the app retries when protected data becomes available or on the next foreground refresh. An empty result can mean denied access or no workouts.

Workouts include optional route, power, heart rate, cadence, energy and distance. Lap or segment markers bound individual splits. ActivityRepository calls sync_health_workout under RLS. Two recordings from different applications of the same type with starts and ends within a minute are treated as copies. Apple Watch takes priority, then earlier start, creation time and external ID. Deletions can reveal the next copy.

SessionMatcher reserves persisted matches, then matches run, bike and swim by local day and closest duration. Every unmatched sport appears as unscheduled. Weekly progress includes unscheduled triathlon workouts. PlanService requests feedback for newly completed sessions and refreshes the active plan. Calendar and Home observe plan and workout revisions.

## Coach conversation and actions

ChatService reads messages and linked cards, then streams text over authenticated URLSession. A first conversation without a plan starts after the initial Health sync. The Coach uses 90 days of workout summaries and asks about missing goals, availability and constraints. Without history it also asks about current volume. Intake updates are validated separately from proposals. Injuries stay in the conversation.

The model returns strict JSON. The server extracts only reply text into the SSE stream. A validated card arrives as a final proposal event after the database transaction commits. Interrupted streams without the completion marker roll back the optimistic message. Invalid proposals produce a text explanation. User IDs, quotas, activity sources, dates, ownership and template validation are enforced on the server.

PlanProposalCard shows before and after details. Apply and Undo refresh the shared plan, Dismiss leaves it unchanged. Undo expires after five minutes. Status and version conflicts return HTTP 409. Manual reorders invalidate older proposals.

## Workout Library

**WorkoutLibraryService** (`WorkoutLibraryService.swift`):
- Singleton service loading bundled `workout-library.json`
- O(1) template lookup by `templateId`
- `swimDistance(for:)` — Recursive distance calculation for swim templates
- `flattenedSegments(for:sport:ftp:vma:css:maxHr:)` — Returns `[FlatSegment]` for graph rendering (expands repeats); accepts `maxHr:` to populate `hrPctMaxForColor` on HR-targeted segments (DRO-297)
- `stepSummaries(for:sport:ftp:vma:css:maxHr:)` — Returns `[StepSummary]` for text display (collapses repeats); accepts `maxHr:` for HR-zone display string formatting (DRO-297)
- Library JSON now has 5 top-level arrays: `swim`, `bike`, `run`, `race`, `strength` — `strength` was re-added as a placeholder in DRO-298 (`STRENGTH_NOTES_ONLY` with empty segments). Strength sessions render via notes-only path (DRO-297); full sets×reps strength UI is deferred to a follow-up.

**FlatSegment** (`WorkoutTemplate.swift`):
- Identifiable struct for graph rendering
- Fields: `label`, `durationMinutes`, `intensityPct`, `distanceMeters`, `pace`, `isRecovery`, `tooltipMetric`, `hrPctMaxForColor`
- `hrPctMaxForColor: Double?` — Set when segment target is `hr_pct_max` or `hr_zone` (converted to zone midpoint %); graph/shape components use `Color.intensity(forHRPctMax:)` instead of FTP/VMA path when non-nil (DRO-297)
- Used by `WorkoutGraphView` and `WorkoutShape` for intensity bar chart visualization

**StepSummary** (`WorkoutTemplate.swift`):
- Identifiable struct for step-by-step text display
- Fields: `text`, `intensityPct`, `isRepeatBlock`
- Used by `WorkoutStepsView` for workout detail cards with intensity dots

---

## Phase 2-3: Workout Visualization Components

**IntensityColorHelper** (`IntensityColorHelper.swift`):
- Color extension: `Color.intensity(for:isRecovery:)`
- Maps intensity percentage (50-120) to HSL gradient (green→yellow→orange→red)
- Used consistently across step dots and graph bars for visual coherence
- Recovery segments always shown in green
- **DRO-297 addition:** `Color.intensity(forHRPctMax:isRecovery:)` — HR-specific variant that linearly maps 60–95% HRmax onto the same 120°→0° hue sweep (60%→green, 78%→yellow, 95%→red). Called by `WorkoutShape` and `WorkoutGraphView` when `FlatSegment.hrPctMaxForColor` is non-nil.

**WorkoutStepsView** (`WorkoutStepsView.swift`):
- Compact vertical list of workout steps
- Each step: colored intensity dot + formatted text (sport-specific metrics)
- Examples: "15' warmup - 120 W", "3× (6' work - 260 W + 4' recovery)"

**WorkoutGraphView** (`WorkoutGraphView.swift`):
- Interactive horizontal bar chart with GeometryReader + ZStack
- Bar width = proportional to segment duration
- Bar height = normalized intensity (30%-100% of graph height)
- Bar color = intensity-based gradient (via `Color.intensity(for:isRecovery:)`)
- Time axis below with adaptive intervals (15/30/60 min), hour formatting for 60min+ labels, overlap prevention for final duration tick
- Fixed heights: 60pt graph, 20pt axis
- **Phase 3 additions:**
  - Tap any bar to reveal custom tooltip-style popover with segment details
  - Popover shows sport-specific metrics:
    - Bike: "15 min warmup — 156 W"
    - Run: "10 min tempo — 12.0 km/h (5:00/km)"
    - Swim: "100m — medium pace"
  - Tap same bar or tap outside to dismiss
  - Smooth `.easeInOut` animation on show/dismiss
  - Receives `sport`, `ftp`, `vma` for metric formatting

**SessionCardView updates** (`SessionCardView.swift`):
- Now accepts: `template: WorkoutTemplate?`, `ftp: Int?`, `vma: Double?`, `css: Int?`
- Layout: sport emoji (🏊‍♂️🚴‍♂️🏃‍♂️) + name + duration + type badge (top-right, color by type: Easy=green, Tempo=orange, Intervals=red)
- Displays `session.notes` (coaching notes from plan) above workout steps when present
- Shows `WorkoutStepsView` for all sessions with a template (except simple swims: 1 segment, no repeats)
- Shows `WorkoutGraphView` for all sessions with a template
- Passes sport + athlete metrics to graph for tap popover formatting
- Swim exception: simple swims (1 segment, no repeats) → show distance only
- **Strength convention (DRO-297):** For `sport == "strength"`, graph + step list are suppressed in both planned and completed disclosure views — notes block only. Mirrors `TodayPlannedCard` and `TodayCompletedCard`.
- **Phase 3 additions:**
  - When `.completed`: actual HealthKit data (`ActualMetricsView` + `WorkoutRouteMapView`) is always visible as primary content
  - Planned workout (steps + intensity graph + swim distance) behind a local `@State` disclosure button ("Planned workout" with rotating chevron), default collapsed
  - No parent-controlled expand/collapse — disclosure state is fully local to `SessionCardView`

---

## Naming Conventions

| Category | Convention | Example |
|----------|-----------|---------|
| Files | PascalCase | `HomeView.swift`, `AuthService.swift` |
| Types | PascalCase | `TrainingPlan`, `PlanSession` |
| Functions | camelCase | `fetchFullPlan()`, `checkOnboardingStatus()` |
| Properties | camelCase | `isLoading`, `errorMessage` |
| DB columns | snake_case | `user_id`, `plan_weeks` |
| Swift properties | camelCase (auto-converted by decoder) | `userId` |
| Views | `*View` suffix | `HomeView`, `SessionCardView` |
| Services | `*Service` suffix | `AuthService`, `PlanService` |

---

## Key Shared Components

**SessionCardView** — Rich workout card with sport icon, duration, type tag, workout steps, intensity graph; completed cards show actual HealthKit data first with planned workout behind local disclosure
**ActualMetricsView** — Sport-specific metric row (label-above-value cells) shared between Home (TodayCompletedCard) and Calendar (SessionCardView). Adaptive grid; hides nil cells. (DRO-263)
**CompletedSegmentGraphView** — HealthKit horizontal bar chart on TodayCompletedCard between ActualMetricsView and the optional GPS map; one bar per lap, width by distance share, height by sport-normalized intensity, drag-and-hold tooltip. Hidden for brick sessions and < 2 laps. (DRO-223)
**WorkoutRouteMapView** — Non-interactive MapKit view rendering a GPS route from encoded polyline (iOS 17+); includes static `decodePolyline(_:)` for Google-encoded polyline format
**WorkoutStepsView** — Workout step list with intensity-colored dots (Phase 2)
**WorkoutGraphView** — Interactive horizontal intensity bar chart with tap-to-reveal popovers (Phase 2-3)
**RestDayCardView** — Bed icon + "Rest Day" label
**RaceDayCardView** — Trophy icon + "Race Day" label with optional race objective; when given a `template` + `notes`, renders structured race legs (swim/T1/bike/T2/run) with cue text and durations. Race sessions (`sport='race'`) in CalendarView are routed here instead of SessionCardView.

**Auth Components** (`AuthComponents.swift` in Features/Auth/):
- `DromosTextField` — Styled text field with SF Symbol icon, optional secure input, and adaptive gray background
- `DromosButton` — Full-width primary action button with loading state and trailing chevron

**Color Extensions:**
- `Color.phaseColor(for:)` — Base=blue, Build=orange, Peak=red, Taper=purple, Recovery=green
- `Color.errorStrong` — solid red (light `#FF3B30` / dark `#FF453A`); auto-synthesized from `Assets.xcassets/ErrorStrong.colorset` (DRO-233). Used for missed-state tags + week-strip pill states. Companion to existing `Color.errorSubtle` (alpha fill).
- `PlanSession.sportColor` — swim=cyan, bike=green, run=orange, strength=purple, race=yellow
- `PlanSession.typeColor` — Easy=green, Tempo=orange, Intervals=red, Race=yellow
- `PlanSession.sportEmoji` — 🏊‍♂️, 🚴‍♂️, 🏃‍♂️, 💪, 🏁
- `PlanSession.sportIcon` — figure.pool.swim, bicycle, figure.run, figure.strengthtraining.traditional, flag.checkered
- `Color.intensity(for:isRecovery:)` — Green→yellow→orange→red gradient based on intensity % (Phase 2)
- `Color.intensity(forHRPctMax:isRecovery:)` — HR variant: linearly maps 60–95% HRmax to the same hue sweep; called when `FlatSegment.hrPctMaxForColor` is non-nil (DRO-297)

**Model Extensions:**
- `Weekday` enum with `fullName`, `abbreviation`, date calculation
- `PlanWeek` — `totalMinutes`, `sessionsByDay`, `restDaySet`
- `TrainingPlan` — `currentWeekIndex()`, `daysForWeek()`
- `User` — `formattedCSS`, `formattedTimeObjective`

---

## Edge Functions

| Function | Contract |
|---|---|
| chat-adjust | POST message (up to 1000 characters) or intake flag. Uses gpt-6-luna with strict JSON, streams SSE text then optional proposal and DONE. Saves only complete turns. |
| session-feedback | POST plan_session_id and activity_id. Uses gpt-6-luna for feedback on an owned Health workout. |
| apply-plan-proposal | POST proposal_id and action apply, dismiss or undo. Returns status, snapshot_id and plan_updated_at. |
| import-plan | Authenticated plan import. Shares schema, template validation and materialization with Coach. Explicit replace is required for an active plan. |
| delete-account | Account deletion with cascading ownership. |
| generate-plan, strava-auth, strava-sync | Preserved for earlier builds. Excluded from the default rollout. |

`_shared/coach-api.ts` controls JWT authentication, per-user limits and model requests. Optional overrides are `COACH_DAILY_LIMIT` (50), `COACH_TEN_MINUTE_LIMIT` (10) and `FEEDBACK_DAILY_LIMIT` (30). Token counts and model names are logged without message or workout contents. `_shared/workouts.ts` selects only eligible metrics from activities and activity_laps. Legacy history, location data and recording source identifiers are excluded from model context. `_shared/plan-validation.ts` validates against the public static-assets workout library. Run `bash scripts/sync-prompts.sh chat-adjust` or `bash scripts/sync-prompts.sh session-feedback` after editing the corresponding prompt.

The migration must precede the new functions. See `docs/app-privacy.md` for release checks. The legacy generation pipeline is documented in `ai-pipeline.md`.

## Eval Harness (`ai/eval/lib/`)

The DRO-311 plan-quality harness (`ai/eval/lib/`, `run-generation-eval.js`, `run-eval.sh`) evaluates the **real deployed** `generate-plan` — not a shadow re-implementation. Pattern: programmatic auth + a **prod-with-cleanup test-user lifecycle** (`lib/eval-supabase-client.js` creates an anon user, seeds its profile, invokes the live edge function, reads the materialized DB plan, then always deletes the user in a `finally` with a crash-safety sweep) → deterministic HARD/SOFT scoring (the gate) plus an inline advisory LLM coaching audit (`lib/yupa-rubric.js`, non-gating) → an **on-demand markdown report** (`lib/report.js`, pure/offline; also re-renderable from a saved results JSON via `run-generation-eval.js --report`). See `ai-pipeline.md` → Eval Framework for the file-by-file breakdown.
