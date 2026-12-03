# Local enclave stack

Run the enclave loop on a laptop: setup-app (in DOCKER mode, or KUBERNETES mode against a local kind
cluster with `--k8s`) and the trusted-output-app from sibling checkouts, plus a small stand-in for the management app that lets you trigger jobs, watch their
status and read the decrypted results. No Postgres, Clerk or SeaweedFS.

```
./dev-enclave.ts up            # keys, env files, sample images, then docker compose up
./dev-enclave.ts up --k8s      # the same, with setup-app running jobs in a kind cluster
./dev-enclave.ts run offline   # queue a job (or use the buttons at http://localhost:4000)
./dev-enclave.ts smoke         # run sample jobs in the background and check the outcome; exit 0 = pass
./dev-enclave.ts down          # stop everything, remove research containers (and Jobs)
./dev-enclave.ts clean         # down + delete the kind cluster + forget jobs; --keys / --images go further
```

From the repo root the same commands are `npm run enclave -- up` and so on; `npm run enclave:test`,
`enclave:typecheck` and `enclave:format` cover this directory.

## Prerequisites

- Docker with the compose plugin (rootless Docker and Docker Desktop both work).
- `npm install` in the experiments repo root.
- `setup-app` and `trusted-output-app` checkouts next to the experiments repo, or `SETUP_APP_DIR`
  and `TOA_DIR` pointing at them. setup-app's DOCKER mode forwards the AWS data variables only
  from its `local-dev-enclave` branch onwards (`RESEARCH_CONTAINER_ENV`). With a checkout that
  lacks it, `up` warns, skips the `tutor` sample and the page shows a banner; the offline sample
  and pasted code still run, but nothing can read S3.
