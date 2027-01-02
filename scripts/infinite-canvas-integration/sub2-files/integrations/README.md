# Third-party integration

`integrations/infinite-canvas` tracks [basketikun/infinite-canvas](https://github.com/basketikun/infinite-canvas) as a Git submodule.

- Upstream license: AGPL-3.0
- Build and typecheck both supported upstream layouts: `scripts/build-infinite-canvas.mjs`
- Local integration patches: `scripts/apply-infinite-canvas-patches.mjs`
- Standalone release synchronization: `scripts/sync-infinite-canvas.mjs` (`--check` or `--apply`)
- Sub2 embedding integration: `scripts/apply-sub2-infinite-canvas-integration.mjs`
- Deployment and upgrade guide: `docs/infinite-canvas.md`

Do not commit local edits inside the submodule. Update the submodule pointer, apply the adapter in a disposable worktree, run all checks, and merge through the automated upgrade pull request.

Canvas v1 uses the upstream pnpm workspace and native channel groups. The legacy Canvas 0.x CLI Agent protocol and English locale module were removed upstream; they are not reintroduced by the integration.
