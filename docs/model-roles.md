---
title: Model roles and the weekly bake-off
nav_order: 14
---

# Model roles and the weekly bake-off

Which model runs each kind of work is a config value, not a literal in code. `config/model-roles.yaml` names the holder of each role (`review`, `research`, `code_build`, `captions_judging`, `vision`, `image`, `tts`, `fast`) along with its challengers. A bake-off on last week's real tasks re-evaluates the table every week (PANT-1567).

## Reading the table

| Surface | Call |
|---|---|
| HTTP | `GET /model-roles`, `GET /model-roles/:role` (404 `unknown_role` with `known`) |
| MCP | `heimdall.modelRoles.list`, `heimdall.modelRoles.get { role }` |
| Bake-off state | `GET /bakeoff`, MCP `heimdall.bakeoff.status` |

The service and the MCP server sync the YAML into the state store at startup (`model_roles` table). If the file is missing or fails validation, the last synced rows stay in place and a warning is logged. File lookup order: `HEIMDALL_MODEL_ROLES_PATH`, then `$HEIMDALL_REPO_ROOT/config/model-roles.yaml`, then `./config/model-roles.yaml`, then `~/.config/heimdall/model-roles.yaml`.

## Currency floor

The loader rejects a Gemini id below 3.8 in any role. Gemini 3.x (3.8 and up) is allowed only in a flash role (`fast`, `tts`); every other role needs Gemini 4 or later. The bake-off skips candidates that break the floor and lists them in the report.

## The bake-off

```bash
# 1. Collect last week's real tasks from Multica (review verdicts + PR diffs, research briefs, caption scoring)
npm run bakeoff -- collect --out ../bakeoff-samples.json --days 7
# 2. Run every candidate on them; two judges from other vendors score each answer against what the team produced
OPENROUTER_API_KEY=... npm run bakeoff -- run --samples ../bakeoff-samples.json \
  --out docs/bakeoffs/$(date +%F).md --json ../bakeoff-result.json --public --record --triggered
# 3. If a role switched: open the PR against dev
npm run bakeoff -- propose --result ../bakeoff-result.json --report docs/bakeoffs/$(date +%F).md
```

- **Candidates** for a role are the holder, the file-wide `contenders` (Gemini 4 Neon, Fable 5.2, Opus 5.5), the role's `challengers`, and, with `--triggered`, any new gateway model id waiting for a bake-off.
- **Judges** come from `anthropic/claude-opus-5.5`, `openai/gpt-6.2-sol` and `google/gemini-4-argon`. Each answer gets two of them, never from the candidate's own vendor.
- **Rules** (`rules:` in the YAML) decide the role. A challenger switches in if its mean quality beats the holder by `quality_margin`, or if it lands within `tie_band` of the holder and costs at most `cost_ratio` of the holder's price. It also needs at least `min_samples` scored tasks and at most `max_error_rate` failures. A switch that costs more per task is marked `switch_needs_founder`: `propose` titles the PR `[founder approval]` and labels it `founder-approval`. The founder decides.
- **`propose`** edits only the role's `model:` line and moves the old holder to the front of `challengers`, so a later bake-off can win the role back. It then commits on `bakeoff/<date>-<roles>` off `origin/dev` and opens the PR against `dev`. Set `HEIMDALL_COMMIT_TRAILERS` to add attribution lines to that commit.
- **`--public`** leaves the per-sample judge notes out of the markdown report, because they quote private PRs. Heimdall is a public repo, so use it for every committed report. The `--json` result keeps the notes; write it outside the repo.
- Each call reserves a reasoning budget on top of the answer budget (`TASK_REASONING_TOKENS`). Without it, reasoning models spend `max_tokens` on thinking and return an empty answer. A failed answer still counts its cost. A transient gateway failure is retried once.

## Field data: what each model did on real work

The offline bake-off scores a handful of samples a week. Whether a role actually switches is decided on field data: real outcomes per model, with sample sizes. **No role switches on fewer than 30 comparable tasks per model** (founder, 2026-11-30; `min_samples: 30`). Below that the report says "report only".

```bash
# 14 days of board outcomes + Heimdall's routing outcomes (+ flayr analytics when configured)
npm run bakeoff -- field --days 14 --out docs/bakeoffs/field-$(date +%F).md --json ../bakeoff-field.json
```

The markdown report holds aggregates only, so it can be committed. The `--json` file has per-verdict rows (tickets, PR links); keep it outside the repo. Every role section lists Gemini 4 Neon, Fable 5.2, Opus 5.5 and the current holder even when they have no data, plus any other model seen in the field.

It reads three sources:

1. **Board outcomes (review).** For each review agent: its runs from `multica agent tasks` (the model comes from the run's usage, so a model change on the agent shows up as a new row), failed runs, p50 run time, and each verdict comment ("Reviewed + merged …" / "Changes requested …" with a PR link). Then GitHub decides whether the verdict held:
   - **approve held**: the PR merged, no later `Revert` commit on the base names it, the checks on the merge commit did not fail, and no later merged fix/bug/regression PR points back at it.
   - **changes held**: the builder pushed commits after the request, or the PR closed unmerged. Merged with no new commits counts as overruled.
   - Also: cross-reviewer agreement on the same PR, re-reviewed tickets, and comments with no parseable verdict (runtime errors).
2. **Routing outcomes (Heimdall ledger).** `routing_decisions` joined to `routing_outcomes`, grouped by model × task type. It needs the Heimdall DB (`--db`, default `HEIMDALL_DB_PATH`), so run it where Heimdall runs. Callers report outcomes with `heimdall.route.reportOutcome` (MCP) or `POST /route/<id>/outcome`, using this contract:

   | field | meaning |
   |---|---|
   | `outcome` | `pass` / `success` / `ok` / `merged` / `approved` count as a pass; `fail` / `failure` / `error` / `rejected` / `reverted` / `timeout` as a fail |
   | `actual_cost` | USD for the run |
   | `metadata.model` | the model id that actually answered (otherwise the report shows `lane:<id>`) |
   | `metadata.latency_ms` | wall time |
   | `metadata.review_agreement` | boolean: did review agree with the result |
   | `metadata.rerun_count` | how many times the task was re-run |
   | `metadata.role` | the model role, when the caller knows it |

3. **flayr post analytics (captions_judging).** `--scored-posts <file>` holds rows of `{ "postId", "model", "score" }`: the score a model gave a hook or caption before it was posted. With `FLAYR_API_URL` and `FLAYR_API_KEY` set, the report fetches `GET /api/v2/posts/{id}/analytics` and computes the Spearman correlation of score against view-weighted watch time, not-skipped rate and hook retention. Posts that are still settling are left out.

## New model ids trigger a bake-off within 24 h

Each `POST /models/refresh` (or MCP `heimdall.models.refresh`) applies the recency heuristic. When it sees a gateway model id for the first time, that id is queued in `bakeoff_triggers` with `due_by` set 24 h out. `bakeoff run --triggered` adds those ids as candidates and marks them done. `GET /bakeoff` lists the pending ones.

## Reports

Weekly reports live in [`docs/bakeoffs/`](https://github.com/mdostal/heimdall/tree/dev/docs/bakeoffs). Each one lists the verdict per role, quality, verdict match (for reviews), cost per task, p50 latency and errors per candidate, plus the roles that were not judged and why.
