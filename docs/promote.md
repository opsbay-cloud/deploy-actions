# Promote a staged version

A Preview lets you test a staged deployment in its target environment while the current release serves live traffic. Use Promote to release the exact version you tested. You can also use Promote to copy a release between environments.

Staged promotion and release copying are available on Starter, Pro, Ultra and Dedicated. When the target uses HTTP scale to zero, its live version can sleep. The Preview stays running until you promote or abort it.

## Review and promote a staged production version

In Opsbay, select **prod · Production**. Use `prod` for both the Deploy input `environment` and the Promote input `target_environment`. In `.opsbay/config.yaml`, put production settings under `environments.prod`. The two GitHub environments below control when each job can run.

1. If the app name differs from the repository name, set the GitHub Actions variable `OPSBAY_APP`. Choose a tested image with a unique tag. The tag `ignored` is reserved.
2. Before the first run, open **Settings → Environments** in your app’s GitHub repository and create `production-staging` and `production-approval`. Protect your default branch and allow only that branch in both environments. In each, select **Required reviewers**, add a person or team and save the protection rules. For a private repository, GitHub requires Enterprise for **Required reviewers**. [GitHub environment setup and plan availability](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments)
3. Create two Opsbay API tokens with `deploy:write`. Save `OPSBAY_STAGE_TOKEN` on the `production-staging` environment and `OPSBAY_PROMOTE_TOKEN` on `production-approval`. Store both as environment secrets.
4. Copy [the production workflow](../examples/promote.yml) into `.github/workflows/` on your default branch. Run **Promote a staged version** and enter the tested tag and, if available, its digest.
5. Review the image tag and approve the Deploy job for `production-staging`. **If `prod` is empty, this deploy goes directly live**, even with `strategy: staged`, and GitHub skips the promotion job.
6. If `prod` already has a live release, Opsbay stages the new version and reports `promotion-required` when it is ready. Test it at `staged_url` if the deploy step returns a shareable address. For private or VPN-only access, or when the output is empty, check **Network → Domains** and test from a network with access. Approve the Promote job for `production-approval` to make the tested version live.

Each `deploy:write` token can also promote directly anywhere in its Opsbay workspace. Give these tokens only to workflows trusted with production access. Use a separate workspace if PR workflows need narrower access.

If Opsbay returns `approval-required`, review the request in Opsbay. The example starts the promotion only when staging reports `promotion-required`.

Pass the staging step’s `image_tag` to Promote as `staged_image_tag`. If a newer tag is staged while you test, promotion stops so you can review the new build. Use a unique tag for each build and pass its digest during staging to verify the image.

## Copy a release between environments

```yaml
- name: Promote test to stage
  id: promote
  uses: opsbay-cloud/deploy-actions/actions/promote@v1
  with:
    token: ${{ secrets.OPSBAY_API_TOKEN }}
    app: ${{ vars.OPSBAY_APP }}
    mode: copy
    source_environment: test
    target_environment: stage
```

A copy goes live in the target environment at once, also when its deployment strategy is Staged, and removes a version that was waiting there. Only a Deploy to a Staged environment waits for promotion.

## Read the result in GitHub Actions

Open the Promote step to see the app, target environment, image tag and rollout progress. The job summary records the result, including a deployment ID when Opsbay returns one. If the step times out after Opsbay accepted the request, open **Deployments** and **Health** in Opsbay before retrying.

The summary lists the **Default address** and **Your domains**. For a later step that needs a reachable public address, use `steps.promote.outputs.default_url_status == 'live'`. Use `default_url` for the address or `domains` for individual domain results. [HTTPS, DNS and certificate statuses](deploy.md#check-whether-an-address-is-live)

For `mode: confirm`, look for **Digest verified** under **Runtime image**. That confirms the reviewed build is running in the target environment. If the digest cannot be verified, the summary says so and public addresses stay unchecked.

Add a smoke test to verify the behavior of the promoted build. If the step shows a **Support request ID**, include it along with the workflow run link when contacting Opsbay support.

## Inputs and outputs

Both modes require a workspace token with `deploy:write`. The optional `app` defaults to your repository name. Set [`api_url`](troubleshooting.md#using-a-workspace-specific-api-address) only when instructed by Opsbay.

| Input | When to use it |
| --- | --- |
| `mode` | Required. Use `copy` to move the release between environments or `confirm` to promote the staged version of the target environment. |
| `source_environment` | Required only for `copy`. The environment whose release to copy. |
| `target_environment` | Required. The destination for a copy or the environment whose staged version you are promoting. |
| `staged_image_tag` | Required for `confirm`: the step fails without it. Pass the staging step’s `image_tag` output. The tag `ignored` is reserved. |
| `wait_for_healthy` | Defaults to `'true'`: wait until the promoted image is live and healthy. Set `'false'` to finish when Opsbay accepts the change. When Opsbay confirms the exact deployment is applied in a sleeping environment, the step ends with `outcome: accepted` and `health_status: Asleep`. |
| `wait_timeout_seconds` | Rollout check timeout in seconds. Defaults to `900`. |
| `degraded_grace_seconds` | Seconds to allow an unhealthy release to recover. Defaults to `60`. |

Use `outcome` to tell whether the promotion is `healthy`, `accepted`, `approval-required` or `failed`. If a copy is accepted without a target tag, check **Deployments** for progress. Use `image_tag` and `previous_image_tag` for the current and previous release, `approval_id` for a held request, and `health_status` and `message` for details.
