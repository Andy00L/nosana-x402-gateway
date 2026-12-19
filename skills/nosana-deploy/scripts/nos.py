#!/usr/bin/env python3
"""Nosana deployment driver: markets, balance, pick, run, logs, stop.

Wraps the REST procedure documented in ../SKILL.md. The API key is read from
the NOS_KEY environment variable only: it is never written to a file, put in a
job payload, or printed. Of the subcommands, only `run` spends credits, and it
asks for confirmation before starting unless --yes is passed.

Standard library only, so it runs anywhere python3 does.
"""

import base64
import http.client
import io
import json
import os
import socket
import ssl
import sys
import tarfile
import time
import urllib.error
import urllib.request
from typing import NamedTuple

# Default control plane. Override with NOS_API. sourceRef: ../SKILL.md section 0.
NOS_API_DEFAULT = "https://dashboard.k8s.prd.nos.ci/api"

# Some resolvers answer A queries in 0.01 s but let the AAAA query for the API host run 5 to 20 s on machines with
# no IPv6 route. urllib asks for both families on every call, so each API call took 5 to 15 s on such a machine
# (measured 2026-11-04). Lookups that ask for any family try IPv4 alone first; IPv6 is asked only when
# IPv4 has no answer. Set NOS_ANY_FAMILY=1 to turn this off.
_SYSTEM_GETADDRINFO = socket.getaddrinfo


def getaddrinfo_ipv4_first(host, port, family=0, type=0, proto=0, flags=0):
    """socket.getaddrinfo with an IPv4-only attempt first when the caller allows any family."""
    if family == socket.AF_UNSPEC:
        try:
            return _SYSTEM_GETADDRINFO(host, port, socket.AF_INET, type, proto, flags)
        except socket.gaierror:
            pass
    return _SYSTEM_GETADDRINFO(host, port, family, type, proto, flags)


# Marks the wrapper, so a second load of this file in one process (a tool loading it by path) does not wrap the first
# load's wrapper again: each extra layer kept an earlier copy of this module alive.
getaddrinfo_ipv4_first.is_ipv4_first = True

if os.environ.get("NOS_ANY_FAMILY") != "1" and not getattr(socket.getaddrinfo, "is_ipv4_first", False):
    socket.getaddrinfo = getaddrinfo_ipv4_first

# Verified premium market addresses, in USD per hour. Credit-based jobs are
# rejected on COMMUNITY markets, so only premium ones belong here.
# Prices are fallbacks; resolve_market refreshes from GET /markets.
# sourceRef: live GET /markets 2026-08-25, plus ../SKILL.md section 1.
MARKET_ALIASES = {
    "5090": ("6Xt8hgVLLL2PSHC9NtJP8E8oTdA5ZJc95hZEnHcdqKqb", 0.3636),
    "5080": ("9HnJacS25TnErsKMYJmKqWeCAMYuwY7gzhz9Eqhp5VE7", 0.1818),
    "4090": ("97G9NnvBDQ2WpKu6fasoMsAKmfj63C9rhysJnkeWodAf", 0.2909),
    "5070": ("5eX3kWkrcbwejEc1svbfP4F7NKYjtPDuyU5KnV1hUBKg", 0.1364),
    "4080": ("77wdaAuYVxBW5u2QiqddkAzoBZ5cuKxH9ZCbx5HfFUb2", 0.1455),
    "4070": ("EzuHhkrhmV98HWzREsgLenKj2iHdJgrKmzfL8psP8Aso", 0.0873),
    "3090": ("CA5pMpqkYFKtme7K31pNB1s62X2SdhEv1nN9RdxKCpuQ", 0.1745),
    "3080": ("7RepDm4Xt9k6qV5oiSHvi8oBoty4Q2tfBGnCYjFLj6vA", 0.0873),
    "3070": ("RXP7JK8MTY4uPJng4UjC9ZJdDDSG6wGr8pvVf3mwgXF", 0.0727),
    "3060": ("7AtiXMSH6R1jjBxrcYjehCkkSF7zvYWte63gwEDBcGHq", 0.0436),
    "a100-40": ("F3aGGSMb73XHbJbDXVbcXo7iYM9fyevvAZGQfwgrnWtB", 0.5545),
    "a100-80": ("GLJHzqRN9fKGBsvsFzmGnaQGknUtLN1dqaFR8n3YdM22", 0.8181),
    "h100": ("Crop49jpc7prcgAcS82WbWyGHwbN5GgDym3uFbxxCTZg", 1.3636),
    "rtx6000ada": ("6eMivCx49anWFYwNgg8KNJQfSJYB5nBdif8CK6z52dem", 0.6364),
}

