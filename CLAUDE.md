# @cosyte/pathways

Pathways, our code-first healthcare integration engine, published to npm as `@cosyte/pathways`
under MIT. Channels are YAML files, transforms are TypeScript, and a `pathways` command runs and
tests them. This repository is public. It started from scratch on 2026-11-07.

@AGENTS.md

## Gate

The gate is under `## The gate` in AGENTS.md, in the order CI runs it. In a checkout where `.git`
is a file (a worktree or a submodule), set `SKIP_INSTALL_SIMPLE_GIT_HOOKS=1` before `pnpm attw`,
or the hook installer's error lands in its JSON (#1). Before and after a change that could move
throughput, run `pnpm bench`; both numbers go in the PR.

## Hazard

Pathways moves PHI-bearing messages between clinical systems. A routing or transform defect corrupts
patient data in flight or sends it to the wrong system, and a lost or reordered message can leave a
receiver with the wrong picture of a patient. Keep message text out of logs, errors and CLI output.

## Rules

Each with its PRs; the comments at the code it guards give the reasons.

- Check contexts are names a ruleset holds: never rename a workflow or job, drop a matrix value,
  or move a step out of the jobs `ci / verify` waits for. Node 24 or later; `test/package.test.ts` holds the matrix
  to it (#1).
- Fixtures are synthetic only. Logs, errors, CLI output, hook events and the health body carry ids,
  counts and codes, never a message's content, an error's own text or a source file name
  (#1, #5, #10, #15).
- A message is stored before its source acknowledges it, one store runs on all four databases, and
  each transaction writes before it reads (#5, #16, #17).
- Every body and error text reaches storage through the codec in `src/encryption/`, on a store from
  `openStore` (#14, #15, #16, #17).
- Every endpoint runs TLS unless its block says `plaintext: true`, and secrets are read at start,
  never from the YAML (#10, #12).
- The audit log is append-only: `test/store-operator.test.ts` fails on any update or delete (#16).
- `src/engine/worker-entry.ts` stays self-contained, no entry has a top-level `await`, and the gate
  runs `pnpm attw`, never bare `attw` (#1, #5).
- `prepare` sends simple-git-hooks' output to stderr (`1>&2`): on stdout it lands inside
  `npm pack --json`, and the attw gate refuses to read it (#1).
- The worker loads its format's parser with `import()` on first use; user modules load in the main
  thread with a plain `import()` (#11, #15).
- We never call Pathways HIPAA or HITRUST compliant or certified: it is built to the controls (#1).
- The starter ships in the tarball with no README, and the `Dockerfile` pins every image by
  digest (#1, #9).
