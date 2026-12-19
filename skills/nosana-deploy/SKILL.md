---
name: nosana-deploy
description: Run GPU workloads on rented Nosana hardware (RTX 5090, 5070, 3080, 4090, A100, H100) through the Nosana REST API: create, start, and stop deployments, ship local source to the node, and retrieve stdout. Prefer idle hosts over a preferred card sitting in a job queue. Use when the user says "run this on a 5090", "rent a GPU", "benchmark on better hardware", "nosana", "deploy to Nosana", "run this remotely on a GPU", or when the work needs a GPU the local machine does not have. Renting spends real credits, so starting a deployment is a paid action that needs the human's go.
---

# Deploying to Nosana

Nosana rents GPUs by the hour, paid from account credits. You POST a container
job definition, a node runs it, and stdout comes back through IPFS.

Everything below was verified against the live API. Several things are not obvious
and each one costs a wasted run if you get it wrong; they are flagged GOTCHA.

## 0. Prerequisites and the two hard rules

An API key of the form `nos_...` comes from the dashboard (Account, then API
Keys). If the project has none, stop and ask the user for one.

**Rule 1, the key is a secret.** It lives in the `NOS_KEY` environment
variable and nowhere else: never in a file of the repo, never in the job
payload, never in a log line, never echoed back in chat. If a key ever appears
in a file or a transcript, say so and tell the human to rotate it in the
dashboard.

**Rule 2, starting a deployment spends money.** Creating a deployment is free
(it lands in `DRAFT`), starting it bills credits by the hour. Before calling
`start`, state the market, the timeout, and the estimated cost, then wait for
the human's go. Reading balances, markets, job states, and logs needs no
approval.

**Rule 3, one launcher per machine.** When the machine runs a shared job queue, every rental goes
through it. `nos.py run` by hand is for one-off probes; never write a per-project launcher around it. A queue
adds what a hand launch lacks: stuck-host stops, expired-deployment cleanup and per-card speed history.

```bash
export NOS_KEY=nos_...                                # never commit this line
export NOS_API=https://dashboard.k8s.prd.nos.ci/api
```

Check the key works and read the budget:

```bash
curl -s -H "Authorization: Bearer $NOS_KEY" "$NOS_API/credits/balance"
# {"assignedCredits":128,"reservedCredits":0,"settledCredits":8.44}
```

`assignedCredits` is the ceiling, `settledCredits` is what has actually been
consumed, `reservedCredits` is held against jobs currently in flight. Headroom
is assigned minus settled minus reserved. Watch `settledCredits` move to know
the real spend.

## 1. Pick a market

A market is a GPU class. Each has an address you pass as `market`.

```bash
curl -s -H "Authorization: Bearer $NOS_KEY" "$NOS_API/markets" > markets.json
```

> **GOTCHA 1: credits only work on `PREMIUM` markets.** A `COMMUNITY` market
> fails asynchronously with "Credit-based jobs are only allowed on premium
> markets", and the failure shows up only in the dashboard event log. The API
> keeps reporting the deployment as `RUNNING` with `active_jobs: 0` forever.

Verified premium market addresses and prices (live 2026-08-25, consumer RTX
plus the datacenter cards already in this skill):