# Consumer RTX order: try the strongest card first, then the next still-fast
# card that has idle hosts. Datacenter cards are omitted; they cost more and
# are not the fallback the operator asked for. sourceRef: ../SKILL.md section 1b.
PREFERRED_RANK = (
    "5090",
    "5080",
    "4090",
    "5070",
    "4080",
    "4070",
    "3090",
    "3080",
    "3070",
    "3060",
)

# CUDA 12.8 or later is required for sm_120 (RTX 50 series).
DEFAULT_IMAGE = "docker.io/nvidia/cuda:12.9.1-devel-ubuntu24.04"

# Gateways that answered 200. ipfs.io and nosana.mypinata.cloud returned 403.
IPFS_GATEWAYS = (
    "https://gateway.pinata.cloud/ipfs/",
    "https://dweb.link/ipfs/",
)

# The gateways reject the default urllib user agent with a 403 that looks like
# rate limiting. sourceRef: ../SKILL.md section 4.
GATEWAY_USER_AGENT = "curl/8.5.0"

POLL_INTERVAL_SECONDS = 10
# Unit: seconds. A job's result is asked for every POLL_INTERVAL_SECONDS during its first RESULT_FAST_POLL_SECONDS
# (short jobs and failures end there), then every RESULT_SLOW_POLL_SECONDS: a 60-minute rental polled every 10 s made
# 360 API calls to learn one fact, and a result seen 20 s later costs nothing (the card is released by the node).
RESULT_FAST_POLL_SECONDS = 300
RESULT_SLOW_POLL_SECONDS = 30
# Unit: bytes. The largest result document read from an IPFS gateway. A node's log can be tens of MB (a sealed
# result inside 50 MB of output was seen 2026-11-11); a document past this is refused whole, never cut, so a caller
# cannot mistake a truncated log for a complete one.
MAX_IPFS_DOCUMENT_BYTES = 256 * 1024 * 1024
# Scheduling plus image pull before the job script starts, measured at 60 to 90 s.
SCHEDULING_GRACE_SECONDS = 300
# Seconds to wait for the IPFS result to propagate after the job completes.
IPFS_RETRY_DELAY_SECONDS = 5
IPFS_ATTEMPTS = 3
# Base64 line width used when inlining the source tarball in the container command.
BASE64_LINE_WIDTH = 76
# Unit: bytes, the terminating NUL included. Linux caps one argv string at 32 pages (MAX_ARG_STRLEN,
# sourceRef: include/uapi/linux/binfmts.h). The container command is `bash -c BODY`, so a BODY past this
# failed inside the container after the rental had started, so the rental was billed.
MAX_SINGLE_ARGUMENT_BYTES = 131_072
# Unit: bytes. Size of each base64 piece when the bundle travels as separate arguments after the body.
PAYLOAD_ARGUMENT_BYTES = 100_000
# Unit: bytes. Largest whole container command (body plus every piece) `run` accepts. Linux allows argv
# plus environment a quarter of the stack limit (2 MiB under the usual 8 MiB); this keeps half of it for
# the image's environment. A larger command is refused before any deployment is created, so it costs nothing.
MAX_COMMAND_BYTES = 1_048_576
# Credit-paid jobs fail asynchronously below this. sourceRef: the platform error
# "timeout of at least 3600 seconds".
MIN_TIMEOUT_MINUTES = 60
# After start, if the job is still QUEUED it is waiting for a host. Stop it
# rather than sit on reserved credits. sourceRef: ../SKILL.md section 1b.
QUEUE_POLL_SECONDS = 5
QUEUE_WATCH_SECONDS = 45
# Unit: attempts and seconds. A stop is checked against the deployment's status and sent again while it still runs: a stop
# lost in an API outage left a bounced deployment queued, and a host that took it later billed a whole unread rental.
STOP_CONFIRM_ATTEMPTS = 4
STOP_CONFIRM_DELAY_SECONDS = 15
# Deployment states after which nothing more is billed. sourceRef: the Nosana deployments API (DRAFT, ERROR, STARTING,
# RUNNING, STOPPING, STOPPED, INSUFFICIENT_FUNDS, ARCHIVED).
ENDED_DEPLOYMENT_STATES = frozenset({"STOPPED", "ERROR", "INSUFFICIENT_FUNDS", "ARCHIVED"})
# What a dropped or cut connection raises past urllib's own wrapping (getresponse and read are not wrapped in URLError):
# RemoteDisconnected and ConnectionResetError are OSErrors, IncompleteRead and BadStatusLine HTTPExceptions, a bad body
# a ValueError (JSONDecodeError, UnicodeDecodeError). URLError and TimeoutError are OSErrors too.
TRANSPORT_ERRORS = (OSError, http.client.HTTPException, ValueError)


