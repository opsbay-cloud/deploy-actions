# Changelog

## Unreleased

- Coordinate apps across one or several repositories with [Release](docs/release.md). Declare private HTTP connections, retry failed apps and open the affected release and logs in Signal.

## [1.1.0]

- Declare databases, Redis and a bucket under `services:` in `.opsbay/config.yaml` and connect them per environment under `relationships:`. Deploy asks Opsbay to create what is missing and connect it before each deploy.

## [1.0.0]

- Build and push a container image from GitHub Actions, then deploy it to an Opsbay environment.
- Deploy directly or test a staged deployment in Preview and promote the exact image after approval.
- Create and remove PR environments on Dedicated, and sync selected runtime secrets.
- Choose balanced, burst, paced or custom scaling behavior for the target environment.
- Read rollout progress, verified HTTPS addresses and actionable errors in the job log and summary.
