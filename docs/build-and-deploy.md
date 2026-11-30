# Build and push

Use an Opsbay workspace token with `deploy:write` to request temporary Docker push access and deploy the resulting image. The Opsbay app and target environment must exist. If registry access has not been set up for the workspace, contact Opsbay support.

The token can deploy across its workspace. Run Registry Login separately for each app you publish to.

## GitHub Actions

Follow the [workspace token setup](../README.md#set-up-your-workspace-token). Copy [the workflow](../examples/build-and-deploy.yml) into `.github/workflows`. It uses a Dockerfile at the repository root, runs for pushes to `main`, and deploys to `stage`. If Opsbay already builds the app in a shared workspace, select **My own CI builds** in **Settings → Source & build** when you enable this workflow.

Registry Login returns the image repository for the selected app and environment. Tag the image with `steps.registry.outputs.image_repository`, then pass the digest from the push step to Deploy. Docker may print the registry address in the build log. The workflow handles registry sign-in for you.

## Build with private npm packages

Save a read-only npm token with access to the private packages as `NPM_TOKEN` in **GitHub → Settings → Secrets and variables → Actions**. In the app repository, create this `.npmrc` with the placeholder:

```ini
//registry.npmjs.org/:_authToken=${NPM_TOKEN}
```

In your Dockerfile, copy the dependency files and mount the token for `npm ci`:

```dockerfile
# syntax=docker/dockerfile:1
FROM node:24-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json .npmrc ./
RUN --mount=type=secret,id=NPM_TOKEN,env=NPM_TOKEN,required=true npm ci
```

Add `secrets` under `with` in the workflow's existing Docker build step. Keep its registry tag and push settings:

```yaml
secrets: |
  "NPM_TOKEN=${{ secrets.NPM_TOKEN }}"
```

BuildKit exposes the token only to that `RUN` step. Keep the token value in GitHub and use only the placeholder in `.npmrc`. Avoid writing the value into the image, build output or logs.

For an Opsbay-managed build with **Build secrets** available, choose **Config & secrets → Build secrets → Add a build secret** and save `NPM_TOKEN` there. Trusted Opsbay builds of this app can use it across environments with the same Dockerfile mount. Runtime credentials such as database passwords belong in [Runtime Secrets](runtime-secrets.md). Keep ordinary settings such as `LOG_LEVEL` in [app configuration](configuration.md).

## From your own machine

Install Docker with Buildx, Bash, curl and jq. Copy [the local example](../examples/local-build-and-deploy.sh) and run it from the directory containing your Dockerfile.

```sh
bash /path/to/local-build-and-deploy.sh my-app stage build-001
```

Enter your workspace token at the prompt. The script builds for Linux ARM64, pushes the image, and submits a deployment using its digest. Open the app's **Deployments** view to follow the rollout. Use a fresh tag for each build. The script signs Docker out of the image registry when it exits.

## If access fails

| Message | What to check |
| --- | --- |
| HTTP 401 | Open **Workspace settings → API tokens**. Make sure the token is active and copy a replacement into GitHub if needed. |
| HTTP 403 | Check that the token has `deploy:write` and belongs to the workspace that owns the app. |
| HTTP 404 | Check the app name and environment in the workspace that issued the token. |
| Registry access is not ready | Contact Opsbay support and include the request ID if shown. |
| Waiting for approval | Open **Deployments** in Opsbay and review the held request. |
