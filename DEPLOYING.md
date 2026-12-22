# Deploying a Docker app with Temporal and GitHub Actions

GitHub Actions builds the image. A Temporal workflow runs the rollout: it deploys to each environment in order, checks health, waits for approval where you ask it to, and rolls back if a target goes unhealthy. Every step reports back to GitHub as a `deploy/<target>` commit status that links to the workflow in the Temporal UI.

Drop `.github/` and `deployer/` into the app's repo.

**This repo's setup:** local mode on the NAS against Temporal Cloud. GitHub's runners build and push the image and start the rollout with the `TEMPORAL_API_KEY` secret; the worker runs in Docker on the NAS (`deployer/docker-compose.deployer.yml`), connects out to Cloud with its own API key, and runs `docker compose` on the app's folder. Nothing on the NAS is opened to the internet. If the NAS is offline, rollouts wait in Temporal until the worker is back; the worker retries quietly while the network is down, and stops with a clear error if the key or namespace is refused.

```mermaid
sequenceDiagram
    participant GHA as GitHub Actions
    participant T as Temporal Cloud
    participant W as Deployer worker
    participant H as App host
    GHA->>GHA: release.yml: test, build, push image (pinned by digest)
    GHA->>T: signal-with-start ReleaseQueueWorkflow (one per app)
    Note over T,W: runs one DeployWorkflow at a time, newest release next
    T->>W: workflow and activity tasks
    loop each target, in order
        opt require_approval
            W-->>W: wait for the "approve" Update (approve.yml or CLI)
        end
        W->>GHA: dispatch deploy.yml (action=deploy), then poll the run
        GHA->>H: SSH: compose-deploy.sh deploy
        W->>H: health check, soak, health check again
        alt unhealthy
            W->>GHA: dispatch deploy.yml (action=rollback)
        end
        W->>GHA: commit status deploy/<target>
    end
```

That's actions mode. In local mode the worker runs `compose-deploy.sh` on the host itself instead of dispatching `deploy.yml`.

## What's here

| File | What it does |
| --- | --- |
| `.github/workflows/release.yml` | On push to main: test, build and push to GHCR, then hand the release to the app's queue in Temporal. Finishes in minutes. |
| `.github/workflows/deploy.yml` | One deploy or rollback of one environment over SSH. DeployWorkflow dispatches it. |
| `.github/workflows/approve.yml` | Approve or reject a held target from the Actions tab. |
| `.github/workflows/deployer-test.yml` | Tests the deployer when `deployer/` changes, including replays of recorded rollouts. |
| `deployer/workflows/queue.go` | `ReleaseQueueWorkflow`: one per app, rolls out one release at a time, always the newest next. |
| `deployer/workflows/deploy.go` | `DeployWorkflow`: approval gate, deploy, verify, soak, rollback, commit statuses. |
| `deployer/activities/` | GitHub API calls (dispatch, poll a run, commit status), health checks, local compose. |
| `deployer/scripts/compose-deploy.sh` | The actual deploy and rollback on the host. Safe to repeat. |
| `deployer/cmd/worker/main.go` | The worker. |
| `deployer/Dockerfile`, `deployer/docker-compose.deployer.yml` | Run the worker as a container next to the app. |

## Pick a mode

| | actions | local |
| --- | --- | --- |
| Where the deploy runs | A GitHub-hosted runner, over SSH | The worker, on the app host |
| Host reachable from GitHub? | Needed (SSH) | Not needed: outbound connections only |
| Where the worker runs | Anywhere with outbound internet | On the app host |
| Fits | habit-tracker-go on EC2, any VPS | gridfinity-editor on the NAS |

