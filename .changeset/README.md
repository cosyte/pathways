# Changesets

[Changesets](https://github.com/changesets/changesets) drives the version bump and the publish for
`@cosyte/pathways`, through `.github/workflows/release.yml`. Add one for every change to anything
in the npm tarball: `src/`, `README.md`, the starter in `templates/`, or a `package.json` field npm
shows. A change to `docs-content/`, tests, CI, or scripts gets none, and an empty changeset is never
written.

```bash
pnpm changeset
```

Every changeset is a `patch`, whatever it carries: a fix, an addition, or a break. Its first
sentence becomes one line of the GitHub release, so it stands alone, says what changed for a user,
and is at most 400 characters. No line starts with `#`.

A change a caller must act on (a renamed or removed export, option, or code) has a paragraph of its
own that opens `What a caller must change:` and says what to edit. A change that needs nothing from
callers carries no such paragraph.

Once a changeset is on `main`, the release workflow opens a "Version Packages" pull request. Nothing
is published until that pull request merges and a reviewer approves the `release` environment.
That pull request fails `test/release-status.test.ts` until every item it releases has moved from
the README's "In the next release" up to "What the latest release ships". Once that pull
request has consumed every changeset, the "In the next release" section may be left empty or
removed; while any changeset is pending, it lists at least one item.