class ApiResult(NamedTuple):
    """Outcome of one step. Callers branch on `ok` instead of catching exceptions."""

    ok: bool
    payload: object = None
    error: str = ""


_tls_context = None


def tls_context():
    """The one TLS context of this process. urllib builds a new one for every call that gets none, loading the CA
    bundle each time (about 25 ms of CPU a call, measured 2026-11-04)."""
    global _tls_context
    if _tls_context is None:
        _tls_context = ssl.create_default_context()
    return _tls_context


def log(function_name, message):
    """Print one prefixed line to stderr so stdout stays parseable."""
    print(f"[{function_name}] {message}", file=sys.stderr)


def read_api_key():
    """Return the key from NOS_KEY. The value is never logged, only its absence."""
    api_key = os.environ.get("NOS_KEY", "").strip()
    if not api_key:
        return ApiResult(False, error="NOS_KEY is not set. Export it before running this script.")
    return ApiResult(True, api_key)


def request_api(method, path, body=None):
    """Call the Nosana API and convert transport failures into an ApiResult."""
    key_result = read_api_key()
    if not key_result.ok:
        return key_result

    base_url = os.environ.get("NOS_API", NOS_API_DEFAULT).rstrip("/")
    encoded_body = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(
        base_url + path,
        data=encoded_body,
        method=method,
        headers={
            "Authorization": f"Bearer {key_result.payload}",
            "Content-Type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=60, context=tls_context()) as response:
            return ApiResult(True, json.loads(response.read().decode()))
    except urllib.error.HTTPError as http_error:
        detail = http_error.read().decode(errors="replace")[:400]
        return ApiResult(False, error=f"HTTP {http_error.code} on {method} {path}: {detail}")
    except TRANSPORT_ERRORS as transport_error:
        return ApiResult(False, error=f"{method} {path} failed: {type(transport_error).__name__}: {transport_error}")


# Unit: seconds a /markets answer is reused within one process. `run` resolved every candidate card, then every card
# it tried, each with its own /markets call: 5 to 8 calls before the first deployment (2026-11-04).
MARKETS_CACHE_SECONDS = 60
_markets_cache = {"epoch": 0.0, "result": None}


def fetch_markets():
    """GET /markets, reused for MARKETS_CACHE_SECONDS; a failed answer is never reused."""
    cached = _markets_cache["result"]
    if cached is not None and time.time() - _markets_cache["epoch"] < MARKETS_CACHE_SECONDS:
        return cached
    result = request_api("GET", "/markets")
    if result.ok:
        _markets_cache.update(epoch=time.time(), result=result)
    return result


def resolve_market(alias):
    """Map a GPU alias to its market address, refreshing the price when the API answers."""
    if alias not in MARKET_ALIASES:
        known = ", ".join(sorted(MARKET_ALIASES))
        return ApiResult(False, error=f"Unknown GPU alias '{alias}'. Known aliases: {known}")

    market_address, fallback_price = MARKET_ALIASES[alias]
    live_markets = fetch_markets()
    if live_markets.ok and isinstance(live_markets.payload, list):
        for market in live_markets.payload:
            if market.get("address") == market_address:
                return ApiResult(True, (market_address, market.get("usd_reward_per_hour") or fallback_price))
    return ApiResult(True, (market_address, fallback_price))


def idle_host_counts_by_address():
    """Count hosts waiting in each market NODE queue.

    GET /nodes/queued-nodes lists idle GPUs waiting for work, not jobs waiting
    for GPUs. A count above zero means a new job should be picked up immediately.
    sourceRef: https://learn.nosana.com/api/hosts.html hosts.getQueuedNodes
    and https://learn.nosana.com/programs/jobs.html Queue Type Node.
    """
    result = request_api("GET", "/nodes/queued-nodes")
    if not result.ok:
        return result
    counts = {}
    for host in result.payload or []:
        market_address = host.get("marketAddress")
        if not market_address:
            continue
        counts[market_address] = counts.get(market_address, 0) + 1
    return ApiResult(True, counts)


def aliases_with_idle_hosts(idle_counts, rank=PREFERRED_RANK):
    """Return preferred aliases that currently have at least one idle host."""
    ready = []
    for alias in rank:
        market_address = MARKET_ALIASES[alias][0]
        if idle_counts.get(market_address, 0) > 0:
            ready.append(alias)
    return ready


def bounce_order(requested_alias, idle_counts):
    """Build the try list: requested card first if idle, then the rest of the rank.

    Cards with zero idle hosts are skipped. Sitting in a job queue burns a
    reservation and is forbidden. sourceRef: ../SKILL.md section 1b.
    """
    if requested_alias == "auto":
        start_rank = PREFERRED_RANK
    elif requested_alias in PREFERRED_RANK:
        start_rank = (requested_alias,) + tuple(
            alias for alias in PREFERRED_RANK if alias != requested_alias
        )
    else:
        start_rank = (requested_alias,) + PREFERRED_RANK
    return [
        alias
        for alias in start_rank
        if alias in MARKET_ALIASES
        and idle_counts.get(MARKET_ALIASES[alias][0], 0) > 0
    ]


def command_markets():
    """List every market the account can see, cheapest first."""
    result = request_api("GET", "/markets")
    if not result.ok:
        log("command_markets", result.error)
        return 1
    rows = [
        (market.get("usd_reward_per_hour") or 0.0, market.get("type", "?"), market.get("name", "?"), market.get("address", "?"))
        for market in result.payload
    ]
    for price, market_type, name, address in sorted(rows):
        print(f"{price:7.4f} {market_type:<9} {name:<44} {address}")
    return 0


def command_balance():
    """Print the credit ceiling, what is reserved, and what has actually settled."""
    result = request_api("GET", "/credits/balance")
    if not result.ok:
        log("command_balance", result.error)
        return 1
    balance = result.payload
    assigned = balance.get("assignedCredits") or 0
    reserved = balance.get("reservedCredits") or 0
    settled = balance.get("settledCredits") or 0
    headroom = assigned - reserved - settled
    print(
        f"assigned={assigned} "
        f"reserved={reserved} "
        f"settled={settled} "
        f"headroom={headroom:.3f}"
    )
    return 0


def command_pick():
    """Print idle premium hosts in preferred order and the first card to rent."""
    idle_counts = idle_host_counts_by_address()
    if not idle_counts.ok:
        log("command_pick", idle_counts.error)
        return 1
    ready = aliases_with_idle_hosts(idle_counts.payload)
    print("alias idle usd/hr")
    for alias in PREFERRED_RANK:
        market_address, fallback_price = MARKET_ALIASES[alias]
        idle = idle_counts.payload.get(market_address, 0)
        market = resolve_market(alias)
        usd_per_hour = market.payload[1] if market.ok else fallback_price
        print(f"{alias:<6} {idle:<4} {usd_per_hour:.4f}")
    if not ready:
        log("command_pick", "no idle premium hosts in the preferred rank. Do not queue.")
        return 1
    log("command_pick", f"rent {ready[0]} first, idle hosts on {', '.join(ready)}")
    print(f"pick={ready[0]}")
    return 0


def pack_sources_as_base64(source_paths, compress_level=9):
    """Pack the given files into a gzipped tarball encoded as wrapped base64. compress_level is gzip's 1 (fastest)
    to 9 (smallest, the default): a caller that ships already compressed files can ask for 1."""
    missing = [path for path in source_paths if not os.path.isfile(path)]
    if missing:
        return ApiResult(False, error=f"Files not found: {', '.join(missing)}")

    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w:gz", compresslevel=compress_level) as archive:
        for source_path in source_paths:
            archive.add(source_path, arcname=os.path.basename(source_path))
    encoded = base64.b64encode(buffer.getvalue()).decode()
    wrapped = "\n".join(
        encoded[index:index + BASE64_LINE_WIDTH] for index in range(0, len(encoded), BASE64_LINE_WIDTH)
    )
    return ApiResult(True, wrapped)


def build_container_command(job_script, packed_sources):
    """Build the bash body: unpack the inlined sources, then run the job script."""
    if not packed_sources:
        return f"mkdir -p /work && cd /work\n{job_script}"
    return (
        "mkdir -p /work && cd /work\n"
        "cat > src.b64 <<'KSEOF'\n" + packed_sources + "\nKSEOF\n"
        "base64 -d src.b64 | tar xzf - && rm -f src.b64\n" + job_script
    )


def build_container_argv(job_script, packed_sources):
    """The container's argv. A bundle that fits is inlined in the bash body (build_container_command); a
    larger one travels as separate base64 arguments of PAYLOAD_ARGUMENT_BYTES each, which bash joins and
    unpacks, because no single argument may pass MAX_SINGLE_ARGUMENT_BYTES. An unpack failure exits 9."""
    inline_body = build_container_command(job_script, packed_sources)
    if len(inline_body.encode()) < MAX_SINGLE_ARGUMENT_BYTES:
        return ["bash", "-c", inline_body]
    unwrapped = packed_sources.replace("\n", "")
    pieces = [unwrapped[index:index + PAYLOAD_ARGUMENT_BYTES] for index in range(0, len(unwrapped), PAYLOAD_ARGUMENT_BYTES)]
    unpack_body = (
        "mkdir -p /work && cd /work\n"
        'printf %s "$@" | base64 -d | tar xzf - || exit 9\n'
        "set --\n" + job_script
    )
    return ["bash", "-c", unpack_body, "nos-payload", *pieces]


def check_container_argv(container_argv):
    """An error message when the argv cannot start in a container, else None."""
    total_bytes = sum(len(argument.encode()) + 1 for argument in container_argv)
    if total_bytes > MAX_COMMAND_BYTES:
        return f"the container command is {total_bytes:,} bytes, over the {MAX_COMMAND_BYTES:,} limit; ship less inline"
    longest_bytes = max(len(argument.encode()) + 1 for argument in container_argv)
    if longest_bytes > MAX_SINGLE_ARGUMENT_BYTES:
        return f"the job script is {longest_bytes:,} bytes, over the {MAX_SINGLE_ARGUMENT_BYTES:,} single-argument limit"
    return None


def create_deployment(name, market_address, timeout_minutes, container_command):
    """Create the deployment in DRAFT. This does not spend credits by itself. `container_command` is a
    bash body (run as `bash -c BODY`) or a whole argv list from build_container_argv."""
    container_argv = container_command if isinstance(container_command, list) else ["bash", "-c", container_command]
    return request_api(
        "POST",
        "/deployments/create",
        {
            "name": name,
            "market": market_address,
            "timeout": timeout_minutes,
            "replicas": 1,
            "strategy": "SIMPLE",
            # Confidential runs publish no logs at all while still being billed.
            "confidential": False,
            "job_definition": {
                "version": "0.1",
                "type": "container",
                "meta": {"trigger": "api"},
                "ops": [
                    {
                        "type": "container/run",
                        "id": "main",
                        "args": {
                            "gpu": True,
                            "image": DEFAULT_IMAGE,
                            "cmd": container_argv,
                        },
                    }
                ],
            },
        },
    )


def job_states(deployment_id):
    """Return the job-state strings for one deployment, or an error."""
    result = request_api("GET", f"/deployments/{deployment_id}/jobs")
    if not result.ok:
        return result
    jobs = result.payload.get("jobs") if isinstance(result.payload, dict) else result.payload
    states = [job.get("state") for job in jobs or [] if job.get("state")]
    return ApiResult(True, states)


def wait_for_host_assignment(deployment_id):
    """Return RUNNING if a host picked us up, QUEUED if we must bounce.

    A QUEUED job is waiting for a GPU. Do not wait it out. A missing jobs list
    for the whole watch window is treated as a queue too: stop and try another
    market rather than sit on a reservation. sourceRef: ../SKILL.md section 1b.
    """
    deadline = time.time() + QUEUE_WATCH_SECONDS
    while time.time() < deadline:
        states = job_states(deployment_id)
        if not states.ok:
            time.sleep(QUEUE_POLL_SECONDS)
            continue
        if "COMPLETED" in states.payload or "RUNNING" in states.payload:
            return ApiResult(True, "RUNNING")
        if "QUEUED" in states.payload:
            return ApiResult(True, "QUEUED")
        time.sleep(QUEUE_POLL_SECONDS)
    return ApiResult(True, "QUEUED")


def wait_for_job_address(deployment_id, deadline):
    """Poll the deployment until the node reports a job address for it."""
    while time.time() < deadline:
        result = request_api("GET", f"/deployments/{deployment_id}/jobs")
        if result.ok:
            jobs = result.payload.get("jobs") if isinstance(result.payload, dict) else result.payload
            for job in jobs or []:
                if job.get("job"):
                    return ApiResult(True, job["job"])
        time.sleep(POLL_INTERVAL_SECONDS)
    return ApiResult(False, error="No job address before the deadline. Check the dashboard event log.")


def result_poll_seconds(waited_seconds):
    """How long to wait before asking for a job's result again, after waiting waited_seconds so far."""
    return POLL_INTERVAL_SECONDS if waited_seconds < RESULT_FAST_POLL_SECONDS else RESULT_SLOW_POLL_SECONDS


def wait_for_job_result(job_address, deadline):
    """Poll the job until it reports a status and an IPFS result CID: every POLL_INTERVAL_SECONDS at first, every
    RESULT_SLOW_POLL_SECONDS after RESULT_FAST_POLL_SECONDS, and never asleep past the deadline."""
    started = time.time()
    while time.time() < deadline:
        result = request_api("GET", f"/jobs/{job_address}")
        if result.ok and isinstance(result.payload, dict) and result.payload.get("ipfsResult"):
            return ApiResult(True, result.payload)
        time.sleep(max(0.0, min(result_poll_seconds(time.time() - started), deadline - time.time())))
    return ApiResult(False, error=f"Job {job_address} produced no ipfsResult before the deadline.")


def fetch_ipfs_document(cid):
    """Fetch the raw job result from the first gateway that answers."""
    last_error = "no gateway tried"
    for attempt in range(IPFS_ATTEMPTS):
        for gateway in IPFS_GATEWAYS:
            request = urllib.request.Request(gateway + cid, headers={"User-Agent": GATEWAY_USER_AGENT})
            try:
                with urllib.request.urlopen(request, timeout=60, context=tls_context()) as response:
                    document = response.read(MAX_IPFS_DOCUMENT_BYTES + 1)
                if len(document) > MAX_IPFS_DOCUMENT_BYTES:
                    return ApiResult(False, error=f"The result {cid} is larger than {MAX_IPFS_DOCUMENT_BYTES} bytes; "
                                                  "not read. Fetch it by hand from a gateway.")
                return ApiResult(True, json.loads(document.decode()))
            except TRANSPORT_ERRORS as fetch_error:
                last_error = f"{gateway}: {type(fetch_error).__name__}: {fetch_error}"
        if attempt + 1 < IPFS_ATTEMPTS:
            time.sleep(IPFS_RETRY_DELAY_SECONDS)
    return ApiResult(False, error=f"Could not fetch {cid}. Last error: {last_error}")


def print_operation_logs(result_document):
    """Print every operation's exit code and stdout, in order."""
    operations = result_document.get("opStates") or []
    if not operations:
        log("print_operation_logs", "opStates is empty: the run was confidential or never started.")
    for operation in operations:
        print(
            f"--- op {operation.get('operationId')} "
            f"exit={operation.get('exitCode')} {operation.get('status')}"
        )
        for entry in operation.get("logs") or []:
            sys.stdout.write(str(entry.get("log")))


def confirm_spend(skip_confirmation):
    """Ask once before the first start. Bounces after this do not re-ask."""
    if skip_confirmation:
        return True
    answer = input("Start this deployment and spend credits? [y/N] ").strip().lower()
    return answer in ("y", "yes")


def command_run(alias, timeout_minutes, job_script_path, source_paths, skip_confirmation):
    """Pack, create, ask, start, bounce off queues, poll, and print logs."""
    if timeout_minutes < MIN_TIMEOUT_MINUTES:
        log(
            "command_run",
            f"Timeout must be at least {MIN_TIMEOUT_MINUTES} minutes for credit-paid jobs.",
        )
        return 1
    if not os.path.isfile(job_script_path):
        log("command_run", f"Job script not found: {job_script_path}")
        return 1

    with open(job_script_path, "r", encoding="utf-8") as script_file:
        job_script = script_file.read()

    packed = ApiResult(True, "")
    if source_paths:
        packed = pack_sources_as_base64(source_paths)
        if not packed.ok:
            log("command_run", packed.error)
            return 1
    container_argv = build_container_argv(job_script, packed.payload)
    argv_problem = check_container_argv(container_argv)
    if argv_problem:
        log("command_run", f"{argv_problem}. Not renting.")
        return 1

    idle_counts = idle_host_counts_by_address()
    if not idle_counts.ok:
        log("command_run", idle_counts.error)
        return 1
    try_order = bounce_order(alias, idle_counts.payload)
    # The bounce order is strongest-card-first, so a job that is not picked up on the market you
    # asked for can land on a much dearer one and reserve three to four times the budget. NOS_MAX_PRICE
    # caps that in USD per hour. Unset means the old behaviour, cap nothing.
    price_cap = os.environ.get("NOS_MAX_PRICE")
    if price_cap:
        limit = float(price_cap)
        affordable = []
        for candidate in try_order:
            resolved = resolve_market(candidate)
            if resolved.ok and resolved.payload[1] <= limit:
                affordable.append(candidate)
        dropped = [candidate for candidate in try_order if candidate not in affordable]
        if dropped:
            log("command_run", f"NOS_MAX_PRICE {limit:.4f}/hr drops {', '.join(dropped)}")
        try_order = affordable
    if not try_order:
        log("command_run", "No idle premium hosts in the preferred rank. Not queueing.")
        return 1
    log("command_run", f"idle-ready order: {', '.join(try_order)}")

    approved = False
    script_stem = os.path.splitext(os.path.basename(job_script_path))[0]

    for gpu_alias in try_order:
        market = resolve_market(gpu_alias)
        if not market.ok:
            log("command_run", market.error)
            continue
        market_address, usd_per_hour = market.payload
        idle = idle_counts.payload.get(market_address, 0)
        ceiling_cost = usd_per_hour * timeout_minutes / 60.0
        log(
            "command_run",
            f"trying {gpu_alias} ({idle} idle hosts) at {usd_per_hour:.4f} USD/hr, "
            f"timeout {timeout_minutes} min, ceiling {ceiling_cost:.3f} USD",
        )
        if not approved:
            if not confirm_spend(skip_confirmation):
                log("command_run", "not started.")
                return 0
            approved = True

        deployment_name = f"nos-{script_stem}-{gpu_alias}-{int(time.time())}"
        created = create_deployment(
            deployment_name,
            market_address,
            timeout_minutes,
            container_argv,
        )
        if not created.ok:
            log("command_run", created.error)
            continue
        deployment_id = created.payload.get("id")
        log("command_run", f"created {deployment_name} ({deployment_id})")

        started = start_deployment(deployment_id)
        if not started.ok:
            log("command_run", started.error)
            stop_until_confirmed(deployment_id)
            continue

        assignment = wait_for_host_assignment(deployment_id)
        if not assignment.ok or assignment.payload != "RUNNING":
            log("command_run", f"{gpu_alias} queued or not picked up. Stopping and trying the next idle card.")
            stop_until_confirmed(deployment_id)
            continue

        deadline = time.time() + timeout_minutes * 60 + SCHEDULING_GRACE_SECONDS
        job_address = wait_for_job_address(deployment_id, deadline)
        if not job_address.ok:
            log("command_run", job_address.error)
            stop_until_confirmed(deployment_id)
            return 1
        log("command_run", f"job address {job_address.payload} on {gpu_alias}")
        return command_logs(job_address.payload, deadline)

    log("command_run", "every idle card in the rank queued or failed. Not waiting.")
    return 1


def start_deployment(deployment_id):
    """Start a DRAFT deployment. This is the call that bills credits."""
    return request_api("POST", f"/deployments/{deployment_id}/start", {})


def command_logs(job_address, deadline=None):
    """Fetch and print a job's output, waiting for it when the job is still running."""
    job = wait_for_job_result(job_address, deadline or time.time() + SCHEDULING_GRACE_SECONDS)
    if not job.ok:
        log("command_logs", job.error)
        return 1
    log("command_logs", f"jobStatus={job.payload.get('jobStatus')} cid={job.payload.get('ipfsResult')}")

    document = fetch_ipfs_document(job.payload["ipfsResult"])
    if not document.ok:
        log("command_logs", document.error)
        return 1
    print_operation_logs(document.payload)
    return 0


def command_stop(deployment_id):
    """Stop one deployment by ID. Never stop in bulk: other work shares this account."""
    result = request_api("POST", f"/deployments/{deployment_id}/stop", {})
    if not result.ok:
        log("command_stop", result.error)
        return 1
    log("command_stop", f"stopped {deployment_id}")
    return 0


def deployment_status(deployment_id):
    """The deployment's status in capitals, or an error when the API does not answer."""
    result = request_api("GET", f"/deployments/{deployment_id}")
    if not result.ok or not isinstance(result.payload, dict):
        return ApiResult(False, error=result.error or "no deployment document")
    return ApiResult(True, str(result.payload.get("status", "")).upper())


def stop_until_confirmed(deployment_id):
    """Stop a deployment and check it ended, sending the stop again while it still runs or its status cannot be read.
    True once its status is one of ENDED_DEPLOYMENT_STATES; False after STOP_CONFIRM_ATTEMPTS (the caller's own records,
    and any expired-deployment sweep, are what is left then)."""
    for attempt in range(STOP_CONFIRM_ATTEMPTS):
        command_stop(deployment_id)
        status = deployment_status(deployment_id)
        if status.ok and status.payload in ENDED_DEPLOYMENT_STATES:
            return True
        if attempt + 1 < STOP_CONFIRM_ATTEMPTS:
            time.sleep(STOP_CONFIRM_DELAY_SECONDS)
    log("stop_until_confirmed", f"{deployment_id} could not be confirmed stopped after {STOP_CONFIRM_ATTEMPTS} stops")
    return False


def print_usage():
    print(__doc__.strip())
    print(
        "\nUsage:\n"
        "  nos.py markets\n"
        "  nos.py balance\n"
        "  nos.py pick\n"
        "  nos.py run <gpu-alias|auto> <timeout-minutes> <job-script> [source files...] [--yes]\n"
        "  nos.py logs <job-address>\n"
        "  nos.py stop <deployment-id>\n"
        f"\nGPU aliases: {', '.join(sorted(MARKET_ALIASES))}\n"
        f"Preferred rank: {', '.join(PREFERRED_RANK)}\n"
        f"Timeout floor: {MIN_TIMEOUT_MINUTES} minutes (credit-paid jobs)."
    )


def main(argv):
    if len(argv) < 2:
        print_usage()
        return 2

    subcommand = argv[1]
    arguments = [value for value in argv[2:] if value != "--yes"]
    skip_confirmation = "--yes" in argv[2:]

    if subcommand == "markets":
        return command_markets()
    if subcommand == "balance":
        return command_balance()
    if subcommand == "pick":
        return command_pick()
    if subcommand == "run":
        if len(arguments) < 3:
            print_usage()
            return 2
        alias, timeout_text, job_script_path = arguments[0], arguments[1], arguments[2]
        if not timeout_text.isdigit():
            log("main", f"Timeout must be a whole number of minutes, got '{timeout_text}'.")
            return 2
        return command_run(alias, int(timeout_text), job_script_path, arguments[3:], skip_confirmation)
    if subcommand == "logs":
        if not arguments:
            print_usage()
            return 2
        return command_logs(arguments[0])
    if subcommand == "stop":
        if not arguments:
            print_usage()
            return 2
        return command_stop(arguments[0])

    print_usage()
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv))
