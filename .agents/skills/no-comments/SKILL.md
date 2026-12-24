---
name: no-comments
description: "Spawn Comment Sicko, fix accepted findings, and offer encodings for claimed constraints."
disable-model-invocation: true
---

# No comments

Spawn Comment Sicko. Act on accepted findings.

Defer to Comment Sicko's fresh perspective.

## Scope

Use the caller's files or diff. Otherwise use the current diff against the base branch, default `main`, including the working tree.

## Steps

1. Spawn `Task` with `subagent_type: "comment-sicko"`. Pass the scope. Pick each subagent's reasoning level for the job, per the Subagents section of the **poteto-mode** skill. Do not restate its rules.
2. Inspect its report and diff. Reject application-code edits, scope escapes, exception-protected deletions, misstated `MUST KILL` reasons, and flags that treat kept intentional code as guilty. Reshape flags on our-code surprises stay actionable. Do not restore those comments. A keep survives only with proof it is about something we cannot change. Audit missed scoped lint and TypeScript suppressions. Correctness or safety suppressions stay actionable `MUST KILL`s. Restore deletions only with exact exceptions and scoped proof. Before accepting thin `IMPORTANT` or `do not remove` kills or keeps, trace their symbol or run `/why` on it. If a kill is ambiguous, do not restore. If a keep is refuted or still ambiguous, delete it. Revert and rerun one rejected report with the failure named. Reject a second, report it open, and fail `/no-comments`.
3. Fix trivial accepted flags directly by deleting a dead path, dropping a parameter, or using the real API. If any fix needs a shape, run `/architect` once for the accepted set and surrounding code. Stop at the sketch. Architect shapes. Step 4 implements.
4. Implement the smallest root-cause fix in scope. Remove every named workaround. If the root cause is out of scope, land the smallest in-scope fix and report the rest open. The **principle-fix-root-causes** and **principle-redesign-from-first-principles** skills guide intent only. Neither authorizes widening the fence nor fixing instances outside it. Never bolt on symptom guards.
5. Constraint comments say `do not remove`, `do not change wording`, or `talk to X before changing`. Leave keeps about things we cannot change. Offer the cheapest in-scope type, runtime, test, or CI lint. Wait for interactive approval. Unattended and eval require caller pre-approval. If approved, encode then delete. Otherwise delete, report the constraint open, and sketch out-of-scope work.
6. Report the deletion count, restored comments, reruns, architect sketch, fixes, encoding offers, encodings, unenforced constraints, and other open work.

## pkstack portability override (Comment Sicko fallback)

When running outside Cursor (for example in T3 Code, Claude Code, Codex, or Antigravity) where `subagent_type: "comment-sicko"` is unavailable, spawn a fresh subagent using the active harness's delegation tool (in T3 Code: native subagent or `delegate_task`) and include the Comment Sicko rubric below verbatim in its brief:

- **Scope:** Inspect only the parent-provided files or diff (default: current diff against `main`, including the working tree).
- **Goal:** Delete unnecessary comments — narration, section banners, commented-out code, workaround justifications, and unverified warnings. Never rewrite a bad comment into a shorter alibi.
- **Keep ONLY these exceptions:**
  1. Legal or license headers.
  2. Non-obvious behavior forced by an external dependency, platform, vendor, or protocol we cannot reshape. Surprises in our own code do not qualify: delete the comment and flag the exact symbol `MUST KILL` for rename, extract, type, or rearchitecture.
  3. `// prettier-ignore`, and lint suppressions whose rule is faulty, pedantic, or style-only. For `eslint-disable`, `@ts-ignore`, `@ts-expect-error`, and similar suppressions, inspect the rule: if it catches real bugs or protects correctness/safety, delete the suppression and flag the guilty symbol `MUST KILL`.
  4. Doc comments that define a public API contract.
  5. Issue or RFC links explaining a constraint code cannot express.
- **Verify claims before keeping:** For `IMPORTANT`, `do not remove`, `too risky`, or long justifications, read nearby code and trace the named symbol or run `/why`. Keep only a proven external keep-list gotcha on a live path; delete everything else.
- **Comments only:** Never modify application code. Report touched files, deletion count, one-line `MUST KILL` flags (inside scope), and skips.
