# Create or rotate runtime secrets

Use Runtime Secrets when your GitHub workflow supplies credentials that the app reads at runtime. To manage a value directly in Opsbay, select the target environment at the top of the app, then choose **Config & secrets → Secrets → Add secret**.

1. Open **Workspace settings → API tokens → Create token** in the workspace that owns the app and select `env:write`. Copy the token while it is visible.
2. In the GitHub repository that runs the workflow, open **Settings → Secrets and variables → Actions → New repository secret**. Save the workspace token as `OPSBAY_ENV_TOKEN` and the payment provider’s credential as a separate secret named `STAGE_PAYMENT_API_KEY`.
3. Copy [Update staging secrets](../examples/runtime-secrets.yml) to `.github/workflows/` on the default branch. Set the repository variable `OPSBAY_APP` if the app and the repository have different names.
4. In GitHub, choose **Actions → Update staging secrets → Run workflow** on the default branch. Check the app and target environment in the job summary. The app reads the value as `PAYMENT_API_KEY`. Follow restarts under **Deployments**.

After the run, select the target environment at the top of the app. Open **Config & secrets** and verify the name under **Secrets** for that environment. Later image deployments reuse the saved credential. To see inherited project settings, open **Effective values** and check the **From** and **Overrides** columns.

For a token used during a Docker build, see [Build with private npm packages](build-and-deploy.md#build-with-private-npm-packages).

| Input | Meaning |
| --- | --- |
| `token` | Workspace token with `env:write`. Registry Login, Deploy, PR and Promote use `deploy:write`. |
| `environment` | Required. Choose `dev`, `test`, `stage`, `prod`, an existing [numbered environment](configuration.md#environment-names) such as `pr-42`, the Staged overrides of a named environment such as `prod-staged`, or explicitly `all` for all environments of this app. |
| `names` | Required. One runtime variable name per line, up to 50. Use uppercase letters, digits and underscores. Start with a letter or underscore. |
| `app` | Defaults to the repository name. The app must already exist in the token’s workspace. |
| `api_url` | Optional. Set only if Opsbay gives you a [workspace-specific API address](troubleshooting.md#using-a-workspace-specific-api-address). |

For each name, bind `OPSBAY_VALUE_<NAME>` to its GitHub secret in the step’s `env`. The action updates only the listed names and stops before saving if any value is empty. To rotate a value, update it in GitHub and rerun the workflow. To delete one, use **Config & secrets** in Opsbay. Run one secrets update at a time for the same app and environment.

Use `prod-staged` to prepare credentials for testing the staged production version. Use `prod` for the ordinary production credentials the image will use after promotion; Staged overrides are not carried over. A separate secrets step can take effect even if a later image deploy fails.

Read `outcome` in later workflow steps. A value of `saved` means Opsbay confirmed every listed value. `partial` fails the step and means some values or their restart may still need attention. Check **Config & secrets** and **Deployments** before retrying. `failed` means the action could not confirm the update. The summary includes the support request ID when the API provides one.

### Use a GitHub environment for production

Create a separate workflow for production. Copy the staging workflow, name it `Update production secrets`, and change the concurrency group to `opsbay-prod-secrets`. In the repository's **Settings → Environments → prod → Environment secrets**, add `PROD_PAYMENT_API_KEY` and an Opsbay workspace token named `OPSBAY_PROD_ENV_TOKEN` with `env:write`. Use these names only in the GitHub environment. Set the repository variable `OPSBAY_APP` to your Opsbay app name if it differs from the repository name.

Replace the staging workflow’s `jobs` block with this one. The job’s `environment` selects the secrets and protection rules in GitHub. The action’s `with.environment` selects the destination in Opsbay. The token’s permissions cover its workspace.

```yaml
jobs:
  update:
    if: github.ref == format('refs/heads/{0}', github.event.repository.default_branch)
    runs-on: ubuntu-24.04
    environment: prod
    steps:
      - name: Save the production payment key
        uses: opsbay-cloud/deploy-actions/actions/runtime-secrets@v1
        with:
          token: ${{ secrets.OPSBAY_PROD_ENV_TOKEN }}
          app: ${{ vars.OPSBAY_APP }}
          environment: prod
          names: PAYMENT_API_KEY
        env:
          OPSBAY_VALUE_PAYMENT_API_KEY: ${{ secrets.PROD_PAYMENT_API_KEY }}
```

Run **Actions → Update production secrets → Run workflow** on the default branch. Check the app and environment in the job summary. In Opsbay, select **prod** at the top of the app and look for `PAYMENT_API_KEY` under **Config & secrets → Secrets → prod**. A `saved` result confirms storage. Follow the restart or pending promotion under **Deployments** to see when the running app picks up the value.
