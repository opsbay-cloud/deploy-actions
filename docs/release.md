# Release several apps together

> Unreleased. The examples require an Actions version containing `actions/release` and an Opsbay installation with the project release API.

Use Release to deploy the apps of one Opsbay project as a named release. It deploys dependencies first, waits until each app is healthy and links every app to the release in Opsbay. To deploy a single app, keep using [Deploy](deploy.md).

The project, its apps and the target environments must already exist in Opsbay. Before you copy an example, check the [changelog](../CHANGELOG.md) for a published version that includes `actions/release`.

## Describe the project

Commit `.opsbay/release.yaml` at the root of the repository:

```yaml
project: shop
apps:
  api:
    path: apps/api
  web:
    path: apps/web
    needs: [api]
    connections:
      API_URL: 'api:8080'
```

| Setting | What to set |
| --- | --- |
| `project` | The project name shown in Opsbay. |
| `apps.<name>.path` | Required. The app's directory in the repository, or `.` for the root. |
| `apps.<name>.needs` | Apps that must be healthy in this release before this one is deployed. An app that is not part of the release is not waited for. |
| `apps.<name>.connections` | Private connections to other apps in the project: a variable ending in `_URL`, then the target app and its container port. |
| `apps.<name>.config_file` | [App configuration](configuration.md). Defaults to `.opsbay/config.yaml` under the app's path when present. |
| `apps.<name>.redirects_file` | Redirects file. Defaults to `.opsbay/redirects.yaml` under the app's path. |
| `expected_apps` | Every app in the release when apps live in several repositories. |

Paths start at the repository root. A release has at most 32 apps. Release checks the file and every selected app's configuration before it deploys the first app.

### Connect apps

With the example above, Opsbay allows `web` to reach `api` in the same environment and gives `web` its internal address as `API_URL`. Read it on the server; browsers cannot open an internal address. The variable cannot also be set under `env` in the app's configuration, or start with `OPSBAY_`, `AWS_`, `KUBERNETES_`, `DATABASE_`, `REDIS_`, `POSTGRES_`, `S3_` or `OTEL_`.

The target must serve HTTP on that container port in the selected environment. Disable sleep on the target first. Private services use their container port. Public services use their internal Service on port 80. The connection does not change public exposure. The directed rule applies to **all matching trusted environments** and never to previews. The address injected into the source selects only its own environment. A rule records permission. Check runtime separately. When both apps are new, add the target to `needs`. Creating a connection requires a token with `deploy:write` and `connections:write`. An approved rule can be reused with `deploy:write` if no publication is required. If a network update is pending, retry after publication. Workspaces using the legacy network writer with enforcement enabled require `connections:write` even for saved rules. Waiting alone cannot resolve that permission error. Removing an entry from the file leaves the connection in place; delete it in Opsbay.

## One repository

Copy [the monorepo workflow](../examples/release-monorepo.yml). It builds the changed apps and releases only those.

A push selects only the apps changed in that push, even when an earlier run did not deploy everything. If an earlier run failed, was held or was replaced and you have pushed a newer change, open the workflow in GitHub and choose **Run workflow** on the main branch. This builds and releases every app. A green run for the newer push does not mean that the earlier apps were deployed.

Choose the apps with `apps`, `changed_files` or both. `apps` takes names, a JSON array or `*` for all. `changed_files` adds each app whose path contains a changed file, and every app when the release file changes. Files outside all app paths select nothing, so list the affected apps yourself when shared code changes. For large changes, pass `apps`: GitHub limits the size of an input.

Set one `image_tag` for all apps, or `image_tags` with one `app=tag` entry per line. Add `image_digests` in the same form for new deployments. Use a unique immutable tag per build. A retry skips an earlier healthy result without revalidating its digest. Start a new release if the image changed.

## Separate repositories

Give each repository a release file with the same `project` and its own app. For example, use the following in the web repository.

```yaml
project: shop
expected_apps: [api, web]
apps:
  web:
    path: .
    needs: [api]
    connections:
      API_URL: 'api:8080'
```

In the API repository, use the same project and expected apps with `apps: {api: {path: .}}`.

Copy [the workflow for separate repositories](../examples/release-separate.yml) and use the same `release` name and the same `expected_apps` everywhere.

By default, Release does not wait for another repository. If a needed app is not healthy in the release yet, the job fails without deploying, names the app and links to the release in Signal. Run the repositories in order, or re-run the failed job once the needed app is healthy.

To start the repositories together, set `wait_for_dependencies_seconds` to at most `900`. The job then waits while a needed app is not started or still deploying. It stops at once when that app failed, was applied without a health check, or awaits approval or promotion. The limit covers all waiting in the job, and GitHub counts that time as job minutes.

## Continue a release

| What happened | What to do |
| --- | --- |
| An app failed | Fix the cause, then choose **Re-run failed jobs** in GitHub. Healthy apps are not deployed again. |
| The code needs a change | Push the fix and use a new release name. A release name stays tied to its images, commits and app list. With the monorepo workflow, then choose **Run workflow** to release every app, including those the failed run did not deploy. |
| An approval or staged version is waiting | Approve or promote it in Opsbay. When it is healthy, open the run in GitHub and re-run only the release job. The examples enable `confirm_running` on a re-run. |
| One app failed while another is waiting | Fix the cause. Approve or promote every waiting app and wait until it is healthy. Only then re-run the failed job with `confirm_running` enabled. |
| The job was cancelled while deploying | Retry after the time shown in the error, an hour after the attempt started. Opsbay refuses a second attempt while the first may still be running. |
| You want an earlier version back | Open **Deployments** for each app in Opsbay and choose **Roll back**. Re-running an old release does not roll back: its healthy apps are skipped. |

Set `wait_timeout_seconds` to at most `1800` per app. The default is `900`. The limit leaves time to record the result before Opsbay allows another attempt.

Dependents of a failed or waiting app are not deployed. Other apps continue. A GitHub re-run sets `retry` for you; set it to `'true'` yourself when you continue from a new run.

With `confirm_running`, an app whose requested image Opsbay verifies is already running counts as healthy. Its configuration is not applied again, so use an image tag that is unique to the release. Without it, a retry submits the held app again and can create another approval.

An app that sleeps when idle ends as `accepted`, because its health was not checked. Apps that need it are not deployed and the job fails.

## Results

The job summary lists each app with links to Signal and its logs, also when a deployment fails. **Reported healthy earlier** means a previous attempt in this release reported the app healthy; this job did not deploy or check it. The results are what this workflow reported at the time; open Opsbay for current health.

| Output | Value |
| --- | --- |
| `outcome` | `healthy`, `failed`, `approval-required`, `promotion-required`, `accepted` or `unchanged`. Only `failed` fails the step. |
| `signal_url` | The release in Opsbay, focused on the first app that needs attention. |
| `results` | JSON array with `app`, `outcome`, `image_tag`, `deployment_id`, `default_url`, `signal_url` and `logs_url`. An app has `outcome: blocked` when it was not deployed because a needed app is not healthy or another job is deploying it. |
| `message` | One line with the result of each app. |

To open the release from a later step, use `if: always()` and `steps.release.outputs.signal_url`. See the [Release manifest](../actions/release/action.yml) for all inputs.
