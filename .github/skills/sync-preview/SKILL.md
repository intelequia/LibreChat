---
name: sync-preview
description: 'Update the Intelequia LibreChat sync branch and merge it into preview. Use when asked to sincronizar sync con preview, actualizar la rama sync, fusionar sync, resolve upstream conflicts, or verify translations, branding, Microsoft login, metrics and deployment after this merge.'
---

# Sync LibreChat into Preview

Bring the agreed `sync` head into `preview` without losing Intelequia behavior. Follow [AGENTS.md](../../../AGENTS.md) for merge, testing and workspace rules. Keep this workflow specific to the fork: do not merge straight from upstream `dev` or `main`, or treat a sync as permission to deploy or push.

## 1. Update and inspect `sync`

1. Check `git status --short --branch`, the current branch and any `MERGE_HEAD`. If `sync` is already being merged into `preview`, verify the incoming SHA and continue from that state. Do not start a second merge, reset user changes, or stage unrelated work. If existing changes overlap and cannot be separated, ask before proceeding.
2. Fetch `origin`. Check `sync...origin/sync` and `preview...origin/preview` with `git rev-list --left-right --count`. In a clean worktree, update each branch with `git merge --ff-only origin/sync` or `git merge --ff-only origin/preview` from its respective branch. Stop on unexpected local-only commits or divergence; do not rebase or force-push to solve it. If `origin/sync` is not the agreed source or snapshot, confirm its source before importing a different ref.
3. Record the original `preview` SHA and the incoming `sync` SHA. Use `git log --oneline preview..sync` and `git diff --stat preview...sync` to identify user-visible changes, removals, dependency upgrades, migrations and config changes. Read changes on both sides from `git merge-base preview sync` for areas the fork owns. Separate changes that ship with the merge from local deployment settings.

## 2. Merge and preserve fork behavior

From `preview`, run `git merge --no-ff --no-commit sync` for a new merge so it can be inspected before committing. Use `git diff --name-only --diff-filter=U` and compare the base, `preview` (ours) and `sync` (theirs) for each conflict. Resolve at the abstraction that now owns the behavior; follow moved code rather than restoring removed modules or taking either side wholesale. Inspect cleanly merged changes in the following areas, too:

| Area | Preserve and verify |
| --- | --- |
| Branding and banner | Keep Intelequia's header, logos and banner. The outer layout in [routes/index.tsx](../../../client/src/routes/index.tsx) owns `h-dvh`; the flex wrapper needs `min-h-0` and the inner [Root](../../../client/src/routes/Root.tsx) fills its parent with `h-full`. Giving both shells a viewport height adds outer scroll. Keep the [banner](../../../client/src/components/Banners/Banner.tsx) from shrinking, preserve its height cap and keep the composer visible on mobile and desktop. |
| Microsoft sign-in | Keep the popup flow, provider branding and identity/email binding before persisting Microsoft Graph tokens. Check the real chat callback `/oauth/openid/callback` separately from admin sign-in. Do not work around a proxy/session problem by weakening cookie settings or token checks. |
| Admin panels | Keep the Intelequia admin integration and upstream Admin Panel wiring separate. Check links, authorization, Event Connections and internal service URLs. Do not swap `ADMIN_PANEL_URL` with `INTELEWRITER_ADMIN_PANEL_URL` or remove one because both are configured. |
| Telemetry and accounting | Preserve [App Insights event and token tracking](../../../api/utils/intelequia/appInsights.js) as usage collection moves upstream. Trace model attribution, spend and duplicate recording, including stream and agent paths. Do not replace App Insights with Insights, or treat scrape metrics as a UI dashboard. |
| Upstream removals | Keep intentional removals rather than recreating dead wiring. The previous sync accepted removal of the OpenAI/Azure Assistants API, not the current Agents controls. Remove its orphaned imports, routes and UI where relevant; confirm unexpected removals with the user. |
| Dependencies and data | Compare the manifests, lockfile, upgrade notes and base image. A driver or ODM upgrade is not a MongoDB server upgrade. Preserve upstream dependency alignment, not an incompatible fork-only pin. Surface any required migration and its rollout impact; do not run it against existing data as part of the merge. |

Watch for duplicate declarations after combining both sides of legacy wiring (for example, [ToolService](../../../api/server/services/ToolService.js)). Put new backend behavior in `packages/api` and database-specific logic in `packages/data-schemas`. Stage only resolved and intended changes. Verify `git ls-files -u` is empty before moving on.

## 3. Complete Spanish translations

After the final English catalog is merged, use the fork's [translation audit](../../../scripts/audit-translations.mjs) from the repo root:

```bash
npm run audit:translations
npm run audit:translations -- --azure --translate-missing
npm run audit:translations
```