| GPU          | USD/hr | market address                                 |
| ------------ | ------ | ---------------------------------------------- |
| RTX 5090     | 0.3636 | `6Xt8hgVLLL2PSHC9NtJP8E8oTdA5ZJc95hZEnHcdqKqb` |
| RTX 4090     | 0.2909 | `97G9NnvBDQ2WpKu6fasoMsAKmfj63C9rhysJnkeWodAf` |
| RTX 5080     | 0.1818 | `9HnJacS25TnErsKMYJmKqWeCAMYuwY7gzhz9Eqhp5VE7` |
| RTX 3090     | 0.1745 | `CA5pMpqkYFKtme7K31pNB1s62X2SdhEv1nN9RdxKCpuQ` |
| RTX 4080     | 0.1455 | `77wdaAuYVxBW5u2QiqddkAzoBZ5cuKxH9ZCbx5HfFUb2` |
| RTX 5070     | 0.1364 | `5eX3kWkrcbwejEc1svbfP4F7NKYjtPDuyU5KnV1hUBKg` |
| RTX 4070     | 0.0873 | `EzuHhkrhmV98HWzREsgLenKj2iHdJgrKmzfL8psP8Aso` |
| RTX 3080     | 0.0873 | `7RepDm4Xt9k6qV5oiSHvi8oBoty4Q2tfBGnCYjFLj6vA` |
| RTX 3070     | 0.0727 | `RXP7JK8MTY4uPJng4UjC9ZJdDDSG6wGr8pvVf3mwgXF` |
| RTX 3060     | 0.0436 | `7AtiXMSH6R1jjBxrcYjehCkkSF7zvYWte63gwEDBcGHq` |
| A100 40GB    | 0.5545 | `F3aGGSMb73XHbJbDXVbcXo7iYM9fyevvAZGQfwgrnWtB` |
| A100 80GB    | 0.8181 | `GLJHzqRN9fKGBsvsFzmGnaQGknUtLN1dqaFR8n3YdM22` |
| H100         | 1.3636 | `Crop49jpc7prcgAcS82WbWyGHwbN5GgDym3uFbxxCTZg` |
| RTX 6000 Ada | 0.6364 | `6eMivCx49anWFYwNgg8KNJQfSJYB5nBdif8CK6z52dem` |

Prices drift. Re-read `/markets` before quoting a cost to the human, and treat
this table as the fallback when the call fails.

Markets list a `required_images` array. That is a requirement on the node
(images it must keep cached), not a restriction on what you may run. An
arbitrary image such as `docker.io/nvidia/cuda:12.9.1-devel-ubuntu24.04` works
fine.

## 1b. Never wait in a job queue

A rented GPU sitting `QUEUED` is burning a credit reservation and doing no
work. Do not wait it out. Stop that deployment and rent a market that has
idle hosts right now.

Two different "queues" exist on Nosana. Mixing them up is how jobs stall:

- **Node queue** (`QueueType` Node): hosts are idle, waiting for jobs. This is
  the market you want. `GET /nodes/queued-nodes` lists those idle hosts.
- **Job queue** (`QueueType` Job): jobs are waiting for a host. If your
  deployment's `jobs[].state` is `QUEUED`, you are in this one. Stop it.

`GET /nodes/available-gpus` has been observed returning `[]` while
`queued-nodes` still showed dozens of idle hosts, so do not use it as the
idle signal.

**Preferred rank**, strongest first: 5090, 5080, 4090, 5070, 4080, 4070, 3090,
3080, 3070, 3060. Datacenter cards (A100, H100, 6000 Ada) are not in this
fallback. They cost more and were not asked for as the substitute.

Availability beats the rank. If 5090 has zero idle hosts and 5070 has eleven,
rent the 5070. Same for 3080, 4070, 3060. A still-fast card that starts now
is worth more than a 5090 that sits in line.

After `start`, poll `GET /deployments/{id}/jobs` for up to 45 seconds:

- `RUNNING` or `COMPLETED`: keep it.
- `QUEUED`, or no host assigned in that window: `POST /deployments/{id}/stop`
  on that id only, then try the next idle card in the rank. Never bulk-stop.
  Confirm the stop: `GET /deployments/{id}` must report an ended status (STOPPED,
  ERROR, INSUFFICIENT_FUNDS, ARCHIVED); send the stop again while it does not
  (`nos.py` `stop_until_confirmed`). A stop lost in an API outage leaves the
  deployment queued, and a host taking it later bills a run nobody reads.

Do not start on a market with zero idle hosts "to get in line." If the whole
rank is empty, stop and tell the human. Credits pay for GPU time, not for a
place in a queue.

`nos.py pick` prints idle counts and the first card to rent. `nos.py run auto`
walks the rank, skips empty markets, and bounces off `QUEUED` the same way.

> **GOTCHA 5: credit-paid jobs need `timeout` of at least 60 minutes.**
> Below that the platform fails asynchronously with "Credit-paid jobs must
> have a timeout of at least 3600 seconds." The job looks started and is not.
> `timeout` is still a ceiling, not a reservation: the container exiting early
> stops the billing.

