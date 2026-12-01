# CLAUDE.md (civic-hub)

civic-hub is the Civic Hub **space type and its deployments**. It runs on the Mosaic Space Kernel from
[Mosaic-Foundation/mosaic-kernel](https://github.com/Mosaic-Foundation/mosaic-kernel), pinned by commit in
`kernel.json`. Read this before changing any file. How the sync works: `docs/KERNEL-SPLIT.md`.

## Which repository to edit

| The change touches | Edit in |
| --- | --- |
| Engine, UI, SDK, conformance, any plugin (`packages/`, `features/`), migrations, catalog entries, tests | mosaic-kernel |
| Civic Hub words, colours, sample templates, seeds (`spaces/civic/`) | civic-hub |
| Generated `config/` files, hubs, jurisdictions, legal pages | civic-hub |
| Vendors behind the adapters (`src/hosting/`), Vercel functions and routes (`api/`, `vercel.json`) | civic-hub |
| CI workflows, release scripts, runbooks | civic-hub (the kernel has its own CI) |
| Which kernel this hub runs | civic-hub, `kernel.json` `commit` |

civic-hub owns only the `deploymentSlots` in `kernel.json` plus files only it has (runbooks, `HANDOFF.md`, release and
Vercel scripts, `kernel.json`, `scripts/kernel-sync.mjs`, `docs/KERNEL-SPLIT.md`, `docs/RELEASE-CHECKS.md`,
`tests/unit/releaseCatalogGuard.test.ts`, this file).

**Everything else in this checkout** (`src/` apart from `src/hosting/`, `ui/`, `kit/`, `packages/`, `features/`,
`tests/`, `supabase/migrations/`, most `scripts/`, `package.json`, the lockfile) is laid down by
`node scripts/kernel-sync.mjs` and is git-ignored. An edit there does not show in `git status` and is overwritten by
the next sync. Make it in mosaic-kernel.

"Kernel repo" is not the same as "kernel". The kernel proper is identity, security and interoperability. The
mosaic-kernel repo also holds the engine, the web app, the SDK and every plugin, because no plugin has been named
civic-only yet. All plugins stay there until after the Floyd launch (Adam, Dec 1 2026).

A change to a plugin plus Civic Hub's words is two PRs: the kernel PR first, then a civic-hub PR that moves the pin and
carries the civic-hub side.

## The loop for a kernel change

1. Branch in a mosaic-kernel clone (`~/Developer/mosaic-kernel` on Adam's Mac). Run its tests there.
   `npm run catalog:add` for a plugin version runs there too, never here.
2. Open the PR in mosaic-kernel. Adam merges it.
3. Here, on a branch: set `kernel.json` `commit` to the **merge commit on mosaic-kernel `main`**, then
   `node scripts/kernel-sync.mjs && npm ci`.
4. If `npm run plugins:sync` changes anything (a new plugin, a plugin's file list, a route), commit the regenerated
   `config/` and `vercel.json` here, and update the kernel's test copy of them in a kernel PR so the two stay alike.
   CI's "Plugin lists current" step fails when this is missed.
5. civic-hub PR. Adam merges, then `./scripts/release.sh dev` and approves new plugin versions in the dev console.

To try an unmerged kernel commit locally, commit it in the clone, point `kernel.json` at it and run
`KERNEL_DIR=~/Developer/mosaic-kernel node scripts/kernel-sync.mjs`. Don't commit that pin. The sync reads the commit,
not the clone's working tree.

## Traps

- **Pin only merged kernel commits.** A squash or rebase can make a branch commit disappear, and Vercel and CI download
  by commit.
- **After pulling civic-hub, sync first** (`node scripts/kernel-sync.mjs`), before `npm ci`, tests or `release.sh`.
  Without it, `db-push` finds no migrations. Check the tree matches the pin with `node scripts/kernel-sync.mjs --check`.
- **Two kernel PRs that both change the lockfile conflict.** Merge one, then update the other from `main`.
- **Root file collisions.** The sync skips the deployment slots and the `kernelOnly` list, nothing else. A new
  top-level file in the kernel with the same name as a civic-hub file (like this `CLAUDE.md`) must go on `kernelOnly`
  in the same round, or the sync overwrites the civic-hub file.
