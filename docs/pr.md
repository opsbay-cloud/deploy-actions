# Review a pull request

Open a pull request in your GitHub repository to build its commit and deploy it to a PR environment such as `pr-42`. New commits update that same environment. Closing or merging the pull request removes it when the close workflow runs. To test a release alongside an environment's live version and promote it, follow [Preview a staged deployment](promote.md).

The `pr` action requires Dedicated. On Starter, Pro and Ultra, open **Settings → Source & build → Suggestions → Suggest a workflow for my CI** and follow [Build in your own CI](https://docs.opsbay.cloud/deployments/own-ci).

## Try the example

1. [Set up the workspace token](../README.md#set-up-your-workspace-token) for your Opsbay app. Opsbay must be able to verify the PR repository. If you connect it with the Opsbay GitHub App, grant the app access to the repository on its owning organization or personal account.
2. Copy [the PR workflow](../examples/pr.yml) to `.github/workflows/opsbay-pr.yml`. It expects a Dockerfile at the repository root and an app that listens on port `3000`.
3. Check the Registry Login step's `environment`. It uses the existing `stage` environment for permission to push the image. Choose an environment whose image repository matches the Opsbay app name. The PR action deploys the pushed image to `pr-<number>`.
4. Open a pull request from a trusted branch in the same repository. The workflow checks out the PR's head commit, builds it for Linux ARM64 and deploys its unique image tag. Look for **PR address** in the job summary or PR comment, then check **Health** in Opsbay before testing.
5. Push another commit to update the PR environment. Close or merge the PR to run its removal job.

Before updating or removing the PR environment, the workflow checks the current PR state and commit on GitHub. If either has changed since the event, the job summary explains why this run skipped the change.

If your workflow already builds the PR image, use the tag from that build as the PR action's `image_tag`. To try environment setup with an existing build, pass a published tag and expect to see the code in that image.

## Choose which pull requests can deploy

Use this workflow in a repository where people who can push branches are trusted with the credential's full workspace deployment permissions. Use a separate workspace to give PR workflows separate credentials. The example skips forks and Dependabot. Keep the workflow on `pull_request` when it checks out pull request code or configuration.

The build job uses `pull-requests: write` for the PR comment. If the Opsbay GitHub App already posts one, set `comment_on_pr: 'false'` and use `pull-requests: read` for the state check. The removal job needs only `pull-requests: read` on GitHub.

## Inputs and results

| Input | What to set |
| --- | --- |
| `api_url` | Optional. Set only if Opsbay gives you a [workspace-specific API address](troubleshooting.md#using-a-workspace-specific-api-address). |
| `token` | Required. An API token with `deploy:write`. |
| `app` | Your Opsbay app name. Defaults to the GitHub repository name. |
| `operation` | Required. Use `update` while the pull request is open and `remove` when it closes. Use `create` to explicitly create a PR environment. |
| `image_tag` | Required for `create` and `update`. Use an image tag already in the registry. |
| `config_file` | Create and update read replicas, resources and variables from `environments.pr`. Set a path to require that file, or omit it to use `.opsbay/config.yaml` when present. Remove skips this input. |
| `comment_on_pr` | Defaults to `'true'`. A comment failure adds a warning after Opsbay accepts the request. |
| `github_token` | Defaults to the job token. Used for the pull request comment. |

The job summary and PR comment show the same **PR address** when one is available. Read `pr_url` in later steps. If it is empty, open the PR environment in Opsbay. Check **Health** before testing.

`outcome` is `accepted` for an accepted create or update, `removed` when the environment is gone (including when it was already removed), or `failed`. Read `message` for the result.
