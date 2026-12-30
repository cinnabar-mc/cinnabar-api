# Repository agent instructions

The private cinnabar-mc/cinnabar-cosmetics repository owns original cosmetic and
emote authoring, exports, runtime objects, catalog checks and R2 publication.
Keep geometries, animations, textures and embedded authoring projects out of this
public repository. Public tests use synthetic fixtures and the shared schema.

The API owns catalog delivery and database entitlements. Write grants and revocations
to `cosmetic_entitlement_sources`. Triggers maintain `cosmetic_entitlements` while any
source remains. Never use username or XUID allowlists in code.
Preserve the original free metadata fallback and the existing digest asset URLs.
Public builds and tests must work without access to the private asset repository.
Preserve artwork license notices. Document the contract of new helper functions.

## Delivery rules

A risky change here touches authentication, sessions, CSRF or CORS, staff roles or
moderation, Durable Object SQLite migrations or triggers, public API contracts
(`schema/v1.json`), cosmetic entitlements or catalog delivery, or release and
marketplace signing.

- The `gate` passed to `converge-pr` is `pnpm typecheck && pnpm test && pnpm exec wrangler deploy --dry-run`.
- Leave out the "Built by" line, overriding the block's last rule.
- Contributors need no plugin; a maintainer runs the review on their PR.

The block is synced daily from [agent-workflows](https://github.com/HashimTheArab/agent-workflows) by `.github/workflows/agents-block-sync.yml`, which merges its own PR without a review and replaces an unmerged one. Edit the rules there, not here; disable the workflow to hold an update.

<!-- agents-block:start -->
<!-- source: agent-workflows 37c67d7 sha256:58180c1b3be3190b5ef94794db6e4df90b3fa301bb4585f09d420311b150c0c5 -->
- Investigate solo and read-only. Before coding, freeze a **Problem Contract** (at most 5 observable outcomes, explicit `nonGoals`, and owned files) without prescribing implementation or using universal quantifiers (`never`, `any`, `all`) unless marked `grave`. Only the owner changes the contract after Commit 1.
- Subtract before adding. Make the smallest change at the owning layer and delete what it replaces in the same PR. Open the draft PR at Commit 1 so every round is tracked.
- Route deterministically: `<=150` non-test lines on non-risky paths use `codex-review --pr` (one review, plus `--last` to verify a fix, or `--since <clean head>` for post-clean follow-ups); larger or risky changes use `converge-pr` (pass `deep: true` on risky changes; one discovery review, one neutral pre-fix judge, one verified fix batch). Never run multi-round unanimous code panels.
- Hard mechanical stops (pause and hand back to the owner; never auto-rewrite): gross non-test additions grow `>+200` after draft (with net `>250`), total gross non-test additions exceed `800` (with net `>300`) without `owner-accepted`, or a judge flags `redesign`.
- Findings use the fact-grounded schema (`origin`, `faults`, `evidence_rung`, `contradicts_non_goal`, `adds`). Code blocks only `P0/P1` findings that are `introduced`, `newly-reached`, or `breaks-outcome`, need `<=1` fault, reach rung `>=3` (real trace or run), and do not contradict `nonGoals` (`nonGoals` scope out unrequested/pre-existing behavior, never an introduced defect). P2/P3 findings are advisory follow-ups; optional P2 fixes add no new state, timers, flags, or layers.
- Attack the premise: at most 2 review rounds per PR. If a fix causes a new P0/P1, revert the fix instead of stacking patches, and escalate for redesign. Never weaken tests or undo frozen outcomes to satisfy review.
- Cross model families where judgment counts: deep review (`deep: true`, required on risky changes) and the pre-fix judge use a different model family from the primary reviewer; fresh context suffices for fixers and closure. Report any quota fallback in the handoff and stop when no permitted route remains.
- Only review tooling writes `Clean head`; only the owner writes `owner-accepted` or authorizes merges, force-pushes, deploys, and spending. Read advisory bots once on the final head without auto-editing code.
- Before handoff, report **Independent reviewer status** (reviewer, SHA, blocking/dropped counts, judge decisions, CI, and Review record) and end the PR body with `Built by`.
<!-- agents-block:end -->
