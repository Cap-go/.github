# Renovate presets

## Base preset

Use the shared preset in a repo's `renovate.json`:

```json
{
  "extends": ["github>Cap-go/.github:renovate-config"]
}
```

The shared presets do not automerge on their own. Every update type (major, minor, patch, lockFileMaintenance, pin, digest, replacement, rollback, bump and the rest) gets `automerge: false`, `ignoreTests: false` and `platformAutomerge: false` from the base preset's last package rule. That rule overrides a repo's top level and nested settings such as `automerge`, `major.automerge`, `lockFileMaintenance.automerge` or `ignoreTests`.

### Caveat: consumer packageRules win

A consuming repo's own `packageRules` are applied after the shared presets, so they can override them. A consumer rule with `automerge: true` and no `matchUpdateTypes` automerges every update type, majors included. If a repo adds its own automerge rule:

- restrict it with `"matchUpdateTypes": ["patch", "minor"]`
- never set `ignoreTests` or `platformAutomerge` to `true`
- only add it when the default branch requires status checks, as described below

## Opt-in automerge for repos with required CI

Renovate cannot read branch protection. With `platformAutomerge: false` it waits until every status check and check run on the branch is green, but it treats any reported check as enough, required or not, so it cannot tell whether a repo really has required CI. Automerge is therefore opt-in.

Only opt in after the repo's default branch requires status checks to pass, through branch protection or a ruleset. A repo with no CI, or with CI that is not configured as required status checks, must not opt in. Then add the second preset after the base one:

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

The same caveat applies with the opt-in preset: the consuming repo's own `packageRules` still run after it and can enable automerge for majors or set `ignoreTests` or `platformAutomerge` to `true`. Opting in is only safe while the repo's own rules follow the restrictions above.

## Validation

Every preset is checked on pull requests with:

```sh
npx --yes --package renovate renovate-config-validator --no-global <file>
```