- The first command is read-only. Run the Azure command only when keys are missing and the configured translation deployment is available for this work. It writes the [Spanish catalog](../../../client/src/locales/es/translation.json); use `--limit 1` for a small trial or `--translation-output` for a separate draft. Never print credentials or send user data to the translation service.
- Verify zero missing Spanish keys and unchanged interpolation markers, and compare the parsed catalog against its pre-generation state: existing translated values must remain intact. Review a sample of new strings for meaning and terminology. Retain fork-only Spanish keys and other locales rather than deleting audit extras or copying English as a fallback. The upstream [Locize workflow](../../../.github/workflows/locize-i18n-sync.yml) is separate.
- If Azure is unavailable, report the remaining count and why. Do not mark the catalog as complete or edit unrelated locale files to make the audit pass.

## 4. Run focused checks

Rebuild dependency packages if the tests need their current exports (for example, `npm run build:data-provider`). Run the nearest Jest tests in their owning workspace, including failure paths where a merge touched authorization, configuration, accounting or data writes. Examples:

```bash
npm exec --workspace=./client -- jest --runInBand --runTestsByPath src/routes/__tests__/RootShell.spec.tsx
npm exec --workspace=./api -- jest --runInBand --runTestsByPath strategies/openidStrategy.spec.js utils/intelequia/appInsights.test.js
npm exec --workspace=./packages/data-schemas -- jest --runInBand --runTestsByPath src/methods/accessRole.spec.ts src/methods/session.upsert.spec.ts
```

- Also cover changed chat/Markdown, MCP or config behavior with their nearby tests; don't rerun unrelated suites just because the merge is large. Check the staged diff with `git diff --cached --check`. Run `npx tsc --noEmit` in changed workspaces and the repo's required gates unless the user explicitly limits them. A successful build is not a typecheck. `npm run lighthouse` is required by the repo for startup, auth, config, file or message loading changes. If a check is blocked (heap limit or missing browser libraries, for example), report what was actually verified and what remains.
- If runtime verification is authorized, check the header/banner/composer on desktop and mobile, complete Microsoft sign-in, open both panel links, and verify a chat records expected usage without duplication. Check the new Spanish copy against the rebuilt image, not the previous container. Distinguish an observed login redirect from a completed sign-in.

## 5. Diagnose known sync regressions

| Symptom | First check and resolution |
| --- | --- |
| Microsoft callback reports inability to verify request state | Check for the state/session cookie on the first HTTPS redirect and confirm the proxy replaces forwarded headers. The default [Compose](../../../docker-compose.yml) uses `TRUST_PROXY=0`; [deploy Compose](../../../deploy-compose.yml) uses `1`. For the fork's single trusted Nginx hop, use `TRUST_PROXY=1` in the local override only after confirming direct API access is blocked externally. Preserve HTTPS and `Secure`/`HttpOnly`; verify the callback with a real sign-in when authorized. |
| Repeated Mongoose warnings about `new` | Mongoose 9.13.3 warns for legacy options even when the query succeeds. Use `returnDocument: 'after'` for `new: true` and `'before'` for `new: false` in affected `findOneAndUpdate`, `findOneAndReplace` and `findByIdAndUpdate` calls. Keep the same filters, upserts and write concerns; check tests that assert driver options. Do not suppress the warning or change MongoDB server settings to fix it. |
| Metrics panel unavailable | Identify the actual screen and check the current schema and docs before editing config. `ENABLE_INSIGHTS` gates Insights; `METRICS_SECRET` protects Prometheus `/metrics`, not a screen; `interface.contextUsage` and `interface.contextCost` govern chat usage and cost display. This sync found no `interface.metrics` option. External admin metrics are a separate integration. |
| Build appears stuck after Vite's `built` line | Check the current step in the [Dockerfile](../../../Dockerfile): `npm prune --omit=dev` and `npm cache clean` run after the frontend. Check whether the active step advances before cancelling, rebuilding without cache or pruning host resources. |

## 6. Deploy or publish only when requested

- Keep `.env`, `librechat.yaml`, local Compose overrides, private Nginx config and credential material out of Git. Validate only the settings involved and do not print their secret values.
- The local `intelequia-config/scripts/deploy.sh` may be untracked. Check its current flags: the normal path should pull non-buildable images and run Compose with `--no-build --pull never`; it must reuse existing local images. Pass `--build` explicitly to rebuild the local API and InteleWriter admin images. The build path targets those services; Compose may start their dependencies. If Docker was intentionally stopped, leave it stopped unless asked to deploy.
- Before committing or pushing, review what is staged, ensure no unresolved entries remain and verify the target is `origin/preview`. Publish only with authorization, without force. Skip a local check or hook only on an explicit request for this run; never assume a previous exception still applies or bypass remote protection.
- Report the incoming `sync` SHA, the final `preview` SHA and push status, important upstream changes, fork fixes, translation counts, tests and checks skipped, and whether the running image includes the merge. Mention local-only settings or migrations the operator still needs to apply.
