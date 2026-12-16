# Contributing to Toolium Cucumber

## Branching model

- `dev` is the integration branch. Start feature and fix branches from
  `dev`, then open a pull request back to `dev`.
- `main` is the stable branch. Promote `dev` to `main` through a pull
  request using a merge commit. Keep both branches after the promotion.
- For an urgent stable fix that cannot include pending development changes,
  follow the [hotfix procedure](#corrections-and-the-next-cycle).

```text
feature/* or fix/* → PR → dev → promotion PR → main → stable release
```

Include the change, validation results, and any limitations in the PR
description. CI checks pushes and pull requests targeting `dev` and `main`.
Follow the PR template for review and code-owner requirements.

## Local development and VSIX builds

Use the Node version in `.nvmrc`. Run `npm ci` to install dependencies and
`npm test` to build and run the tests. Press F5 in VS Code to launch an
Extension Development Host with the
[sample feature](test/fixtures/observatory.feature).

Run `npm run test:vscode` to verify Python completion, feature diagnostics,
quick fixes, and resource navigation in an isolated VS Code instance. The
runner uses `code` on PATH. Set `VSCODE_EXECUTABLE` to use a specific CLI path.

Run `npm run package` to build a local VSIX in `dist/`. For a GitHub build,
open **Actions → Build dev VSIX → Run workflow** or run
`gh workflow run dev-vsix.yml`. GitHub enables manual runs after the workflow
file reaches the default branch. The workflow tests the checked-out `dev`
commit and keeps the `vsix-dev` artifact for 14 days.

## Release workflow

Use the [automated workflow](#automated-releases) for regular stable releases
when it is enabled. The [manual procedure](#manual-releases) covers releases
managed directly by the maintainer, including release candidates and hotfixes.
A tag identifies the exact commit. The GitHub Release adds release notes
and the VSIX built from that commit.

## Release permissions

Reserve write access to the upstream repository for the owner. GitHub users with
write access can create, edit and delete releases. Contributors work from forks
and submit PRs to `dev`. Review direct access, team access and installed apps
with write permissions in GitHub. Use a separate tag ruleset for `v*` to
restrict who can create or modify release tags.

You can also enable
[immutable releases](https://docs.github.com/en/code-security/concepts/supply-chain-security/immutable-releases)
to protect the published tag and attached files while the release exists.

## Manual releases

### Choose and prepare a version

Use tags named `vMAJOR.MINOR.PATCH`, for example `v1.2.0`. Following
[Semantic Versioning](https://semver.org/), increment MAJOR for incompatible API
changes, MINOR for compatible features, and PATCH for compatible fixes. Define
what compatibility means for your project; versions before 1.0 indicate initial
development. The `v` prefix belongs to the tag, not the version number itself.

1. Start a preparation branch from `dev`, for example `release/1.2.0`.
2. Update `VERSION`, `package.json`, both version fields in
   `package-lock.json`, and `CHANGELOG.md` together.
3. Open a PR to `dev`, wait for required checks and reviews, and have the designated
   maintainer merge it.
4. Open the promotion PR from `dev` to `main`. Review the complete release scope;
   the designated maintainer merges it once checks and review requirements pass.
5. Wait for all required CI jobs to pass on the resulting `main` commit. Record
   that exact commit SHA for tagging, even if `main` advances later.

Keep automatic head-branch deletion disabled for the permanent `dev` branch.
Merge commits help preserve shared history between repeated promotions.

### Create and push the tag

Run from the intended repository with a clean working tree. Replace the version,
repository name and commit placeholder throughout the examples. Confirm that
`origin` refers to the intended repository before pushing.

```sh
git remote -v
git status --short
git fetch origin main --tags

# Paste the full SHA of the main commit whose CI you verified.
release_commit=PASTE_VERIFIED_MAIN_COMMIT_SHA
git show --no-patch --format=fuller "$release_commit"
git merge-base --is-ancestor "$release_commit" origin/main
```

Stop if the ancestry check exits nonzero: the selected commit must be on `main`.
Confirm its version files and CI results, then create an annotated tag at that
explicit SHA. Do not rely on the currently checked-out branch or `HEAD`.

```sh
git tag -a v1.2.0 "$release_commit" -m "Release v1.2.0"
git show v1.2.0
git push origin refs/tags/v1.2.0
```

Push only the intended tag. A successful tag push does not certify CI and does
not trigger the included CI workflow, which runs on branch pushes and PRs.
Additional tag workflows, if added by a project, may run at this point.

### Publish a GitHub Release

Create a draft from the existing remote tag:

```sh
gh release create v1.2.0 \
  --repo YOUR_USER/YOUR_REPOSITORY \
  --verify-tag \
  --title 'v1.2.0' \
  --generate-notes \
  --draft
```

`--verify-tag` requires the remote tag to exist rather than letting the CLI create
one automatically. Open the draft in the repository's **Releases** page, review
its notes and comparison range, add migration instructions, and attach the VSIX.
Build it from the tagged commit with `npm ci` and `npm run package`. Review
the draft and publish it.

For later releases, optionally add `--notes-start-tag v1.1.0` to select the
previous release explicitly. Omit it for the first release.

### Prereleases

For a release candidate, use a distinct tag such as `v1.3.0-rc.1` at a verified
commit and add `--prerelease` to the draft creation command. The recommended
prerelease path is a verified `dev` commit; use `git fetch origin dev --tags` and
check ancestry against `origin/dev` instead of `origin/main`. Check CI for that
exact commit and follow the same tag and draft review steps.

A stable release still goes through the promotion PR to `main` and receives its
own stable tag. Do not move a release-candidate tag to the final commit.

## Corrections and the next cycle

Treat published tags and versions as permanent. If a published release contains
a defect, make a fix through PRs, rerun checks, and publish a new version such as
`v1.2.1`; do not force-update or reuse `v1.2.0`.

The normal fix route is a branch from `dev`, a PR back to `dev`, then promotion
to `main`. If `dev` already contains changes that must not ship in an urgent fix,
branch `hotfix/1.2.1` from `main` and open a PR directly to `main`. The designated
maintainer merges after required checks and reviews. Tag the verified resulting
commit, then synchronize the fix from `main` into `dev` through a PR before the
next promotion. This exception is compatible with the branch rules, which do not
restrict PR source branches. Include version and changelog updates in the fix PR.

Begin the next normal cycle from `dev`. Deliver any next-development-version
updates through a PR rather than a direct push. If a deployment needs rollback,
follow the project's deployment procedure; moving a Git tag is not a rollback.

## Automated releases

### Configure release automation

[`release.json`](release.json) lists `VERSION`, `package.json`, and
`package-lock.json` as version files. It runs `sh scripts/test.sh` and
`npm run package`, then collects the resulting VSIX from `dist/`.

Set the repository variable `RELEASE_AUTOMATION_ENABLED` to `true` and configure
`RELEASE_APP_CLIENT_ID` and `RELEASE_APP_PRIVATE_KEY` for the release GitHub App
before using automated stable releases.

### Publish and retry

1. Work from `dev` and merge changes back into it. Add release notes to the
   first `## Unreleased` section in `CHANGELOG.md`. The versioned form
   `## 1.1.0 (Unreleased)` is also accepted.
2. For a minor release, prepare `1.1.0-dev.0` in a PR to `dev`. For a major
   release, prepare `2.0.0-dev.0`. Set the same version in `VERSION`,
   `package.json`, and both version fields in `package-lock.json` (the top-level
   version and the root package version). The next development versions after
   release are `1.1.1-dev.0` and `2.0.1-dev.0`, respectively.
3. Merge a PR from the same repository's `dev` to `main` using **Create a
   merge commit**. The workflow builds and tests the stable commit on a
   read-only runner. A separate job uses the App to push the stable commit and
   its tag atomically, publish the release with its assets, and fast-forward
   `dev` to the next patch cycle.

If a run fails because the promoted commit has mismatched version files,
correct them on `dev` and merge a new promotion PR. A rerun still checks the
original commit. For a transient failure, rerun the original workflow. The
existing tag must point to the stable commit for that promotion. The workflow resumes a draft or verifies
an already published release. If `dev` advanced independently, synchronize the
stable commit and update the version and changelog via a reviewed PR. Keep
promotion PRs sequential until the previous release has synchronized `dev`.

## Publish to Visual Studio Marketplace

Create a Trusted Publishing policy for the Marketplace publisher
`manon42bcn` with repository owner `manon42bcn`, repository
`toolium-cucumber`, workflow `publish.yml`, and an empty environment.
GitHub Actions exchanges its OIDC token for a short-lived Marketplace
credential.

Publishing a stable GitHub release automatically publishes the same tested
VSIX asset to the Marketplace. The Marketplace workflow checks the asset's
publisher, extension name, and version against the release. It skips versions
already published to the Marketplace. Marketplace failures can be retried
independently of the GitHub release.

To publish an existing stable release, open **Actions → Publish to Visual
Studio Marketplace → Run workflow**, select `main`, and enter the tag.

## Preview and publish the landing page

The Spanish and English pages live in `site/index.html` and
`site/en/index.html`. Build the same static artifact used by GitHub Pages
and preview it under the project's URL path:

```sh
pages_preview=$(mktemp -d)
sh scripts/build-pages.sh "$pages_preview/toolium-cucumber"
python3 -m http.server 8000 --bind 127.0.0.1 --directory "$pages_preview"
```

Open [the Spanish page](http://127.0.0.1:8000/toolium-cucumber/) or
[the English page](http://127.0.0.1:8000/toolium-cucumber/en/). The build
copies the landing pages, demo GIFs, and screenshots into the artifact. It
also queries Visual Studio Marketplace for the latest stable extension
version, so building the landing page requires network access.

In GitHub, set **Settings → Pages → Build and deployment → Source** to
**GitHub Actions**. The **Deploy landing page** workflow publishes site
changes from `main` and refreshes the version after a successful Marketplace
publication workflow. You can also run it manually from `main`.

## References

- [Git annotated tags](https://git-scm.com/docs/git-tag)
- [GitHub CLI release creation](https://cli.github.com/manual/gh_release_create)
- [Semantic Versioning](https://semver.org/)
- [Visual Studio Marketplace Trusted Publishing](https://code.visualstudio.com/api/working-with-extensions/publishing-extension#publish-with-github-actions-and-trusted-publishing)
