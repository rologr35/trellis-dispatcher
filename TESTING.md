# Testing

The project's test rungs, from the cheapest to the most expensive. `trellis sync` writes the table from the `[rung]` sections of `trellis.config`; a "no" in the "Claude runs it" column becomes a `deny` in `.claude/settings.json`.

<!-- trellis:rungs -->
| Rung | Command | Claude runs it | On every PR | Proves | Off until |
|---|---|---|---|---|---|
| unit | `npm test` | yes | yes | Each module against fakes of GitHub, of the routines and of the store, with no network. |  |
<!-- /trellis:rungs -->

## Base rules

- Never against production.
- A test touches no network that does not belong to it: external services are replaced at the edge.
- No quarantine for flaky tests: a flaky test is fixed, or deleted with the code it covers.
- Coverage is honest: a test that cannot fail does not count.
- Every new test is seen failing before it is seen passing.
- The tests of a rung that no pull request runs at least compile or are analyzed in the pull request's rung, and the pull request body says which rung is left waiting.

## Rungs

### unit

- What it proves: each module against fakes of GitHub, of the routines' `/fire` and of the event store, with no network.
- What it does not prove: a real deploy, the real GitHub API, the real routines.
- When a new test goes here: always; it is the only rung.

## Where does a new test go?

Beside its module, `src/<module>.test.ts`. A case that needs a request to the Worker builds it with the builders of `src/testing/`.
