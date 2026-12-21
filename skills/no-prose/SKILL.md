---
name: no-prose
description: "Audit unstructured agent-facing prose, replace enforceable rules with code, types, lints, and tests, and prune remaining text by blinded ablation. Use for /no-prose."
disable-model-invocation: true
---

# No prose

Audit unstructured agent-facing text in scope, replace enforceable rules with executable code, types, lints, or tests, and keep only prose that proves its value under blinded ablation.

Scope defaults to the repository root, or to the directories and files the caller names.

For an audit-only request, report findings and proposed changes without editing files. Before deleting a document, rule, or skill, get explicit approval for the deletion.

## 1. Inventory and classify

List every agent-facing text file in scope. Include root and nested `AGENTS.md` files, `CLAUDE.md`, `.omp/rules/**`, `.agents/skills/**`, `.omp/skills/**`, architecture docs, and specs. For multi-file audits, record each file's byte size and total bytes before and after edits. Classify each claim as a restatement of code or types, a rule a check can enforce, or a judgment call.

## 2. Enforce first and delete dead prose

Apply the **principle-encode-lessons-in-structure** skill before ablating any prose.

1. Delete claims that restate code, types, package scripts, or rules an existing linter or compiler check already enforces.
2. Convert remaining mechanically enforceable claims in scope into types, typed APIs, lints whose error messages name the replacement, or tests. Verify each new check fails on a real violation, then delete the replaced prose completely. Never leave duplicate prose beside the check.
3. Never delete an operational, runtime, or security rule based on a speculative sketch for code you did not inspect or edit. Keep operational, risk, and policy guardrails until real enforcing code exists and passes verification.
4. Shrink always-on root files such as `AGENTS.md` and `CLAUDE.md` to concise survivors that checks cannot catch. Keep task-specific judgment calls in on-demand skills or path-scoped files instead of moving them into always-on root files.

Stop here if no prose remains or if a single short file contains only operational or policy rules that checks cannot enforce. For an audit alone, identify the surviving claims worth testing in Step 3 and stop.

## 3. Run a blinded ablation eval on surviving prose

Follow the [Eval playbook](../poteto-mode/playbooks/eval.md) of the **poteto-mode** skill for blinding and grading hygiene whenever surviving prose remains to justify.

1. Pick 1 or 2 representative real tasks from the repository, each with an objective rubric and automated stress or probe tests.
2. Pre-register the prune rule before running any arm. For example, drop the larger text set unless its median beats the smaller set by at least 2 points with no probe regressions.
3. Run 3 fresh isolated replicates per condition on clean commits that differ only in the text under test:
   - Condition A has the full current instructions and skills.
   - Condition B has domain-only instructions.
   - Condition C has minimal root instructions only, with zero skills and zero extra docs.
4. Follow the Eval playbook's transcript check for every run. Distinguish files the agent opened from files supplied in the system prompt. Flag any cross-condition read of Git history, sibling branches, or other runs.
5. Grade blinded diffs and built artifacts only. Strip branch names, commit SHAs, and agent notes. Run automated probes and use the **arena** skill's Phase C to select a separate judge from another vendor. Reverse the order for pairwise comparisons. If the judge or transcript evidence is unavailable, report the gap and do not prune on an inconclusive result.

## 4. Report, prune by the rule, and encode failures

1. Report the scorecard across Conditions A, B, and C with medians, replicate spreads, probe pass rates, and byte sizes before and after.
2. List every doc and skill that was never opened, every leak or blinding defect found in transcripts or artifacts, and every case where extra text helped or hurt.
3. Apply the pre-registered prune rule to every doc, rule, and skill. List any deletions still awaiting approval.
4. Convert every recurring failure mode seen across replicates into a test, type, or lint instead of adding new prose.
