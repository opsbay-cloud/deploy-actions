# Deploy an existing image

Use Deploy to release an image already in your app's registry. Follow the [first deploy guide](../README.md#deploy-an-existing-image) or add this step after your existing build and push steps.

```yaml
- name: Deploy to Opsbay stage
  id: deploy
  uses: opsbay-cloud/deploy-actions/actions/deploy@v1
  with:
    token: ${{ secrets.OPSBAY_API_TOKEN }}
    app: ${{ vars.OPSBAY_APP }}
    environment: stage
    image_tag: ${{ steps.publish.outputs.tag }}
```

In this snippet, `publish` is your own step that pushes the image and outputs its tag. For an image you have already pushed, use the [manual deploy workflow](../examples/deploy.yml) and enter its tag when prompted.

## Inputs

| Input | What to set |
| --- | --- |
| `api_url` | Optional. Set only if Opsbay gives you a [workspace-specific API address](troubleshooting.md#using-a-workspace-specific-api-address). |
| `token` | Required. An API token with `deploy:write`. |
| `environment` | Required. Copy the [environment name](configuration.md#environment-names) shown in Opsbay. |
| `image_tag` | Required. The tag of an image already pushed to your app's registry. Use a unique tag per build. |
| `app` | Your Opsbay app name. Defaults to the GitHub repository name. |
| `image` | The image repository name if it differs from the app name. |
| `image_digest` | An optional expected image digest in `sha256:…` form. Use the digest from your push step to verify the tag resolves to the build you intend to deploy. |
| `config_file` | Check out your repository before Deploy. Set this input to require a specific config file. If you omit it, Deploy uses `.opsbay/config.yaml` when present. |
| `redirects_file` | Redirects file. Defaults to `.opsbay/redirects.yaml`. See [app configuration](configuration.md#redirects). |
| `strategy` | `direct` rolls out to the selected environment. `staged` lets you test alongside its live version before promotion. Omit to use the saved strategy. An explicit value updates that setting. The first deploy always goes directly to the environment. |
| `wait_for_healthy` | Defaults to `'true'`. Set `'false'` to finish once Opsbay accepts the deployment. When Opsbay confirms the exact deployment is applied in a sleeping environment, the step ends with `outcome: accepted` and `health_status: Asleep`. |
| `wait_timeout_seconds` | Maximum wait in seconds. Defaults to `900`. |
| `degraded_grace_seconds` | Seconds to allow an unhealthy release to recover. Defaults to `60`. |

## Use the deployment result

Use `steps.deploy.outputs.outcome` to distinguish rollout, approval, and staged outcomes.

| Value | Meaning |
| --- | --- |
| `accepted` | Opsbay accepted the request. If you skipped the wait, check **Deployments** for progress. If `health_status` is `Asleep`, the release is applied and the next request wakes the app. |
| `healthy` | Opsbay observed the requested tag and reported it healthy. |
| `approval-required` | An Opsbay approval rule paused the request before rollout. Find the request in the portal using `approval_id`. |
| `promotion-required` | The staged version is ready for review beside live. Use [Promote](promote.md) to promote it. |
| `failed` | The step failed. Check the log and the deployment in Opsbay. |

In GitHub, open the run summary to see the deploy result, image and next step. When the outcome is `promotion-required`, test the Preview at the Staged address if one is available. The current version continues to serve live traffic until promotion.

If a staged release fails to start, open **Deployments** for the reason. If someone replaces, aborts or promotes it while your job waits, the job stops. Check which version is staged before retrying.

Use `image_tag` to pass the recorded tag to a later job. Other useful outputs include `staged_url` for a staged deploy with a shareable HTTPS address, `deployment_id` for the deployment record, `image_digest` for the recorded digest, and `health_status` for the final wait result. Deploy reports the environment’s **Default address** and **Your domains** in the log and job summary. GitHub workflows can read `default_url`, `default_url_status` and `domains`. The `domains` output is a JSON array of objects with `url`, `status` and, after an HTTP response, `http_status`.

Use `previous_image_tag` for the prior release and `sync_status` for the final sync result. `image_changed` compares only image content. Different digests return `true`, equal digests return `false`, and a missing digest returns `unknown`. For example, a deploy that changes only `LOG_LEVEL` can roll out new settings with `image_changed: false`. The `message` output describes the result.

Compare **Running** and **Deploying** in the log to see the previous and requested image. **Digest verified** confirms that the running image matches the expected build.

For a private environment, the log and job summary show **Private access**. If the environment is an enabled private service, copy the internal hostname and port from **Resources → Service endpoint** in Opsbay. Use that address in a connected app's server-side settings.

### Check whether an address is live

After Opsbay reports a healthy, synced rollout, Deploy checks eligible public addresses over HTTPS. **Live** means that address returned HTTP 2xx to the runner. For a later step that needs the default address to be Live, set this condition on the step:

```yaml
if: steps.deploy.outputs.default_url_status == 'live'
```

For one of **Your domains**, find its exact URL (including the trailing slash) in the `domains` output and check for `status: live`. For a pending domain, open **Network → Domains** to see whether to update DNS or wait for a certificate. Redirects are reported separately. A staged release uses `staged_url`.

Skipping the rollout wait also skips the HTTPS check. Addresses showing a wake screen or maintenance page are left unchecked. To verify a feature of your app, run your own smoke test.

### When a rollout exceeds its quota

Check the named resource, the peak usage requested, and the allowance in the job summary. A staged release needs capacity for both versions. Review **Settings → Scaling** before retrying. If AIScale manages CPU and memory, see [what switching to Fixed changes](troubleshooting.md).
