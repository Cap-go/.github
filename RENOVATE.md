# Renovate presets

## Base preset

Use the shared preset in a repo's `renovate.json`:

```json
{
  "extends": ["github>Cap-go/.github:renovate-config"]
}
```

### Automerge policy

The base preset automerges only:

- patch updates, as PRs
- minor updates, as PRs
- lockFileMaintenance, as a branch

It never automerges major, pin, pinDigest, digest, replacement, rollback, bump or lockfileUpdate updates, or any update type Renovate adds later. A group that mixes an allowed update with a disallowed one (for example minor plus major) does not automerge, because Renovate only automerges a group when every update in it allows automerge.

The policy is three package rules at the end of the preset:

1. a catch-all rule (`matchJsonata: ["true"]`) that sets `automerge: false` for every update, so unknown update types fail closed
2. a rule that sets `automerge: true` for `patch`, `minor` and `lockFileMaintenance`
3. a rule that sets `automerge: false` again for `major`, `pin`, `pinDigest`, `digest`, `replacement`, `rollback`, `bump` and `lockfileUpdate`

Every rule also sets `ignoreTests: false`, `platformAutomerge: false` and `internalChecksAsSuccess: false`. Package rules are applied after top level settings and after nested update type blocks such as `major` or `lockFileMaintenance`, so a consumer that sets `automerge`, `ignoreTests`, `platformAutomerge` or `internalChecksAsSuccess` to `true` in those places does not change this policy.

### When Renovate merges

With `ignoreTests: false` and `platformAutomerge: false`, Renovate merges by itself on a later run, and only when the branch status is green. Renovate cannot read branch protection or rulesets, so it does not know which checks are required. It looks at every commit status and check run reported on the branch:

- any failing check: red, no merge
- any check still pending or in progress: yellow, no merge
- no checks reported at all: yellow, no merge
- only Renovate's own `renovate/*` statuses (such as `renovate/stability-days`): yellow, no merge, because `internalChecksAsSuccess` is `false`
- every reported check passed: green, merge

Renovate counts a check run that ends as `skipped` or `neutral` as passing. A skipped CodeRabbit check or a neutral cubic check can therefore turn a branch green when no other check is pending or failing.

## Repos without CI

When a repo's Renovate branches report no checks at all, Renovate never sees a green status and never automerges there. Its Renovate PRs stay open for a human. A repo without workflows (for example captern) is in this state only while no third-party app reports checks on its branches; apps such as Socket, CodeRabbit or cubic can still report checks on a repo that has no workflows. With `automergeType: "branch"`, lockFileMaintenance falls back to opening a PR after `prNotPendingHours`.

The remaining gap is third-party checks. A passing, skipped or neutral check from an app such as Socket, CodeRabbit or cubic makes the branch green even if the repo has no build or test CI, and Renovate will then automerge patch, minor and lockFileMaintenance updates. Renovate has no option to require a specific check name or a minimum number of checks. A repo in that situation must turn automerge off by adding the `disable-automerge` preset after the base one:

```json
{
  "extends": [
    "github>Cap-go/.github:renovate-config",
    "github>Cap-go/.github:disable-automerge"
  ]
}
```

The order matters: `disable-automerge` must come after `renovate-config`. Package rules run in `extends` order, so if `disable-automerge` is listed before the base preset, the base preset's rules run last and turn automerge back on. That fails open: patch, minor and lockFileMaintenance still automerge.

The safest setup for any repo is real CI on pull requests, ideally made a required status check through branch protection or a ruleset, so that GitHub also refuses a merge that skipped it.

## Caveat: consumer packageRules win

A consuming repo's own `packageRules` are applied after the shared presets, so they can override them. A consumer rule with `automerge: true` and no `matchUpdateTypes` automerges every update type, majors included. If a repo adds its own automerge rule:

- restrict it with `"matchUpdateTypes": ["patch", "minor"]`
- never set `ignoreTests`, `platformAutomerge` or `internalChecksAsSuccess` to `true`
- only add it when the repo has real CI that reports checks on Renovate branches

## Validation

Every preset is checked on pull requests with:

```sh
npx --yes --package renovate renovate-config-validator --no-global <file>
```
