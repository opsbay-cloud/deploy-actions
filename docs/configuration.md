# Configure your app

Save [the sample configuration](../examples/opsbay/config.yaml) as `.opsbay/config.yaml` in your app repository. Check out that repository in the job before calling Deploy or PR. Deploy supports a configurable listening port. [PR environments](pr.md) require Dedicated and use port `3000`.

| Entry | When it applies |
| --- | --- |
| `environments.stage`, `environments.prod` | When you deploy to that named environment. |
| `environments.global.env` | Environment variables shared across deployments. |
| `environments.pr` | Replicas, resources, and environment variables for a PR environment. |
| `environments.prod-staged` | Staged overrides: environment variables for the version that waits on the Staged address of `prod`. |
| `services`, `environments.<name>.relationships` | The databases, Redis and bucket the app uses, and which of them each environment is connected to. See [Databases, Redis and buckets](#databases-redis-and-buckets). |

When you omit `config_file`, Deploy and PR use `.opsbay/config.yaml` if it exists. To require a file, set `config_file` to its path in the checkout, even for the default path. A missing required file, an unreadable file, or invalid YAML stops Deploy and PR create/update before submission. Use a single YAML document. PR removal skips configuration.

## Environment names

Use `dev`, `test`, `stage` or `prod` when adding a named environment in the portal. For an existing numbered environment, copy its exact name from Opsbay into Deploy or Promote. Registry Login looks up an existing environment by name. Supported prefixes are `pr-`, `preview-`, `feature-` and `branch-`, followed by a digit. The rest may contain lowercase letters, digits or hyphens. Names have at most 50 characters and end in a letter or digit. The suffix `-staged` is reserved for staged releases.

For `prod-staged`, see [Staged settings](#staged-settings). For secrets that apply to every environment, see [runtime secret targets](runtime-secrets.md).

## Reuse settings

Set `inherits: stage` to start with the settings in `stage` and override them for the target environment. The parent must exist and have no parent of its own. A target can override a variable declared in its parent. Reserve `global.env` for names shared across environments. Deploy rejects a global name repeated in the target or its parent.

| Setting | What to set |
| --- | --- |
| `container_port` | The port your app listens on. Defaults to `3000`. |
| `replicas` | Number of app instances. |
| `health_check_path` | A path such as `/healthz` that responds without sign-in. HTTP status codes 200–399 pass. Omitting the key keeps the saved path. If no path is configured, Opsbay checks the listening port. |
| `startup_grace_seconds` | Set a whole number from 10 to 900 seconds. Omit the setting to keep the saved value. Set `startup_grace_seconds: null` to clear the override and use the 300-second default. |
| `env` | A list of `name` and `value` pairs for settings such as `LOG_LEVEL`. Manage sensitive values through Opsbay secrets. |
| `resources` | CPU and memory requests and limits. With AIScale active, a deploy can succeed without applying these values. To manage them in CI, choose **Fixed** in **Settings → Scaling** and save. Saving Fixed also disables autoscaling. |
| `autoscaling` | Optional minimum, maximum, and scaling triggers. |

To rotate app credentials from your workflow, follow [Create or rotate runtime secrets](runtime-secrets.md).

## Staged settings

The first deploy to an empty environment goes **directly live**, even with `strategy: staged`. Once `prod` has a live version, set `strategy: staged` on the Deploy step to test the next version as a Preview before promotion. Put regular production variables in `environments.prod.env` and test overrides in `environments.prod-staged.env`.

For a secret, open **Config & secrets → Secrets → Add secret**. Under **Applies to**, select `prod` for production or its Staged overrides for the version under test. After promotion, the same image uses the ordinary production variables and secrets. [Promote a release](promote.md)

## Network access

Set `network_access` to `public` for internet access, `private` for internal access or `vpn` for VPN access. VPN requires a Dedicated workspace with its internal gateway enabled. To switch modes, set the new value. When omitted, an inherited value takes precedence over the saved setting. The deploy summary shows **Private access** for private environments.

## Autoscaling

Put these keys under the environment’s `autoscaling` entry. The workspace’s plan and resource quotas apply. If the portal already controls scaling, omit `enabled` to follow its saved setting. Conflicting on/off settings can stop a deploy.

Include the full list of triggers you want to use whenever you enable or update trigger-based autoscaling, even if you only change `max_replicas`. The list must contain at least one trigger. If the environment uses HTTP sleep, turn it off before enabling trigger-based autoscaling.

| Keys | What to set |
| --- | --- |
| `enabled`, `min_replicas`, `max_replicas`, `scale_to_zero` | Scaling intent, replica bounds and whether the scaler can drop to zero. |
| `triggers` | List of rules. CPU and memory use `type: cpu` or `memory` with `utilization_percentage`. HTTP uses `type: http` with `requests_per_second`. Cron uses `type: cron` with `schedule`, `desired_replicas`, optional `end_schedule` and `timezone`. For Starter, Pro and Ultra, choose CPU or cron. Dedicated also supports memory and HTTP. |
| `polling_interval_seconds`, `cooldown_seconds` | Polling interval and cooldown in seconds. These apply with any preset. |
| `behavior_preset` | Select `balanced`, `burst`, `paced` or `custom_policy`. Omit this key to keep the saved profile. New configurations start with `balanced`. |
| `behavior.scale_up`, `behavior.scale_down` | Each accepts `max_pods`, `period_seconds` and `stabilization_window_seconds`. |
| `behavior.min_ready_seconds` | How long an instance must stay ready before the rollout counts it as available. |
| `behavior.termination_grace_period_seconds` | Time an instance has to shut down gracefully before it is stopped. |

### Choose a scaling profile

| Profile | When to use it |
| --- | --- |
| `balanced` | Scale up at the normal rate. When scaling down, keep the highest replica recommendation from the last five minutes. |
| `burst` | Handle recurring traffic peaks. Scale up at the normal rate. The scale-down window extends to ten minutes. |
| `paced` | Limit startup pressure on a database or another service. Add at most one replica every 30 seconds. Scale down with the same five-minute window as `balanced`. |
| `custom_policy` | Supply your own scale-up and scale-down rules under `behavior`. Omitted rules use the balanced defaults. |

For example, this stage environment can grow from one to three replicas when CPU utilization exceeds its 65% target. The `burst` profile keeps capacity available between peaks.

```yaml
environments:
  stage:
    autoscaling:
      enabled: true
      min_replicas: 1
      max_replicas: 3
      behavior_preset: burst
      triggers:
        - type: cpu
          utilization_percentage: 65
```

With scale-to-zero enabled, `cooldown_seconds` controls the wait after the last active trigger before the final replica stops. Its default is 600 seconds with `burst` and 300 seconds with the other profiles. The default polling interval is 30 seconds.

## HTTP settings

On Dedicated, set `http` under the target environment. This example changes the request size limit, buffering and response headers for production.

```yaml
environments:
  prod:
    http:
      max_request_body_size: 8m
      buffer_requests: true
      response_headers:
        X-Content-Type-Options: nosniff
```

| Key | Value |
| --- | --- |
| `max_request_body_size` | Maximum request body size as a string, for example `8m`. |
| `buffer_requests`, `buffer_responses` | Boolean request and response buffering settings. |
| `proxy_buffer_size`, `busy_buffer_size` | Buffer sizes such as `8k` and `32k`. |
| `proxy_buffers` | A mapping with `count` and `size`, for example `{ count: 8, size: 16k }`. |
| `server_tokens` | Boolean controlling whether the server includes its version. |
| `response_headers` | A mapping from header names to literal strings. Headers apply across response status codes. |

## Databases, Redis and buckets

Declare the resources the app uses under `services:` and connect them to an environment under its `relationships:`. Before each deploy, Deploy sends both to Opsbay: what is missing is created, what exists is connected, and the job summary lists what happened.

```yaml
services:
  db:
    type: postgresql
    database: shop
  cache:
    type: redis
  media:
    type: object-storage
environments:
  stage:
    relationships:
      DATABASE: db
      REDIS: cache
      S3: media
  prod:
    inherits: stage
```

| Relationship | Service type | The environment receives |
| --- | --- | --- |
| `DATABASE` | `postgresql` with a `database` name | `DATABASE_URL` for the database's own user. |
| `REDIS` | `redis` | `REDIS_URL`, for every environment of the app. |
| `S3` | `object-storage` | `S3_BUCKET` and `S3_REGION` of the app's bucket, for every environment. |

- A service name is a lowercase letter followed by lowercase letters, digits or hyphens. A database name is a lowercase letter followed by lowercase letters or digits.
- An environment that `inherits` another starts from its parent's relationships and adds its own.
- **PostgreSQL** (Dedicated): a database the workspace's PostgreSQL does not have yet is added and gets its own user a few minutes later. The environment is connected on the next deploy after that. The file never sets up PostgreSQL itself; a workspace admin does that once in Opsbay under **Resources → Databases**.
- **Redis**: connects to the workspace's Redis when it is active. The file never activates Redis.
- **Object storage** (Dedicated): the app's bucket is created when it has none.
- A pull-request environment is never connected to a database.
- Nothing is ever deleted. When you remove a `DATABASE` relationship the file made, that environment stops receiving `DATABASE_URL`; the database and its data stay. Keep the `services:` key, even as `services: {}`, so Deploy asks Opsbay to detach it. Without a `services:` key Deploy sends nothing about resources.
- What the file may add, connect or create is a workspace setting in Opsbay (**Settings → General → Config file**). All three are allowed by default. A refused item in the job summary says which setting stopped it.

A refusal, for example PostgreSQL not set up for the workspace, is a warning in the job and the deploy goes ahead without that variable. If Opsbay cannot be asked at all, Deploy stops before the deployment request.

## Redirects

On Dedicated, to manage redirects with Deploy, save a list in `.opsbay/redirects.yaml`.

```yaml
redirects:
  - from: /old-help
    to: /help
    status: 301
```

Start `from` with `/`. For `to`, use a path starting with `/` or a full HTTP or HTTPS URL. Supported statuses are `301`, `302`, `307`, and `308`. If you omit `status`, Opsbay uses `301`. Deploy also accepts `.opsbay/redirects.csv` with `from,to,status` headers when the YAML file is absent.

Omit both files to keep the current rules. Set `redirects: []` in the YAML file to clear only the rules managed by CI for this environment. Rules saved in the portal stay in effect and take precedence when both sources specify the same `from` path.
