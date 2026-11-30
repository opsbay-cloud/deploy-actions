#!/usr/bin/env bash
set +x
set -euo pipefail

if [[ $# -ne 3 ]]; then
  printf 'Usage: bash %s APP ENVIRONMENT UNIQUE_TAG\n' "$0" >&2
  exit 2
fi

app=$1
environment=$2
tag=$3
api_url=https://api.opsbay.cloud

read -rs -p 'Opsbay API token (deploy:write): ' token
printf '\n' >&2
if [[ -z "$token" || "$token" == *$'\r'* ]]; then
  printf 'Enter an Opsbay API token on one line.\n' >&2
  exit 2
fi

scratch=$(mktemp -d)
chmod 700 "$scratch"
metadata="$scratch/metadata.json"
logged_in=false
cleanup() {
  if [[ $logged_in == true ]]; then docker logout "$registry" >/dev/null 2>&1 || true; fi
  rm -rf -- "$scratch"
}
trap cleanup EXIT

post() {
  local status request_id
  status=$(printf 'Authorization: Bearer %s\n' "$token" |
    curl -q --proto '=https' --connect-timeout 10 --max-time 180 --silent --show-error \
      --header @- --json "$2" --output "$scratch/response.json" --write-out '%{http_code}' "$api_url$1") || return 1
  case "$status" in
    200|202) cat "$scratch/response.json" ;;
    *)
      printf 'Opsbay could not complete %s (HTTP %s).\n' "$3" "$status" >&2
      case "$status" in
        400) printf 'Check the app, environment and image tag.\n' >&2 ;;
        401) printf 'Check that your token is active under Workspace settings → API tokens.\n' >&2 ;;
        403) printf 'Use a token with deploy:write from the workspace that owns the app.\n' >&2 ;;
        404) printf 'Check that the app and environment exist in that workspace.\n' >&2 ;;
        409) printf 'Check Deployments for a pending deploy or a staged version, and verify the image digest.\n' >&2 ;;
        429) printf 'Retry in a minute.\n' >&2 ;;
        503) printf 'Check with Opsbay support if registry access has not been set up, or retry in a few minutes.\n' >&2 ;;
      esac
      request_id=$(jq -r '.error.requestId // empty | strings | select(test("^[A-Za-z0-9_-]{1,128}$"))' "$scratch/response.json" 2>/dev/null || true)
      if [[ -n "$request_id" ]]; then printf 'Request ID: %s\n' "$request_id" >&2; fi
      return 1
      ;;
  esac
}

credentials=$(post /api/v1/registry/push-token "$(jq -nc --arg app "$app" --arg environment "$environment" '{app:$app,environment:$environment}')" 'registry login')
registry=$(jq -er '.data.registry | select(test("^[0-9]{12}[.]dkr[.]ecr[.][a-z]{2}(-[a-z]+)+-[0-9]+[.]amazonaws[.]com$"))' <<< "$credentials")
repository=$(jq -er '.data.repository | select(test("^[a-z0-9]+([._/-][a-z0-9]+)*$"))' <<< "$credentials")
username=$(jq -er '.data.username | select(. == "AWS")' <<< "$credentials")
jq -er '.data.password | strings | select(length > 0)' <<< "$credentials" |
  docker login --username "$username" --password-stdin "$registry"
unset credentials
logged_in=true

docker buildx build --platform linux/arm64 --tag "$registry/$repository:$tag" --push --metadata-file "$metadata" .
digest=$(jq -er '."containerimage.digest" | select(test("^sha256:[0-9a-f]{64}$"))' "$metadata")
post /api/v1/deploy "$(jq -nc --arg app "$app" --arg env "$environment" --arg tag "$tag" --arg digest "$digest" '{action:"deploy",app:$app,environment:$env,image_tag:$tag,image_digest:$digest}')" deployment |
  jq -e 'if .data.success == true then {deploymentId: .data.deploymentId, imageTag: .data.newImageTag} elif .approvalRequired == true and .approvalId then {held: true, approvalId} else error("Opsbay did not accept the deployment") end'
