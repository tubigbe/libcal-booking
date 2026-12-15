# Contributing - two-account collaboration

This directory is its own Git repository. It is **not** the D:\deepseek_harness operations workspace, which has unrelated private material and must never be pushed here. Runtime profiles, cookies, booking ledgers, preferences and backups are ignored and stay local.

## Accounts and permissions

| Account | Role | Remote permission |
|---|---|---|
| **tubigbe** | Repository owner, main maintainer, final reviewer/release owner | Admin on `tubigbe/libcal-booking` |
| **keziamarche** (Mar's GitHub account) | Collaborator, feature owner and reviewer | **Write**; no Admin unless explicitly agreed later |

Only tubigbe creates/changes the repository, edits collaborators or publishes release tags. Mar accepts the invitation on her own account and pushes branches directly to the same `origin`. Both authenticate separately with their own GitHub login or SSH key. Never share a PAT, cookie, password or one person's commit identity; if both work on one Windows PC, use separate clones and credential contexts. Use the identity bound by the helper's per-account Git profile; never set the other person's name or email on your commits.

## Code ownership (reduce merge conflicts)

| Owner | Primary write scope |
|---|---|
| tubigbe | `libcal.cmd`, `libcal.mjs` (router/integration), `libcal-book.mjs`, `cdp.mjs`, `libcal-store.mjs`, `libcal-auto.mjs`, `libcal-silent.vbs`, booking/series/quota/scheduler tests and technical release notes |
| Mar | `libcal-rank.mjs` (pure matching/score/favorite logic), `libcal-ui.mjs` (home menu, help copy, onboarding prompts, terminal rendering), their focused tests, and user-facing README/quick-start wording |
| Shared read-mostly base | `libcal-space.mjs`, `test/fixtures`, `test/libcal-space.test.mjs`. Changes here need a PR reviewed by the other account. |

Mar's modules stay pure or I/O-light so they can be tested without Edge or the real account. tubigbe wires them into the single entry and owns all real writes. The user-facing surface remains `libcal.cmd` only; internal modules are not advertised as alternative entry points.

Cross-review: tubigbe reviews and merges Mar's PRs; Mar reviews tubigbe's write-path, ranking-integration, help and onboarding PRs and flags anything that could double-book, expose credentials or exceed quota. If a PR needs an urgent safety fix, open a small follow-up rather than silently editing another owner's file.

## Branch and PR flow

1. tubigbe pushes the sanitized baseline to the empty private repository `tubigbe/libcal-booking` on `main`, adds the confirmed Mar account as a Write collaborator, and Mar accepts.
2. Branch names: `tubigbe/<topic>` and `mar/<topic>`. Both push to `origin`, open PRs into `main` and keep PRs small (one concern).
3. `main` only receives reviewed PRs; squash merge with tubigbe's account after approval. The other account must be the reviewer, except the initial bootstrap commit. Only tubigbe publishes tags such as `v1.0.0`.
4. The offline CI workflow runs `node --test` on a clean checkout. It has no secrets and never executes a booking, login or Windows task registration. Local live checks use the maintainer's own dedicated account state and are never part of CI.
5. Never commit cookies, `preferences.json`, booking logs, Google/Apple/DSH credentials, tokens, personal email inbox dumps or `*.bak*` files. Report a leaked credential by revoking it at the source, not just deleting it from Git history.

## Current bootstrap state

The private repository [tubigbe/libcal-booking](https://github.com/tubigbe/libcal-booking) exists on `main`, was initialized by tubigbe, and its offline-tests workflow passes. Mar (`keziamarche`) accepted the **Write** collaborator invitation. Her first contribution, under `mar/readme-usage`, rewrote the user-facing README around installation, usage and final result; tubigbe approved and merged PR #1, and commit `ad0d202` is attributed to `keziamarche` on `main`. On this Windows machine the GitHub CLI is the WSL install `/home/chenyoo/.local/bin/gh`; the dual-account helper `~/.git-acc/git-acc.sh` maps `chen` to `tubigbe` and `gu` to `keziamarche`, so Windows shells should use that helper rather than looking only at the Windows PATH.
