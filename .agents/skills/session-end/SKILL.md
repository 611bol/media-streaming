---
name: session-end
description: End-of-session cleanup. Surveys every worktree, branch, stash, PR and temporary resource, flags anything that needs the user's attention (uncommitted work, unmerged branches, open PRs), then deletes only what THIS session created and no longer uses. Use when the user types /session-end.
disable-model-invocation: true
---

# Session end

Leave the machine and the git remote (`origin`) as tidy as this session found them — plus the work it
was asked to keep — without touching anything that belongs to someone or something else.

Two failure modes matter, and they are not equal:

- **Deleting something that was not yours, or was still in use**, can destroy work that
  exists nowhere else. It is the failure to avoid at all costs.
- **Leaving something behind** costs the user a minute of tidying. It is the safe failure.

So when in doubt, keep it and say so.

## 1. Build the list of what this session created

Your evidence is this conversation's transcript, not the state of the machine. Go back
through it and list everything this session made:

- branches it created (local and pushed), and worktrees it added
- commits it made, and PRs it opened
- files it wrote outside the repository: scratchpad files, temp folders, downloads
- processes, containers, volumes and networks it started (a test stack, a dev server, a
  background job)
- anything it made in an outside service: issues, artifacts, uploads

A thing is **this session's** only if the transcript shows this session creating it.
Something that merely looks like it (a similar branch name, a container from the same
test suite, a cache volume) is **not yours** unless the transcript proves otherwise.
Another session, the user, or a tool may have made it.

## 2. Survey the current state

Run the survey read-only. Nothing is deleted in this step. For a git repository:

```bash
git fetch origin --prune
git worktree list
git worktree list --porcelain | sed -n 's/^worktree //p' | while IFS= read -r w; do
  echo "== $w"; git -C "$w" status --short
done
git stash list
# each local branch: merged into the default branch? commits ahead? upstream?
for b in $(git for-each-ref --format='%(refname:short)' refs/heads); do
  m=$(git merge-base --is-ancestor "$b" origin/main && echo merged || echo NOT-merged)
  echo "$b | $m | ahead=$(git rev-list --count origin/main.."$b")"
done
gh pr list --state open --json number,headRefName,title
```

Use the repository's real default branch in place of `origin/main`. Also check what step 1
listed outside git: the scratchpad, `docker ps -a`, `docker volume ls`, background jobs.

Survey every worktree, not only the current one. The point is to find work at risk
anywhere, even though you will only delete your own.

## 3. Flag what needs attention

Report these before you delete anything, whoever made them:

- **Uncommitted or untracked changes** in any worktree. Say what the files are, and whether
  they conflict with something on the default branch: for example, a glossary entry that
  contradicts one that was just merged.
- **Branches that are not merged**, local or remote, with their commits and any open PR.
- **Stashes.**
- **Anything this session left half-done**: a pushed branch with no PR, a PR waiting on
  review, a checkbox that is ticked before the work merged.

A flag on something that is not yours is information only. Do not fix it, move it, commit
it or delete it unless the user asks.

## 4. Delete only what is yours AND no longer used

Delete an item only if both are true:

1. **Step 1 shows that this session created it.**
2. **Nothing uses it any more.** For example:
   - a branch that is fully merged into the default branch, has no open PR, and is not
     checked out in any worktree
   - a scratchpad file whose job is done
   - a container or process that this session started and that has exited or is no
     longer needed

Keep it, and say why, when either is false. Typical keeps:

- a branch with an open PR (delete it after the merge)
- the worktree this session runs in, and the branch checked out there (the harness owns
  it; removing it can break the session)
- ignored files that the next test run needs, such as generated certificates
- caches whose origin you cannot prove, even if this session used them
- issues, PRs, artifacts and documents — the user's deliverables. Never delete those as
  "cleanup".

Delete gently, so that a mistake fails instead of destroying work:

- `git branch -d`, never `-D`. If `-d` refuses, the branch is not merged: keep it and
  flag it.
- Check that a branch is merged (`git merge-base --is-ancestor`) before you delete it.
- `git worktree remove` without `--force`. If it refuses, the worktree has changes: keep
  it and flag it.
- Delete a remote branch only if this session pushed it and its PR is merged or closed.
- Remove scratchpad files by their exact paths, never with a wildcard over a shared
  folder.

If the user narrows the scope ("only the stuff from this session", "only if unused"),
that narrows these rules further. It never widens them.

## 5. Report

End with one report in three groups, so the user can see what changed at a glance:

```markdown
**Needs your attention**
- <item>: <what is at risk, and the decision needed>

**Deleted** (this session's, no longer used)
- <item>: <why it was safe>

**Kept**
- <item>: <why — in use, not provably yours, or a deliverable>
```

Put "Needs your attention" first, because it is the part the user must act on. If there
is nothing in a group, say "Nothing". Say which items in "Kept" are not this session's,
so the user knows nothing of theirs was touched.
