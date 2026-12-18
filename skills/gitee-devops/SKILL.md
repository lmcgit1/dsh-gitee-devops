---
name: gitee-devops
description: Use when the user wants to open the Gitee DevOps panel in DeepSeek Harness, push local changes to remote and create a PR via gitee-cli, match current feature to a Team sprint story and log work hours with preset fields, or check CI/CD pipeline latest build numbers.
---

# Gitee DevOps Workflow

This plugin bridges DeepSeek Harness with `gitee-cli` and persists user preferences (active tenant/space, preferred repo, active pipeline, and Team worklog presets) in `~/.dsh/gitee-devops/preferences.json` (or the configured `dataDir`).

The visual panel is the original Gitee DevOps UI from Antigravity. In DeepSeek Harness it is opened by clicking **Gitee DevOps** in the left sidebar; `open_devops_panel` refreshes the shared snapshot context for the agent but does not itself switch the UI.

This DSH host does not expose the MCP Apps `ui/message` bridge. In the panel's AI-match execution settings, the chat-Agent and background-Antigravity options therefore fall back to the direct model API (when a key is configured) or to local rules; use `direct_api` when you want predictable model summarization.

## Core Workflow Rules

1. **Always check solidified preferences first**
   Before running Code, Team, or Pipe actions in chat, call `get_devops_preferences` (or `open_devops_panel` to refresh the snapshot) to read the user's active tenant, space (`spaceUuid` / `workspaceKey`), preferred repository (`-R`), and saved `worklogPreset`.
   - If the CLI is not logged in or tenant/space is unset, tell the user to open **Gitee DevOps** in the DeepSeek Harness left sidebar and finish the 3-step onboarding flow in the panel.

2. **Code & PR Automation (`push + PR`)**
   When the user asks to push code and create a PR:
   1. Call `git_auto_pr_prepare` on the target workspace directory to inspect branch, status, unpushed commits, and diff summary.
   2. Draft a concise commit message (if there are uncommitted changes) and a structured PR title + description (linking any matched Team Story key if available).
   3. Call `git_push_and_create_pr` to commit (when needed), push the current branch to `origin`, and run `gitee code pr create -R <repo> ... --json`.
   4. Report the created PR number and URL, and call `open_devops_panel` if appropriate so the shared snapshot reflects the latest state; the user can view it in the Gitee DevOps sidebar panel.

3. **Team Sprint Story Matching & Task Worklog Flow (`gitee team`)**
   When the user asks to identify daily/weekly work, match Stories, or log work hours:
   1. Read `teamSettings` (`worklogMode`: `daily` or `weekly`) and `teamTaskDefaults` from `get_devops_preferences`. Call `team_collect_today_activity` to gather local Git commits and commit diff stats (for today in `daily` mode, or Monday-to-now in `weekly` mode; inspect `git show <sha>` in `repoRoot` if deeper code context is needed).
   2. Call `team_list_sprint_stories` (selecting the current sprint by date range) to list Stories in the active sprint:
      - In **`daily`** mode: match 1–3 candidate Stories and generate concise Task titles (`1` person-day today).
      - In **`weekly`** mode: **merge commits under the same Story (or on the same single day) into ONE Task card** instead of splitting commits 1-for-1 into cards! Respect `elapsedWorkdays` and actual commit dates up to `today` (never fabricate future dates past `today` or split Monday's commits across Tue–Fri; e.g., on Monday with `elapsedWorkdays = 1`, generate 1 card for `[monday, monday]` with `1` person-day; on Friday across multiple distinct Stories, split 1–3 cards summing to `5` person-days).
   3. Call `team_stage_task_draft` (passing `mode`) so candidate pills or weekly Task checklist cards auto-populate the shared state. Tell the user to open the Gitee DevOps panel from the left sidebar for visual confirmation.
   4. Once confirmed (or when asked to submit in chat), call `team_create_task` for each task with `parentKey` set to its Story and `autoTransitionToCheck: true` to fill defaults, Planned+Actual dates/workload, and transition to **「工时核对中」**.

4. **CI/CD Pipelines (`gitee pipe`)**
   To inspect a pipeline's latest build number or recent build history, prefer `pipe_get_latest_runs` (or `gitee pipe run list <pipeline-id> --limit 10 -o json`).
