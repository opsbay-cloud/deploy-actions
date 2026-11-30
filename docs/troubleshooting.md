# Troubleshoot a workflow

Open the failed step’s job summary for the reason and next step. Use the step log for rollout progress.

| What happened | What to check |
| --- | --- |
| The action rejected `api_url`. | Remove the override to use the default address, or check the [workspace-specific address](#using-a-workspace-specific-api-address). |
| The token was rejected (401). | Check that the job can read the GitHub secret. In **Workspace settings → API tokens**, check whether the token expired or was revoked. Replace the value in GitHub and rerun. |
| Access was denied (403). | Check the token belongs to the workspace that owns the app. Runtime Secrets needs `env:write`. The other actions need `deploy:write`. |
| Opsbay could not find the image tag. | Verify the image was pushed to the app's registry. If the image repository name differs from the app name, set the deploy step's `image` input. |
| Opsbay could not find the app or environment. | Check your `OPSBAY_APP` variable and use the environment name displayed in Opsbay, such as `stage` or `prod`. |
| A workspace quota was reached (`QUOTA_EXCEEDED`). | Ask a workspace admin to check **Quotas** in Opsbay and request an increase. |
| AIScale manages CPU and memory (`AISCALE_MANAGED`). | Keep the managed values, or choose **Fixed** in Scaling and save before setting CPU or memory yourself. Saving Fixed also disables autoscaling. |
| Opsbay could not verify the PR repository for this workspace. | Check the connected GitHub account and the Opsbay GitHub App’s access to the repository. On shared plans, use **Suggest a workflow for my CI** for PR environments. |
| The action rejected the configuration. | See [app configuration](configuration.md) and check the file named in the log. |
| The action returned `approval-required`. | Review the approval request in Opsbay. Use `approval_id` if the log displays it. |
| The action returned `promotion-required`. | Review the staged version and [promote it](promote.md#review-and-promote-a-staged-production-version) when ready. |
| Promotion says the staged tag changed. | Use the tag you reviewed. If a newer build is staged, review it before confirming. |
| Deploy says the staged version failed. | Live is unchanged. Open the staged version under **Deployments** and the environment's **Health** view for the cause, fix it, then deploy again. |
| Deploy says the staged version was replaced or already promoted. | A newer deploy, an abort or another promotion ended it. Open **Deployments** to see what waits now or what went live. |
| Opsbay could not record the staged version (`STAGED_RECORD_FAILED`). | Live is unchanged. It is safe to retry the deploy. |
| The rollout exceeds a plan limit (`PLAN_LIMIT_EXCEEDED`). | Check the named resource and peak instance count. For example, if **Total CPU request** exceeds the allowance, lower the CPU request or reduce peak instances. A Staged rollout also needs room for the waiting instance. |
| Opsbay could not determine the environment's size (`SIZING_UNKNOWN`). | Nothing was changed. Review the instances, CPU and memory settings in Opsbay, then retry. Contact support with the request ID if it persists. |
| Opsbay reports `SCALE_TO_ZERO_CONFLICT`. | With HTTP scale to zero enabled, omit the fixed replica count and keep trigger-based autoscaling off. To set a fixed count or enable scaling triggers, turn off scale to zero in **Settings → Scaling** first. |
| An environment with a volume refused the deploy (`VOLUME_CONFLICT`). | A volume is mounted by one instance at a time and cannot be used with the Staged strategy. Deploy with `strategy: direct` or remove the volume, and keep `replicas` at 1 with autoscaling off. |
| A private service refused the change (`PRIVATE_SERVICE_CONFLICT`). | A private service stays internal-only and runs a fixed set of instances. Switch autoscaling off and keep the environment private, or switch the private service off first. |
| The Staged strategy name is too long (`STAGED_NAME_TOO_LONG`). | Use a shorter app or environment name, or deploy with `strategy: direct`. |
| The route has too many settings (`HTTPROUTE_FILTER_LIMIT`). | Review redirects, HTTP settings and access protection on the affected route. Deploy-time redirects apply to live addresses. |
| The PR job was skipped. | Check that the pull request meets the [trusted-branch conditions](pr.md#choose-which-pull-requests-can-deploy). |
| The PR environment exists and the comment is missing. | Allow the job token to write pull request comments, or find the URL in the action output or Opsbay. |
| The step ended with `outcome: accepted` and `health_status: Asleep`. | The release was applied to a sleeping environment. Open the address to wake the app, then check **Health**. |
| The action timed out or reported poor health. | Open the environment's Health view before retrying. If the release is still starting and needs more time, increase `wait_timeout_seconds` in seconds. |

If an Opsbay step reports a **Support request ID**, include it and the GitHub workflow run link when contacting support. Copy the ID next to the failing step or status check, since each API request has its own ID. If the rollout was accepted or the response could not be confirmed, check **Deployments** in Opsbay before resubmitting. A timeout can leave the rollout in progress.

If Opsbay is temporarily busy checking a workflow credential, the action may retry once when Opsbay confirms the request has not started and supplies a short wait time. After an uncertain response, check **Deployments** before retrying.

## Using a workspace-specific API address

The actions use `https://api.opsbay.cloud` by default. Set `api_url` only if Opsbay supplies another address for your workspace. The action sends your workspace token to this address. Set it in trusted workflow configuration and use only the HTTPS origin, without a path, query string or credentials.
