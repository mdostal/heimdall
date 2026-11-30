import { test } from "node:test";
import assert from "node:assert/strict";
import { classifyReviewComment, collectSamples, looksLikeCaptionScoring, type CommandRunner } from "./bakeoff-collect.js";

test("classifyReviewComment: merged = approve, changes requested = changes, others ignored", () => {
  assert.equal(classifyReviewComment("Reviewed + merged: https://github.com/mdostal/gigradar/pull/216 (merge `1519`)")?.verdict, "approve");
  assert.equal(classifyReviewComment("Reviewed and merged https://github.com/o/r/pull/9 into dev")?.pr.number, 9);
  assert.equal(classifyReviewComment("Changes requested on PR https://github.com/firefly-events/flayr/pull/4819 (head x)")?.verdict, "changes");
  assert.equal(classifyReviewComment("PR: https://github.com/o/r/pull/1 (into dev)"), null);
  assert.equal(classifyReviewComment("Reviewed + merged, no link"), null);
});

test("looksLikeCaptionScoring needs at least three x/10 scores", () => {
  assert.equal(looksLikeCaptionScoring("hook A 7/10\nhook B 4/10\nhook C 9.5/10"), true);
  assert.equal(looksLikeCaptionScoring("7/10 overall"), false);
});

test("collectSamples builds review and research samples from multica + gh output", () => {
  const now = new Date("2026-11-30T12:00:00Z");
  const reviewer = "rev-1";
  const calls: string[] = [];
  const runner: CommandRunner = {
    run(cmd, args) {
      calls.push(`${cmd} ${args.slice(0, 3).join(" ")}`);
      const ok = (stdout: string) => ({ status: 0, stdout, stderr: "" });
      if (cmd === "multica" && args[1] === "list") {
        return ok(JSON.stringify({ has_more: false, issues: [
          { id: "i1", identifier: "PANT-1", title: "Fix thing", description: "do it", status: "done", updated_at: "2026-11-29T00:00:00Z", assignee_id: "b" },
          { id: "i2", identifier: "PANT-2", title: "Research: T3 Code vs ours", description: "compare", status: "done", updated_at: "2026-11-29T00:00:00Z", assignee_id: "b" },
          { id: "i3", identifier: "PANT-3", title: "Old", status: "done", updated_at: "2026-11-01T00:00:00Z", assignee_id: "b" },
        ] }));
      }
      if (cmd === "multica" && args[2] === "list" && args[3] === "i1") {
        return ok(JSON.stringify([
          { id: "c1", author_type: "agent", author_id: "b", created_at: "2026-11-28T00:00:00Z", content: "PR: https://github.com/o/r/pull/5 (into dev)" },
          { id: "c2", author_type: "agent", author_id: reviewer, created_at: "2026-11-28T01:00:00Z", content: "Changes requested on https://github.com/o/r/pull/5: failing test" },
        ]));
      }
      if (cmd === "multica" && args[2] === "list" && args[3] === "i2") {
        return ok(JSON.stringify([{ id: "c3", author_type: "agent", author_id: "b", created_at: "2026-11-28T00:00:00Z", content: "Findings. ".repeat(100) }]));
      }
      if (cmd === "gh" && args[0] === "pr" && args[1] === "view") {
        return ok(JSON.stringify({ baseRefName: "dev", commits: [
          { oid: "aaa", committedDate: "2026-11-27T00:00:00Z" },
          { oid: "bbb", committedDate: "2026-11-27T12:00:00Z" },
          { oid: "ccc", committedDate: "2026-11-28T05:00:00Z" },
        ] }));
      }
      if (cmd === "gh" && args[0] === "api") {
        assert.equal(args[1], "repos/o/r/compare/aaa~1...bbb", "diff at the head the reviewer saw");
        return ok("diff --git a/x b/x\n+line\n");
      }
      return { status: 1, stdout: "", stderr: "unexpected" };
    },
  };
  const set = collectSamples(runner, {
    days: 7, now, reviewerIds: [reviewer], maxPerKind: { review: 4, research: 3, captions: 3 }, maxIssuePages: 1, maxDiffChars: 1000, log: () => {},
  });
  assert.deepEqual(set.samples.map((s) => s.id).sort(), ["research:PANT-2", "review:PANT-1:r#5"]);
  const review = set.samples.find((s) => s.kind === "review")!;
  assert.equal(review.expected_verdict, "changes");
  assert.match(review.input, /Builder's hand-off\nPR: https:\/\/github.com\/o\/r\/pull\/5/);
  assert.match(review.input, /\+line/);
  assert.ok(!calls.some((c) => c.includes("i3")), "issues outside the window are not read");
});

test("balanceReviews alternates verdicts and rotates repos", async () => {
  const { balanceReviews } = await import("./bakeoff-collect.js");
  const items = [
    { v: "approve" as const, r: "a", n: 1 }, { v: "approve" as const, r: "a", n: 2 }, { v: "approve" as const, r: "b", n: 3 },
    { v: "changes" as const, r: "c", n: 4 }, { v: "changes" as const, r: "c", n: 5 },
  ];
  assert.deepEqual(balanceReviews(items, (i) => i.v, (i) => i.r).map((i) => i.n), [4, 1, 5, 3, 2]);
});