## 2. Create, then start

Deployments are created in `DRAFT` and do nothing until started.

> **GOTCHA 2: the create route is `POST /deployments/create`.**
> `POST /deployments` returns 404, and `GET /deployments` works, which makes
> this easy to miss.

> **GOTCHA 3: set `"confidential": false`.** It defaults to true, and a
> confidential run publishes `opStates: []`, so you get no logs at all while
> still being billed. There is no way to recover the output afterwards.

```bash
curl -s -X POST -H "Authorization: Bearer $NOS_KEY" -H 'Content-Type: application/json' \
  "$NOS_API/deployments/create" -d '{
  "name": "my-job",
  "market": "6Xt8hgVLLL2PSHC9NtJP8E8oTdA5ZJc95hZEnHcdqKqb",
  "timeout": 60,
  "replicas": 1,
  "strategy": "SIMPLE",
  "confidential": false,
  "job_definition": {
    "version": "0.1", "type": "container", "meta": {"trigger": "api"},
    "ops": [{ "type": "container/run", "id": "main", "args": {
        "gpu": true,
        "image": "docker.io/nvidia/cuda:12.9.1-devel-ubuntu24.04",
        "cmd": ["bash","-c","nvidia-smi; nvcc --version | tail -2"]
    }}]
  }}'
# -> {"id":"<DEPLOYMENT_ID>", "status":"DRAFT", ...}
```

Then, and only after the human approved the spend:

```bash
curl -s -X POST -H "Authorization: Bearer $NOS_KEY" -H 'Content-Type: application/json' \
  "$NOS_API/deployments/$DEP/start" -d '{}'
```

- `timeout` is in minutes and is a ceiling, not a reservation. The job ends when
  the container exits, and the deployment auto-stops.
- `cmd` is a list, executed as the container's command. Use
  `["bash","-c","<script>"]` for anything beyond a single call.
- Read back what was actually stored with `GET /deployments/{id}/revisions`
  (the `job_definition` field) before blaming the node.

## 3. Poll for completion

```bash
curl -s -H "Authorization: Bearer $NOS_KEY" "$NOS_API/deployments/$DEP/jobs"
# jobs[].state: RUNNING -> COMPLETED ; jobs[].job is the JOB ADDRESS
curl -s -H "Authorization: Bearer $NOS_KEY" "$NOS_API/jobs/$JOB"
# -> jobStatus: success|failed, ipfsResult: <CID>
```

A job typically takes 60 to 90 seconds to schedule and pull the image before
your script starts. Budget for that.

## 4. Get the output

> **GOTCHA 4: logs are only in the raw IPFS result.** `GET /jobs/{addr}`
> returns `jobResult.opStates[].logs` as an empty array; the API strips them.
> Fetch the `ipfsResult` CID from a gateway instead.

```bash
curl -sL "https://gateway.pinata.cloud/ipfs/$CID" -o result.json
```

`https://gateway.pinata.cloud/ipfs/` and `https://dweb.link/ipfs/` both work.
`ipfs.io` and `nosana.mypinata.cloud` returned 403, so keep a fallback list.

The gateways also reject the default `Python-urllib/3.x` user agent with a 403,
and the failure looks exactly like rate limiting. `curl` works. Always send a
user agent:

```python
request = urllib.request.Request(gateway + cid, headers={"User-Agent": "curl/8.5.0"})
```

Results take a few seconds to propagate after the job completes, so retry once
or twice before concluding the output is lost.

An op that exits 0 in under a second with no logs means the command never ran.
Check `exitCode` and `diagnostics.state` in the same JSON.

## 5. Shipping local source to the node

There is no volume mount. For anything under roughly 100 KB, inline a gzipped
tarball as base64 in the command; 55 KB of source was fine:

