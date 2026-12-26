# Opsbay Deploy Actions

Deploy a container image to Opsbay from GitHub Actions. The GitHub job summary shows which image is running and whether its public address responds over HTTPS.

- **[Build and deploy from a Dockerfile](#build-and-push)** on each push to `main`.
- **[Deploy an image already in Opsbay](#deploy-an-existing-image)** by choosing a tag and running the workflow in GitHub.

Both examples target `stage`. Before running either one, [set up your workspace token](#set-up-your-workspace-token). If you still need an app, open your project in Opsbay and choose **Apps → New app**. [First app quickstart](https://docs.opsbay.cloud/getting-started/quickstart)

## Set up your workspace token

Start with an existing Opsbay app and target environment.

1. In Opsbay, switch to the workspace that owns the app. As a workspace Admin, open **Workspace settings → API tokens → Create token**. Give it a name, select `deploy:write`, and copy the token while it is visible.
2. In the GitHub repository that runs your workflow, open **Settings → Secrets and variables → Actions → New repository secret**. Save the token as `OPSBAY_API_TOKEN`.
3. Actions use the repository name as the app name. If the names differ, set the repository variable `OPSBAY_APP` to the app name shown in Opsbay.

This token can deploy across its workspace. Give it to workflows whose editors you trust with that access. To rotate it, create a replacement, update the GitHub secret, and revoke the old token in Opsbay. [Workflow credentials](https://docs.opsbay.cloud/deployments/workflow-credentials)

## Build and push

1. Copy [the build and deploy workflow](examples/build-and-deploy.yml) to `.github/workflows/opsbay-deploy.yml` in your app repository. The example expects a Dockerfile at the repository root.
2. If Opsbay already builds this app in a shared workspace, select **My own CI builds** under **Settings → Source & build** when you switch to the workflow.
3. Push to `main`. The workflow builds for Linux ARM64, pushes the image and deploys that exact build to `stage`.
4. Open the GitHub job summary. **Live** means the address responded successfully over HTTPS. For details, see [deployment results](docs/deploy.md#use-the-deployment-result).

To build on your own machine, follow [the local Docker example](docs/build-and-deploy.md#from-your-own-machine).

### Build with private npm packages

Save a read-only npm token as the GitHub secret `NPM_TOKEN`. Mount it with BuildKit during `npm ci`. The [private npm example](docs/build-and-deploy.md#build-with-private-npm-packages) includes the Dockerfile, `.npmrc` and workflow step. For an Opsbay-managed build, save the token under **Config & secrets → Build secrets** when available.

## Deploy an existing image

1. Open your app in Opsbay, select `stage`, and pick a tag under **Images**.
2. Save [the workflow](examples/deploy.yml) as `.github/workflows/opsbay-deploy.yml` on the default branch.
3. In GitHub, open **Actions → Deploy an existing image → Run workflow** and enter that tag.
4. Read the job summary for the rollout result. Open **Deployments** in Opsbay for the release record.

The manual workflow passes the tag you enter to this step. A workflow that builds its own image can also supply the digest returned by its build step.

```yaml
- name: Deploy to stage
  id: deploy
  uses: opsbay-cloud/deploy-actions/actions/deploy@v1
  with:
    token: ${{ secrets.OPSBAY_API_TOKEN }}
    app: ${{ vars.OPSBAY_APP }}
    environment: stage
    image_tag: ${{ inputs.image_tag }}
```

## Release several apps

To deploy the apps of a project in order, connect them privately and follow them as one release, describe the project in `.opsbay/release.yaml` and use the Release action. It works with [one repository](examples/release-monorepo.yml) or [several](examples/release-separate.yml). [Release guide](docs/release.md)

## Define app settings

Create `.opsbay/config.yaml` in the root of your app repository. Commit the file and check out the repository before the Deploy step. The example below applies when the workflow targets `environment: stage`.

```yaml
environments:
  stage:
    container_port: 3000
    replicas: 1
    env:
      - name: LOG_LEVEL
        value: info
```

Set `container_port` to the port your app listens on. Deploy and PR use `.opsbay/config.yaml` when present. To require a file, set `config_file` to its path, for example `apps/web/.opsbay/config.yaml` in a monorepo. If that file is missing, Deploy and PR create/update stop before submitting a request. See the [complete sample file](examples/opsbay/config.yaml) and [configuration reference](docs/configuration.md).

Use `env` for plain settings such as `name: LOG_LEVEL` with `value: info`. To supply an app credential such as `PAYMENT_API_KEY`, use Runtime Secrets. GitHub evaluates `secrets.*` expressions in the workflow.

## Add runtime secrets

To enter a value directly, select the environment at the top of your Opsbay app. Open **Config & secrets** and choose **Add secret** under **Secrets**. Enter its name and value. Check **Applies to**, which starts with the selected environment. When Opsbay starts a container in that environment, it sets the secret as an environment variable. For example, a Node.js server reads `process.env.PAYMENT_API_KEY`. The same image can use a different key in `stage` and `prod`.

To manage the credential from CI, save it in GitHub **Settings → Secrets and variables → Actions** as `STAGE_PAYMENT_API_KEY`. Create a separate workspace token with `env:write` and save it there as `OPSBAY_ENV_TOKEN`. Use this step in your [secrets workflow](examples/runtime-secrets.yml).

```yaml
- name: Save the app's payment key
  uses: opsbay-cloud/deploy-actions/actions/runtime-secrets@v1
  with:
    token: ${{ secrets.OPSBAY_ENV_TOKEN }}
    app: ${{ vars.OPSBAY_APP }}
    environment: stage
    names: PAYMENT_API_KEY
  env:
    OPSBAY_VALUE_PAYMENT_API_KEY: ${{ secrets.STAGE_PAYMENT_API_KEY }}
```

List the secret names in the workflow's `names` input, one per line. Each value comes from the matching `OPSBAY_VALUE_<NAME>` binding. In GitHub, run **Actions → Update staging secrets → Run workflow** to send the listed values to Opsbay. Run it again after changing a value in GitHub. Check the app and environment in the job summary, then follow the restart under **Deployments**. Keep secret values out of `.opsbay/config.yaml` and Git.

Using GitHub **environment secrets**? Set `environment: prod` on the GitHub job to read its production secrets, and `with.environment: prod` on the action to write to production in Opsbay. [Copy the production job](docs/runtime-secrets.md#use-a-github-environment-for-production)

## Choose a workflow for your workspace

| What you want to do | Shared (Starter, Pro, Ultra) | Dedicated |
| --- | --- | --- |
| Push an image and deploy it to an environment | `registry-login` then `deploy` | Same |
| Test a release in Preview before promoting it to live | `deploy` with `strategy: staged`, then `promote` with `mode: confirm` | Same |
| Copy a release between environments | `promote` with `mode: copy` | Same |
| Give each pull request its own environment | Use **Suggest a workflow for my CI** in the app’s **Settings → Source & build** | Use the `pr` action |
| Set variables, replicas, CPU and memory, or health checks | Set them in `.opsbay/config.yaml` within your workspace limits. With AIScale enabled, leave CPU and memory to Opsbay. | Same |
| Create or rotate runtime secrets | Use `runtime-secrets` with an `env:write` token | Same |
| Choose autoscaling triggers in Deploy | CPU or cron | CPU, cron, memory or HTTP |
| Give an environment private network access | Set `network_access: private` | Same |
| Restrict access to VPN | Unavailable | Set `network_access: vpn` with the internal gateway enabled |
| Set HTTP options or supply redirects from the deploy workflow | Unavailable | Set `http` in the environment config or provide a redirects file |

## Review a pull request

A **PR environment** belongs to a pull request in your GitHub repository. On Dedicated, copy the [PR workflow](examples/pr.yml) to `.github/workflows/opsbay-pr.yml`. When someone opens a trusted pull request, the workflow builds its code and deploys it to an environment such as `pr-42`. New commits update that environment. Closing or merging the pull request removes it.

Reviewers can follow the **PR address** in the job summary or PR comment and check the environment’s **Health** in Opsbay. Later workflow steps can read `pr_url`. For Starter, Pro and Ultra, use the PR workflow generated by the portal. [Dedicated setup and permissions](docs/pr.md) · [Shared workspace setup](https://docs.opsbay.cloud/deployments/own-ci)

## Promote a staged version

A **Preview** is the staged version of a deployment in an environment that already has a live release. For example, deploy to `prod` with `strategy: staged` to keep the current version serving traffic while you test the new one. Test the Preview at `staged_url` when available, then promote the exact image tag you reviewed.

**The first deploy to an empty `prod` goes directly live**, even with `strategy: staged`. GitHub skips the promotion job. The [production workflow](examples/promote.yml) targets the same Opsbay environment, `prod`, in both jobs. To require approval, open **Settings → Environments** in your app’s GitHub repository before the first run. Configure **Required reviewers** on `production-staging` for the deploy job and on `production-approval` for promotion after testing. These two GitHub environments hold the jobs’ secrets and approval rules. [Production setup and GitHub plan requirements](docs/promote.md)

## Use the result in another step

| Decision | Workflow value |
| --- | --- |
| Continue after the requested rollout is healthy | Deploy or Promote returns `outcome == 'healthy'`. |
| Handle a release applied to a sleeping environment | `outcome` is `accepted` and `health_status` is `Asleep`. The next request starts the app. Run an HTTPS smoke test if you need to verify that it serves traffic. |
| Run a check that needs the public default address | Require `default_url_status == 'live'` and use `default_url`. Live means the runner received HTTPS 2xx. |
| Review a staged version | Require `outcome == 'promotion-required'`. Pass the staged `image_tag` as `staged_image_tag` when promoting. |
| Open a PR environment | Read `pr_url` after `outcome == 'accepted'`. Check the environment’s Health in Opsbay before relying on it. |

Private environments show **Private access**. For a public environment, the summary lists **Default address** and **Your domains**, including any domain waiting for DNS or a certificate. [Address checks and output examples](docs/deploy.md#check-whether-an-address-is-live)

## Action reference

| Action | Guide | Inputs and outputs |
| --- | --- | --- |
| Registry Login | [Build and push an image](docs/build-and-deploy.md) | [Registry Login manifest](actions/registry-login/action.yml) |
| Deploy | [Deploy an image and check the rollout](docs/deploy.md) | [Deploy manifest](actions/deploy/action.yml) |
| PR | [Deploy a pull request to a PR environment](docs/pr.md) | [PR manifest](actions/pr/action.yml) |
| Release | [Release several apps together](docs/release.md) | [Release manifest](actions/release/action.yml) |
| Promote | [Test a staged Preview and promote it to live](docs/promote.md) | [Promote manifest](actions/promote/action.yml) |
| Runtime Secrets | [Sync credentials to an environment](docs/runtime-secrets.md) | [Runtime Secrets manifest](actions/runtime-secrets/action.yml) |

For `.opsbay/config.yaml`, see [App configuration](docs/configuration.md).

Use `@v1` for v1 updates. To pin a version, use the same full release commit SHA for every Opsbay step.

## Support

Start with [troubleshooting](docs/troubleshooting.md). When contacting Opsbay support from the portal, include the workflow run link, the failed step’s name, and the **Support request ID** if shown.

## License

Opsbay Deploy Actions is available under the [MIT license](LICENSE). See [third-party notices](THIRD-PARTY-NOTICES.md) for bundled dependencies.