- Optional, for the `tutor` sample: a Harbor login (see below) and an AWS SSO session.
- Optional, for `--k8s`: [kind](https://kind.sigs.k8s.io/docs/user/quick-start/#installation)
  (`brew install kind` on macOS). kubectl isn't needed; the scripts run it inside the kind node.

## What `up` does

1. Generates two RSA-4096 key pairs under `state/keys/` on the first run:
   `enclave.*` signs the JWTs setup-app and the TOA send to the management app (the stand-in
   verifies them), `reviewer.*` is the member reviewer key results are encrypted for (the stand-in
   decrypts with it). `--fresh-keys` replaces them.
2. Exports credentials from `AWS_PROFILE` (default `ose-dev`) with
   `aws configure export-credentials`. If that fails you get the `aws sso login` hint and the stack
   still starts; only the `tutor` sample needs it. `--no-aws` skips the attempt.
3. Writes `state/{setup-app,toa,bma,compose}.env` (gitignored, mode 0600).
4. Starts the stack's image registry (`registry` below), then builds the sample images and pushes them
   to it: `127.0.0.1:5055/enclave-dev/sample-offline:{latest,fail}` always, and
   `127.0.0.1:5055/enclave-dev/sample-tutor:latest` when its Harbor base image is readable.
5. `docker compose up --build` with the three services below. Ctrl-C stops them and removes any
   research containers setup-app left behind.

| service     | what                                                                                      | reachable at                 |
| ----------- | ----------------------------------------------------------------------------------------- | ---------------------------- |
| `bma`       | management app stand-in (`standin/`), own image, repo bind-mounted, `tsx watch`           | http://localhost:4000 (page) |
| `toa`       | trusted-output-app `dev` target, `src/` bind-mounted for hot reload                       | http://localhost:3002        |
| `setup-app` | the setup-app checkout, `src/` bind-mounted, `tsx watch src/scripts/poll.ts`              | logs only                    |
| `registry`  | `registry:2.8.3`, the images setup-app pulls; layers in the `enclave-dev-registry` volume | 127.0.0.1:5055               |

They share the `enclave-dev` network; research containers join it through
`RESEARCH_CONTAINER_NETWORK`, which is how they reach `http://toa:3002`. Nothing needs to reach the
host, which matters under rootless Docker (its default networking cannot reach host loopback).

## The page

Each job shows its status timeline as setup-app and the research container report it
(`JOB-READY → JOB-PROVISIONING → JOB-RUNNING` with any progress messages → `RUN-COMPLETE`, or
`JOB-ERRORED` with the message), with relative times that keep updating (hover for the exact
timestamp). Below it are the files the TOA delivered: CSVs as tables, text and logs as text,
anything else as a download. Logs are shown exactly when the pipeline delivers them: setup-app
uploads a failed container's output through the TOA, and a `log` sent next to a `result` is shown
too. The encrypted zips are kept under `state/jobs/<jobId>/`. Enclave auth failures (bad or
missing JWT) are listed at the top because a key mismatch is the usual reason nothing happens.

Trigger a job with the sample buttons, with any image name, or from a terminal:

```
./dev-enclave.ts run offline              # writes a CSV and uploads it
./dev-enclave.ts run offline-fail         # exits 1 after JOB-RUNNING: error path, logs uploaded
./dev-enclave.ts run tutor                # queries Tutor parquet data in S3 (needs AWS + Harbor)
./dev-enclave.ts run --image some/image:tag --title "my study"
```

### Run your own code

The second form on the page takes a base image (default `python:3.12-slim`; the OpenStax
`python-base` is suggested when its tag is configured) and a Python script. Submitting it creates a
job at `JOB-PACKAGING`, like the containerizer step in the real pipeline. `./dev-enclave.ts up`
polls the stand-in for such jobs, builds `127.0.0.1:5055/enclave-dev/code-<id>:latest` on the host and
pushes it to the registry
(`samples/code/Dockerfile`: the base image, the script as `main.py`, and `runner.py`), then
the job becomes `JOB-READY` and setup-app runs it as usual. A failed build shows up as
`JOB-ERRORED` with the build log on the job card.

The script only has to write CSV files in its working directory. `runner.py` reports
`JOB-RUNNING` before running it, uploads every `*.csv` afterwards in one request (the pipeline
accepts one results delivery per job), and exits non-zero if the script raised, exited non-zero or
wrote no CSV, so the container's output arrives as the job's log. It also puts a
`progress(message)` function in the script's globals: each call is a `JOB-RUNNING` update with
that message, which the timeline shows as it arrives (the default script sends five, a second
apart, as does the offline sample). Do not upload from the script as well. Python only: the base
image must provide `python`.

From a terminal: `./dev-enclave.ts run --code path/to/main.py [--base-image IMAGE] [--title T]`.
The build context of each job is kept under `state/builds/<jobId>/`.

### Debugging with VS Code

Every service runs under `tsx watch --inspect`, and the inspector ports are published on
localhost: setup-app on 9229, trusted-output-app on 9230, the stand-in on 9231
(`SETUP_APP_DEBUG_PORT`, `TOA_DEBUG_PORT`, `BMA_DEBUG_PORT` to change them). Open
`enclave-dev.code-workspace` in VS Code: it holds this directory, setup-app and the
trusted-output-app as workspace folders and an attach configuration for each service, plus a
compound that attaches to all three. The repo's `.vscode/launch.json` has the same configurations
for when the experiments repo itself is open. Breakpoints in the apps' `src/` work through tsx's
source maps, and `restart: true` reattaches after a hot reload. Both assume the sibling-checkout
layout; edit `localRoot` (or the workspace folder paths) otherwise.

The stand-in implements what setup-app and the TOA call on the real management app:
`GET /api/studies/ready`, `PUT /api/job/:id`, `GET /api/job/:id/status`, `GET /api/job/:id/keys`,
`POST /api/job/:id/results`, with RS256 JWT verification against `enclave.pub.pem` (`--no-verify-jwt`
turns failures into warnings). `GET /jobs.json` dumps its jobs and the JWT failures it recorded.

### Images and the registry

setup-app pulls a job's image before it creates the container, as it does from Harbor in a real
enclave, so every image a job names has to be pullable. `up` therefore runs a registry in the compose
project and pushes everything it builds there. The registry keeps its layers on disk in the
`enclave-dev-registry` volume, so they survive `down` and later pushes only send what changed;
`clean --images` removes the volume with the images. To run an image of your own, push it there first:

```
docker tag my-study 127.0.0.1:5055/enclave-dev/my-study:latest
docker push 127.0.0.1:5055/enclave-dev/my-study:latest
./dev-enclave.ts run --image 127.0.0.1:5055/enclave-dev/my-study:latest
```

Use `127.0.0.1`, not `localhost`, in image names. Docker Desktop's daemon resolves `localhost` to `::1`
inside its VM, where connections are dropped rather than refused, so each pull of a `localhost/...`
name stalls on a 30-second dial timeout per attempt (HTTPS, then HTTP): about a minute per job before
setup-app gives up on the pull and runs whatever copy is local. Images used to be built locally as
`localhost/enclave-dev/...`, which is why every job sat at `JOB-READY` for a minute.

## Smoke test

`./dev-enclave.ts smoke` checks that setup-app runs jobs correctly, with no clicking. It's meant
to be run by hand before and after a setup-app change, and its output compared. It:

1. prepares everything `up` does except AWS and the tutor sample, so it needs no SSO session or
   Harbor login;
2. starts the stack in the background (`docker compose up --detach --wait`), with the stand-in
   keeping its jobs in `state/smoke/` (emptied at the start of each run), so your jobs from `up`
   are neither seen nor touched;
3. submits three jobs at once and polls `/jobs.json` and `docker ps` until every job has finished,
   its research container is gone and nothing has changed for 15 seconds;
4. prints a PASS or FAIL line per check, runs `down` and exits 1 if any check failed.

| job             | what it exercises                                                   |
| --------------- | ------------------------------------------------------------------- |
| `offline`       | the success path: progress messages, results upload and decryption  |
| `offline-fail`  | the container exits 1: setup-app reports `JOB-ERRORED` and the logs |
| `missing-image` | the image is not in the registry: launching fails, nothing runs     |

For each job it checks the exact status history (so a failure reported twice, or a status after the
end, fails), that the job was launched exactly once (or never, for `missing-image` in Docker mode) and never had two
research containers, that it reached `RUN-COMPLETE` or `JOB-ERRORED` within `--timeout` seconds
(default 60), that its research container was removed, and what was delivered: the exact
`results.csv`, or a log with the container's output, or nothing. For the stack it checks that the
stand-in saw no JWT failures and that the setup-app container neither stopped nor restarted.

A failed `offline-fail` run shows two `JOB-ERRORED`: setup-app's, with the container's exit code,
and the one the management app records for the log-only delivery that follows. The real management
app records both too.

`--keep` leaves the stack running afterwards, so you can open the page (it shows only the smoke jobs)
and the containers; stop it with `./dev-enclave.ts down`. `smoke` refuses to start while the stack is
already up.

`smoke --k8s` runs the same jobs and checks with setup-app in Kubernetes mode (see below), looking at
research Jobs instead of containers. Where a provider behaves differently today, the scenario in
`smoke.ts` records that as a known divergence: those checks print `KNOWN` instead of `PASS`, with the
reason underneath, and still fail if the behaviour changes. Today there is one: in Kubernetes mode
the kubelet pulls the image after the Job is accepted, so `missing-image` is launched once and goes
through `JOB-PROVISIONING` before setup-app reports the pull failure as `JOB-ERRORED`.

## Kubernetes mode

`up --k8s` and `smoke --k8s` run setup-app with `DEPLOYMENT_ENVIRONMENT=KUBERNETES` against a
single-node [kind](https://kind.sigs.k8s.io/) cluster called `enclave-dev`. setup-app itself still
runs in compose, so hot reload and the debugger work as in Docker mode; only the research jobs move
into the cluster. The pieces, all set up by the script (`kind.ts`), so there is nothing to do by hand:

- **The cluster** is created on the first `--k8s` run (about 40s) from a pinned node image
  (Kubernetes 1.37; setup-app needs 1.31 or later), and reused after that. `down` leaves it
  running, so the next `up --k8s` starts at once; `clean` deletes it. The node takes about 400 MB
  of memory at idle, so on a laptop stop it when you're done for the day with
  `docker stop enclave-dev-control-plane`. The next `--k8s` run starts it again and waits for the
  cluster's DNS to come back (about 35s).
- **Images:** the node's containerd maps `127.0.0.1:5055` to the compose registry over kind's `kind`
  Docker network (kind's local-registry setup), so image names are the same in both modes.
- **The trusted-output-app:** research pods reach `http://toa:3002` through a `toa` Service with no
  selector, whose EndpointSlice points at the TOA container's address on the `kind` network. `up`
  keeps it current if compose recreates the container.
- **setup-app's access:** a ServiceAccount in namespace `enclave` with a Role for Jobs, pods and pod
  logs, and a long-lived token. Its token, CA and namespace are written to
  `state/k8s/serviceaccount/` and mounted where `K8S_SERVICEACCOUNT_PATH` points. setup-app reaches
  the API server at `https://enclave-dev-control-plane:6443` on the `kind` network.
- **Pull secret:** setup-app always names `HARBOR_PULL_SECRET` in its Jobs, so the script creates a
  `harbor-pull` secret with dummy credentials, which the local registry ignores.

`compose.k8s.yaml` is layered over `compose.yaml` only in this mode, to put the registry, the TOA
and setup-app on the `kind` network; Docker mode never needs it. Research pods get only what
setup-app's Kubernetes mode hands them (`TRUSTED_OUTPUT_ENDPOINT`, plus `BQ_*` when set), so the
`tutor` sample is skipped.

To look around: `kubectl --context kind-enclave-dev -n enclave get jobs,pods` (kind adds the context
to your kubeconfig).

## Sample data in AWS

The OpenStax enclave's research images read Tutor parquet files from S3 through DuckDB using
`HIGHLIGHTS_S3_BUCKET_NAME`, `HIGHLIGHTS_S3_BUCKET_PREFIX`, `HIGHLIGHTS_S3_BUCKET_REGION` and the
default AWS credential chain. In ECS those come from the task definition and task role; locally,
`up` puts them and the exported SSO credentials into setup-app's env and names them in
`RESEARCH_CONTAINER_ENV`, which setup-app's DOCKER mode copies into every research container.

Defaults point at the dev enclave account: profile `ose-dev`, bucket `openstax-enclave-data-dev`,
prefix `/tutor/v2/`, region `us-west-2`. Override with the same-named environment variables. The
enclave's RDS database has no path from a laptop, so only the S3-backed queries work here.

SSO sessions expire; run `aws sso login --profile ose-dev` and `./dev-enclave.ts up` again. The
changed env file makes compose recreate `setup-app`, and the next research container gets the new
credentials.

## Harbor login

`harbor.safeinsights.org/openstax/*` (the research base images) is a private project; anonymous
pulls get 401. Harbor signs users in with OIDC, so a `docker login` needs the CLI secret: sign in
at https://harbor.safeinsights.org/ in a browser, open your user profile (top right) and copy the
CLI secret, then run `docker login harbor.safeinsights.org` with your username and that secret.
`up` detects the missing login, offers to run it, and otherwise skips the tutor sample. For
non-interactive use, fill `docker-auth.local` (same shape as setup-app's `local/docker-auth.local.example`: `username`, `password`, `serveraddress`).

`SAMPLE_TUTOR_BASE_IMAGE` picks the base image tag; the default is the newest `python-base` at the
time of writing. List tags with the Harbor UI or
`curl -u USER:SECRET https://harbor.safeinsights.org/api/v2.0/projects/openstax/repositories/python-base/artifacts`.

## Settings

| variable                      | default                       | meaning                                |
| ----------------------------- | ----------------------------- | -------------------------------------- |
| `TOA_DIR`                     | `../trusted-output-app`       | trusted-output-app checkout            |
| `BMA_PORT`                    | `4000`                        | host port of the stand-in page         |
| `REGISTRY_PORT`               | `5055`                        | host port of the image registry        |
| `MEMBER_ID`                   | `openstax`                    | JWT issuer both apps send              |
| `AWS_PROFILE`                 | `ose-dev`                     | profile to export credentials from     |
| `SAMPLE_TUTOR_BASE_IMAGE`     | newest `openstax/python-base` | base for the tutor sample              |
| `HIGHLIGHTS_S3_BUCKET_NAME`   | `openstax-enclave-data-dev`   | S3 data bucket                         |
| `HIGHLIGHTS_S3_BUCKET_PREFIX` | `/tutor/v2/`                  | key prefix, leading and trailing slash |
| `HIGHLIGHTS_S3_BUCKET_REGION` | `us-west-2`                   | bucket region                          |

`up` flags: `--fresh-keys`, `--no-verify-jwt`, `--no-aws`, `--skip-samples`. Debugger ports:
`SETUP_APP_DEBUG_PORT` (9229), `TOA_DEBUG_PORT` (9230), `BMA_DEBUG_PORT` (9231).

## Troubleshooting

- **A code job stays at JOB-PACKAGING.** Only `./dev-enclave.ts up` builds images; if you started
  compose by hand, run `up` instead. The host's log line says what it is building.
- **Jobs stay at JOB-READY.** Look at the `setup-app` log lines in the compose output: a failed
  pull of a local-only image is normal and ignored, a `401` from `bma` means the JWT key does not
  match (restart after `--fresh-keys`), a socket error means Docker is not mounted (`DOCKER_SOCK`
  in `state/compose.env` is what `docker context inspect` reported).
- **JOB-ERRORED with a `Docker API Call Error`.** The image does not exist locally and could not be
  pulled; the message carries Docker's reason.
- **`Could not decrypt`.** The TOA encrypted for keys the stand-in did not hand out (stale
  container after `--fresh-keys`), or the encryption format changed upstream. The raw zip is linked.
- **A job waits about a minute at JOB-READY.** Its image is named `localhost/...`; see "Images and the
  registry" above. Push it to `127.0.0.1:5055/...` instead.
- **`the image registry did not start`.** Something else uses port 5055: `REGISTRY_PORT=5056 ./dev-enclave.ts up`.
- **Port 4000 is taken** (the real management app uses it too): `BMA_PORT=4100 ./dev-enclave.ts up`.
- **Rootless Docker.** Containers that need the daemon socket or write to `state/` run as root
  inside, which is your own user outside. Files under `state/` stay yours.