```python
import base64, io, tarfile
buffer = io.BytesIO()
with tarfile.open(fileobj=buffer, mode="w:gz") as archive:
    for source_path in SOURCE_FILES:
        archive.add(source_path, arcname=source_path)
encoded = base64.b64encode(buffer.getvalue()).decode()
wrapped = "\n".join(encoded[index:index + 76] for index in range(0, len(encoded), 76))
command = ("mkdir -p /work && cd /work\n"
           "cat > src.b64 <<'KSEOF'\n" + wrapped + "\nKSEOF\n"
           "base64 -d src.b64 | tar xzf - && rm -f src.b64\n" + job_script)
```

The whole body is one argument of `bash -c`, and Linux caps one argument at
131,072 bytes (MAX_ARG_STRLEN). A body past that fails inside the container
after the rental has started ("Argument list too long"), so it is billed.
`nos.py run` handles it: a bundle that does not fit travels as separate base64
arguments of 100 KB each (`bash -c 'printf %s "$@" | base64 -d | tar xzf -'`),
and a command over 1,048,576 bytes in total is refused before any deployment
is created, so it costs nothing. For larger payloads, push a Docker image or
fetch from a public URL inside the script instead.

## 6. Cleaning up

**Never bulk-stop by status.** `GET /deployments` returns every deployment on
the account, including long-running ones the human cares about. Stop only the
deployment IDs this session created, by name:

```python
CREATED_THIS_SESSION = {"my-job"}          # names YOU created, this session
for deployment in request_api("GET", "/deployments")["deployments"]:
    if deployment["status"] in ("RUNNING", "STARTING") and deployment["name"] in CREATED_THIS_SESSION:
        request_api("POST", f"/deployments/{deployment['id']}/stop", {})
```

Jobs that run to completion stop themselves, so cleanup is usually only needed
to abort a job early.

## 7. Gotchas measured in production

Each of these cost a batch of jobs or a wrong conclusion before it was written
down. Read them before driving a long campaign, not after.

**Sixty minutes is the floor for a credit-paid ceiling.** Anything shorter is
refused with `Timeout must be at least 60 minutes for credit-paid jobs`, and the
refusal happens BEFORE the deployment is created. The run leaves a near-empty log
with no deployment id, which looks exactly like a dead host. Size a ten-minute
job to sixty and move on.

**The whole ceiling is reserved for the job's lifetime, not what it consumes.**
Section 0 states this; the consequence is easy to miss. A 240-minute ceiling on a
job that finishes in 30 locks four times the credits and starves everything queued
behind it, so a batch stalls with a healthy balance on paper. Size each ceiling to
its own work: the run at the slow end of that card's measured rate, plus about
twenty minutes for image pull, build and any self-checks.

**A running job shows nothing in its log.** `logs` fetches the IPFS result, which
exists only once the job ends. Never infer liveness or progress from the log file.
Poll `GET /deployments/<id>/jobs` and read `jobs[].state`.

**A deployment reaches COMPLETED before its log is written.** If a supervisor
treats COMPLETED-with-no-output as failure, it will requeue a job that actually
succeeded and throw the result away. Treat that combination as still finishing
until the log stops growing, five minutes is enough, and only then call it failed.

**The fallback order is strongest-card-first.** If the market you asked for has
idle hosts but no host picks the job up, it bounces up the preferred rank and can
land on a 4090 or 5090, reserving three to four times what you budgeted. Ask for a
market that already shows idle hosts in `GET /nodes/queued-nodes`, and keep the
ceiling tight so a bounce stays bounded.

**Cap the bounce when cost matters.** `NOS_MAX_PRICE` (USD per hour) drops any
market above the cap out of the try order, so a job cannot silently escalate from a
3080 at 0.0873 to a 4090 at 0.2909 when the cheap host declines to pick it up.
Unset, nothing is capped and the old behaviour stands.

```bash
NOS_MAX_PRICE=0.10 python3 scripts/nos.py run 3080 60 job.sh src.cu --yes
```

**Rank markets by credits per unit of work, not by price per hour.** Measured on one
CUDA workload: a 3080 at 330,000 operations per second and 0.0873 per hour is 0.074
credits per billion operations, while a 5090 at an estimated 1,000,000 per second and
0.3636 per hour is 0.101. The cheap card wins on cost; the expensive one wins only
on wall clock. Measure your own workload before assuming either.

