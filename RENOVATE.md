# Renovate presets

## Base preset

Use the shared preset in a repo's `renovate.json`:

```json
{
  "extends": ["github>Cap-go/.github:renovate-config"]
}
```

The base preset never automerges. Every update type (major, minor, patch, lockFileMaintenance, pin, digest, replacement, rollback, bump and the rest) gets `automerge: false`, `ignoreTests: false` and `platformAutomerge: false` from its last package rule, so a repo level `automerge` or `ignoreTests` setting does not turn automerge on by accident.

## Opt-in automerge for repos with required CI

Renovate cannot read branch protection. With `platformAutomerge: false` it waits until every status check and check run on the branch is green, but it treats any reported check as enough, required or not, so it cannot tell whether a repo really has required CI. Automerge is therefore opt-in.

Only opt in after the repo's default branch requires status checks to pass, through branch protection or a ruleset. Then add the second preset after the base one:

```json
{
  "extends": [
    "github>Cap-go/.github:renovate-config",
    "github>Cap-go/.github:automerge-with-required-ci"
  ]
}
```

With the opt-in preset:

- patch and minor updates automerge as PRs once all checks pass
- lockFileMaintenance automerges as a branch once all checks pass
- major updates and every other update type never automerge
- `ignoreTests` stays `false` and `platformAutomerge` stays `false`, so Renovate itself waits for green checks
- a group that mixes a major with other updates does not automerge

The order matters: the opt-in preset must come after the base preset.

## Validation

Every preset is checked on pull requests with:

```sh
npx --yes --package renovate renovate-config-validator <file>
```