Health checks run on the worker (in local mode, on the target's host), so the health URL has to be reachable from there.

## Set up

**1. Temporal Cloud.** Create a namespace and a namespace-scoped service account with write access, then an API key for it. Store the key only as a GitHub secret and in the worker's environment, and rotate it at least every 90 days. Temporal Cloud doesn't accept GitHub's OIDC tokens today, so the key has to be stored.

**2. GitHub credentials for the worker.** In actions mode the worker dispatches `deploy.yml` and posts commit statuses. In local mode it only posts statuses, and runs without credentials if you don't want those.
- GitHub App (recommended): repository permissions *Actions: Read and write* and *Commit statuses: Read and write*, installed on the app repo. Set `GITHUB_APP_ID`, `GITHUB_APP_INSTALLATION_ID` and `GITHUB_APP_PRIVATE_KEY_FILE` (or `GITHUB_APP_PRIVATE_KEY`).
- Or a fine-grained token on that one repo with the same two permissions, as `GITHUB_TOKEN`.

**3. Run the worker.**
```sh
cd deployer
go mod tidy                 # creates go.sum; needs Go 1.26+ (older Go downloads it)
go test ./...
TEMPORAL_ADDRESS=<ns>.<acct>.tmprl.cloud:7233 TEMPORAL_NAMESPACE=<ns>.<acct> \
TEMPORAL_API_KEY=... GITHUB_TOKEN=... go run ./cmd/worker
```
For a long-running worker, build the image (`docker build -t ghcr.io/<you>/deployer deployer/`) and run it with `docker-compose.deployer.yml`. For local mode it needs the Docker socket and the app's directory, mounted at the same path as on the host.

In local mode the host sets its own rules, because the image and the approval setting arrive with the release:
- `ALLOWED_IMAGE` (required): the one image repository this worker may deploy, always by digest. This also stops another app's release from replacing this one if it lands on the wrong queue.
- `REQUIRE_APPROVAL=true`: refuse a release that nobody approved, even if `DEPLOY_TARGETS` forgot `require_approval`. This catches mistakes, not a stolen Temporal key: a key that can start a rollout can also approve it.

**4. Repository settings** (Settings > Secrets and variables > Actions):
- Secret `TEMPORAL_API_KEY`.
- Variables `TEMPORAL_ADDRESS`, `TEMPORAL_NAMESPACE`, `DEPLOY_MODE` (`actions` or `local`), `DEPLOY_TARGETS`, and optionally `APP_NAME` (defaults to the repo name) and `DEPLOY_TASK_QUEUE` (defaults to `deployments`). For one environment on the NAS (`127.0.0.1` works because `docker-compose.deployer.yml` gives the worker host networking; use the host port from the app's `.env`):
  ```json
  [{"name": "nas", "health_url": "http://127.0.0.1:8080/api/health"}]
  ```
  For staging, then production behind an approval:
  ```json
  [{"name": "staging", "health_url": "https://staging.example.com/api/health"},
   {"name": "production", "health_url": "https://example.com/api/health", "require_approval": true}]
  ```
- Actions mode only: an environment per target (`staging`, `production`) holding the secrets `DEPLOY_HOST`, `DEPLOY_USER`, `DEPLOY_SSH_KEY` and `DEPLOY_KNOWN_HOSTS` (from `ssh-keyscan`, checked once), and the variables `APP_DIR` and `COMPOSE_SERVICE`. Don't add required reviewers there if the workflow already asks for approval.

**5. Point the app's compose file at the pinned image.** The deploy script picks the image through `APP_IMAGE`. For gridfinity-editor, replace `build: .` with:
```yaml
    image: ${APP_IMAGE:-ghcr.io/sakeththota/gridfinity-editor:latest}
```
New GHCR packages are private, so either make the package public or give whoever pulls a token that can read packages. In actions mode that's `docker login ghcr.io` once on the host. In local mode the pull goes through the worker container's Docker CLI, so mount a Docker config that holds the login into it (see `docker-compose.deployer.yml`).

**6. Push to main.** The release run's summary shows the workflow ID: `deploy-<app>-<commit sha>`.

## Add another app

Each app gets its own worker and its own task queue. A queue name that doesn't match on both sides isn't an error in Temporal, the release just waits.
1. Copy `.github/` and `deployer/` into its repo.
2. Repository variable `DEPLOY_TASK_QUEUE`, for example `deployments-habits`, next to the ones in step 4.
3. On the host, `TASK_QUEUE` in `deployer/.env` with the same value, plus `COMPOSE_PROJECT_NAME=<app>-deployer`: without it, a second `deployer` folder would replace the first app's worker.
4. In `docker-compose.deployer.yml`, the app's `COMPOSE_SERVICE` and `ALLOWED_IMAGE`, and an `image:` name of its own for the worker.

## Day to day

- **Approve:** run `approve.yml` from the Actions tab, or
  ```sh
  temporal workflow update execute --workflow-id deploy-<app>-<sha> --name approve \
    --input '{"target": "production", "approve": true, "by": "saketh"}'
  ```
  An Update, rather than a Signal, so a wrong target or a duplicate decision is refused on the spot.
- **Status:** `temporal workflow query --workflow-id deploy-<app>-<sha> --name status`
- **Stop a rollout:** `temporal workflow cancel --workflow-id deploy-<app>-<sha>`. A deploy in progress stops first (a running image pull within about a minute) and is then rolled back. The queue goes on to the next release, if there is one.
- **Several releases:** they roll out one at a time. A newer one replaces one that hasn't started, and stops one that's still waiting for approval (it ends as `superseded`), so after several merges, approve the newest and it brings all of them. A release that nobody answers keeps waiting: there is no time limit. See what's running and what's next with
  `temporal workflow query --workflow-id release-queue-<app> --name queue`
- **Stop everything:** `temporal workflow cancel --workflow-id release-queue-<app>`. The next push starts a new queue.
- **Redeploy a commit:** re-run `release.yml`. While that commit's rollout is still going, the re-run changes nothing.

## Changing the workflow code

A rollout waits for approval for as long as it takes, and a waiting workflow replays its history on whatever code the worker is running. Before you deploy a change to `DeployWorkflow`, either check that nothing is waiting:
```sh
temporal workflow list --query 'WorkflowType="DeployWorkflow" AND ExecutionStatus="Running"'
```
or guard the change with `workflow.GetVersion`. `go test ./...` replays the recorded rollouts in `deployer/workflows/testdata/` and fails if a change would break one like them; `deployer-test.yml` runs it on every pull request that touches `deployer/`. (Temporal's first choice, Worker Versioning, needs the old and new worker running side by side until the old rollouts finish, which isn't worth it for one container on a NAS.) Activity code can change freely. And don't let the deployer deploy itself: if a bad build breaks it, nothing is left to roll it back.

**Order matters when `release.yml` changes too:** update the worker on the host first, then merge. A release that needs a workflow the worker doesn't have yet waits until the worker is updated.

## Known limits

- **Rollouts from before the queue.** One that was already waiting when the worker was updated to `ReleaseQueueWorkflow` can still be approved, but the queue doesn't know about it. Approve or reject it before the next release.
- **Duplicate dispatch.** If a dispatch's response is lost and the retry can't see the new run in the list yet, a second run can start. Deploys are idempotent, so the cost is a wasted job.
- **The Docker socket** gives the local-mode worker root on the host. Running the worker binary as a service in the `docker` group is no safer. Keep that host's Temporal API key and GitHub token scoped to this one app.
