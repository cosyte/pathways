# AGENTS.md

Pathways is our code-first healthcare integration engine for Node.js: channels are YAML files,
transforms are TypeScript, and a `pathways` command runs and tests them. It is published to npm as
`@cosyte/pathways` under MIT. Code is in `src/`, tests in `test/`, the starter project
`pathways init` writes in `templates/starter/`, and the docs.cosyte.com pages in `docs-content/`.
The example projects are in `examples/`, each with a page `docs-content/example-<name>.md` whose
part from "## Expected output" on `pnpm docs:examples` writes; `test/examples.test.ts` runs each one
and fails when a page no longer matches its example.

## Build and test

Node 24 or later, and the pnpm version `packageManager` in `package.json` pins (10.34.5).

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm test
```

The storage, engine and operator tests run on SQLite, and on PostgreSQL, MySQL, MariaDB, and SQL
Server when an administrator's URL for each is set (`PATHWAYS_TEST_POSTGRES_URL` and the like). CI's
`databases` workflow runs one job per server. The SFTP location runs against a stand-in for the
`ssh2` package everywhere, and against OpenSSH's own server where `PATHWAYS_TEST_SSHD` names the
`sshd` binary: CI's `sftp` workflow sets it. The S3 and Azure Blob locations run against a store in
memory everywhere, and against LocalStack's S3 and Azurite where `PATHWAYS_TEST_S3_ENDPOINT` and
`PATHWAYS_TEST_AZURITE` are set: CI's `object-stores` workflow starts both and sets them. The crash tests in `test/fault-points.test.ts`, and in
`test/sftp-crash.test.ts` against that server, kill a real `pathways` process at the named points in
`src/fault-points.ts`, which do nothing unless
`PATHWAYS_TEST_FAULT_POINT` is set; a test for a new crash window adds a point there.

## The gate

Run these from the repo root, in this order, before you push. It is what CI runs: the first nine
in `ci / verify` on Linux on Node 24 and 26 and in `systems / verify` on Windows and macOS on
Node 24, then `pnpm test:perf` in `ci / scaling-gate`, `pnpm quality:check` (after
`pnpm test:coverage`) in `ci / coverage-ratchet`, `pnpm mutate changed` and `pnpm quality:mutation`
in `ci / mutation`, `pnpm check:docs-reference` in `docs-reference`, and the last three as
workflows of their own. The build, test, lint, typecheck
and format scripts delegate to `cosyte-process` from `@cosyte/process`, which owns the tool
versions; `pnpm test` also runs `pnpm check:process`, its wiring check.

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm lint
pnpm format:check
pnpm phi-scan
pnpm test
pnpm test:coverage
pnpm build
pnpm attw
pnpm test:perf
pnpm quality:check --base origin/main
pnpm mutate changed --base origin/main
pnpm quality:mutation --base origin/main
pnpm check:docs-reference
pnpm check:no-emdash
pnpm check:no-internal-refs
pnpm check:claude-card
```

CI also installs the packed package and runs it on all three systems (`tarball-smoke`, which
`scripts/tarball-smoke.ts` runs), runs the storage, engine and operator tests on each database
server (`databases`, with the URLs above), and builds and runs the Docker image (`docker.yml`). Each
needs what a workstation may not have, so set the URLs or run Docker to run them yourself.

The em-dash gate also reads the pull request title, body, and commit messages: pipe each through
`pnpm check:no-emdash --stdin <label>` before you open one.

## Rules

- Explanation of how something works belongs in `docs-content/`, the pages docs.cosyte.com renders,
  not in this file or in a comment.
- Synthetic data only. Pathways moves messages that carry patients' identities and records, so real
  patient data never enters this repository: not in a fixture, a test, a log, or an issue. Fixtures
  come from `@cosyte/synth` or are written by hand, and `pnpm phi-scan` checks every commit.
- No file states which checks a ruleset requires: read them with
  `gh api repos/cosyte/pathways/rules/branches/main`.

### Schema steps

Every schema step, in `migrations()` in `src/storage/store.ts`, carries a tag, and the type refuses one
without:

- `expand` adds only (a table, a column that may be null, an index), so the version before keeps
  running on the schema after it. Pathways applies expand steps when it opens a database.
- `contract` removes or changes what an older version reads, and names `minEngine`, the oldest
  version that runs once it is applied. Only `pathways migrate --contract` applies it.

MySQL and MariaDB commit each change to a table by itself, so a step can be cut off half made and run
again from its start. Every change in a step goes through `once` (`changeOnce` in
`src/storage/change-once.ts`), which passes over one that is there already and refuses a kind it
cannot check, and every update of rows leaves the same rows when it runs twice.
`test/schema-restart.test.ts` cuts an upgrade off after each statement, on every database, and holds
the result to the statements the releases ran: a released step's statements are added to
`test/fixtures/released-schema-steps.json`, which is never edited otherwise.

A release's code runs on its schema both before and after its own contract steps: code stops reading
a column in one release, and a contract step in a later one drops it. A step that has shipped is
never edited; a change is a new step, numbered after the last. Start applies expand steps that come
after a contract step it skipped, so an expand step never depends on an earlier contract step (it
does not re-add a dropped column or reuse a dropped index's name), and a later release's code still
runs when an earlier release's contract steps were never applied. Each step records itself in
`schema_info`; `test/schema-versions.test.ts` and `test/schema-steps.test.ts` hold the gate to this on
every database.

## Contributing

See [CONTRIBUTING.md](https://github.com/cosyte/.github/blob/main/CONTRIBUTING.md).
