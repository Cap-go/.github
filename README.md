# Capgo

Welcome! This repository contains community health files for the @Cap-go organization.

> **Note**: Learn more about [community health files](https://docs.github.com/en/communities/setting-up-your-project-for-healthy-contributions/creating-a-default-community-health-file) for GitHub

## Renovate

This repository also hosts the shared Renovate presets. The base preset automerges only patch, minor and lockFileMaintenance updates once every reported check is green, and never majors or other update types. Repos where only third-party checks report can turn automerge off with `github>Cap-go/.github:disable-automerge`, and a repo's own packageRules can still override the presets. See [RENOVATE.md](RENOVATE.md).