**Hosts fail in four ways, and none of them are your payload.** Gate hard, fail
fast with distinct exit codes, and refire on a different market rather than
retrying the same host:

- `nvidia-smi` missing or unable to execute. The build still succeeds because nvcc
  needs no driver, then the first CUDA call kills the container. Run
  `nvidia-smi --query-gpu=name --format=csv || exit 7` as the first line.
- CUDA error 804, `forward compatibility was attempted on non supported HW`. Builds
  fine, every CUDA call fails. Surfaces as garbage output from your first kernel,
  so check your first result against a known value rather than trusting it.
- `exit=137`. The host killed the process, usually nvcc during the build. There is
  no cgroup memory limit on these containers, so nvcc competes with whatever else
  the host runs.
- `exit=2` with no captured output. Container-level failure, cause not visible.

**Build small.** One architecture, not four: `nvcc -O1 --threads 1 -arch=native`.
Four `-gencode` targets on a large source pushed nvcc past the host's memory and
produced `exit=137` with no build line printed.

**`stop` can answer HTTP 500 `Deployment is in the incorrect state`.** That means
it already finished or is mid-transition. Read the job state instead of retrying;
the reservation releases on its own.

**Certify on the node before believing a result.** A job that runs to completion
and reports nothing is indistinguishable from a job that searched the wrong bytes.
Put cheap self-checks at the top of the script and exit with a distinct code if any
fails: hash the input you shipped and compare it to a value computed at home,
compare a few outputs against host-computed vectors, and run one input whose
correct answer you already know. A clean result is only worth what its gates prove.

## Driver script

`scripts/nos.py` next to this file wraps all of the above. It reads `NOS_KEY`
from the environment and refuses to run without it.

```bash
export NOS_KEY=nos_...
python3 scripts/nos.py markets                              # list markets by price
python3 scripts/nos.py balance
python3 scripts/nos.py pick                                 # idle hosts in preferred rank; skip queues
python3 scripts/nos.py run auto 60 job.sh file1.c file2.h   # pack, create, start, bounce off queues, poll
python3 scripts/nos.py run 5090 60 job.sh file1.c           # try 5090 first, bounce to the next idle card
python3 scripts/nos.py logs <JOB_ADDRESS>                   # re-fetch output
python3 scripts/nos.py stop <DEPLOYMENT_ID>
```

While it waits for a result, `nos.py` asks every 10 s for the first five minutes and every 30 s after that (141
calls for a 60-minute rental, 361 before 2026-11-12). It refuses a result document larger than 256 MiB whole,
never cut. `pack_sources_as_base64` takes a `compress_level` (gzip 1 to 9, default 9). The checks that need no
network and no key are in `scripts/test_nos.py` (`python3 scripts/test_nos.py`).

`run` is the only subcommand that spends credits. It prints the market, the
timeout, and the estimated ceiling cost, then asks for confirmation before
starting; `--yes` skips that prompt and is used only after the human approved
the spend in chat. Pass `auto` as the GPU alias to walk the preferred rank and
bounce off any `QUEUED` market. Timeout must be 60 minutes or more.

## Reference: image choice

- `docker.io/nvidia/cuda:<version>-devel-ubuntu24.04` has `nvcc`, `gcc`, and
  `cuobjdump`. Verified working. It has no `python3` and no `/usr/bin/time`;
  install them with `apt-get` if you need them, or avoid them.
- Match the CUDA version to the target architecture: sm_120 (RTX 50 series)
  needs CUDA 12.8 or later, sm_90 (H100) needs 12.0 or later.
- Write job scripts defensively: no `set -e` around optional tools, echo
  section markers, and print exit codes. You get one shot at the logs per run.

## Cost sanity

A build-and-benchmark job on a 5090 (image pull, 9 nvcc builds, benchmark
sweep, about 7 minutes wall clock) settled at well under one credit. Six such
jobs across one session cost 0.89 credits in total. Check `settledCredits`
before and after when an exact figure is needed.
