# Always-on pods vs Substrate actors at scale

A benchmark and a sizing model for kagent agents. The same agents run two ways:

- as always-on Deployments, one pod per agent, the way kagent 0.10 ran them
- as Agent Substrate actors on kagent 1.0: an agent is restored into a shared worker pod for each turn, then checkpointed and suspended

The benchmark measures CPU, memory and latency for both on a real cluster. The model (`model.mjs`) turns those measurements into reserved capacity, real use and node counts for any number of agents, node size and activity rate. It also takes your own requests and limits.

[REPORT.md](REPORT.md) has the results of one run: 13 agents on a single-node kind cluster, plus a worked example at 1,000 agents on 100 nodes. Every number there is labeled MEASURED, MODELED, CONFIG or ASSUMPTION.

## Conclusion

For a fleet of agents that sit idle most of the time, Substrate runs the same agents on a fraction of the cluster that always-on pods need. At that activity it reserves less CPU and less memory than always-on pods under every sizing we modeled, and it uses less memory than either always-on runtime.

In the worked example, 1,000 agents each take 6 or 30 turns an hour (0.5% or 2.4% of them busy at any moment). Substrate's reservation compared with always-on pods (MODELED from measured inputs, [REPORT.md section 5](REPORT.md#5-the-model-at-1000-agents-and-100-nodes-modeled)):

| How the always-on pods are sized | 6 turns per agent per hour | 30 turns per agent per hour | Nodes, always-on / Substrate |
|---|---|---|---|
| kagent 0.10.5 default requests (100m / 384 MiB) | 14.9× less CPU, 13.1× less memory | 10.0× less CPU, 10.7× less memory | 8 / 1 |
| Same size as an actor (1 CPU / 1 GiB, guaranteed) | 64.7× less CPU, 26.7× less memory | 24.1× less CPU, 15.0× less memory | 79 / 1 and 3 |
| Cut down to the measured footprint (50m / 128 MiB; modeled, not run) | 4.4× less CPU, 4.3× less memory | 2.1× less CPU, 3.5× less memory | 4 / 1 and 2 |

The reason is what an idle agent costs. An idle always-on pod holds 15 MiB (Go runtime) or 237 MiB (Python runtime, kagent 0.10's default) and keeps its full request reserved around the clock. An idle Substrate agent holds no pod memory at all, only a snapshot of about 62 KiB in object storage (MEASURED, [REPORT.md section 4.1](REPORT.md#41-per-agent-footprint-measured)). Substrate reserves worker slots only for the agents that are busy at the moment.

Over a day the gap adds up. An always-on pod holds its reservation and its memory around the clock; a Substrate agent holds them only while it runs a turn. For the same 1,000 agents (MODELED: 24 × the hourly figures from `node model.mjs --turns-per-hour 6,30`):

| Over 24 hours | 6 turns per agent per hour | 30 turns per agent per hour |
|---|---|---|
| Node-hours reserved: pods at kagent 0.10.5 default requests / Substrate | 192 / 24 | 192 / 24 |
| Node-hours reserved: pods at 1 CPU / 1 GiB / Substrate | 1,896 / 24 | 1,896 / 72 |
| Memory used, GiB-hours: always-on Go / always-on Python / Substrate | 357 / 5,546 / 237 | 360 / 5,550 / 269 |
| CPU used, CPU-hours: always-on Go / always-on Python / Substrate | 4.8 / 33.1 / 41.8 | 6.4 / 40.8 / 193.5 |

Nodes are billed by the hour whether their CPUs are busy or not, so node-hours are the cost, and Substrate needs 8× to 79× fewer of them in these rows. CPU-hours are the exception: an idle always-on Go pod burns 0.18 millicores (MEASURED), so what it costs around the clock is its reservation and memory, not CPU, while Substrate spends CPU on every turn.

Substrate spends more CPU per turn than an always-on pod. Each turn restores the agent into a gVisor sandbox and checkpoints it afterwards, about 0.95 CPU-seconds across the worker, the Substrate control plane and atelet, against 0.010 for an always-on Go pod and 0.048 for a Python pod (MEASURED, [REPORT.md section 4.2](REPORT.md#42-cpu-per-turn-measured)). At these activity levels that CPU does not cost a single node:

- Substrate's real CPU (1.7 CPU at 6 turns an hour, 8.1 CPU at 30) stays inside the capacity it already reserves: 11% to 81% of its reservation, depending on the sizing profile. By real use the whole fleet fits on 1 node.
- Always-on pods sized exactly to their real use (0.2 and 0.3 CPU for Go) would still need 4 nodes, because 1,000 pods at 250 pods per node (OpenShift's default) take 4 nodes. At upstream Kubernetes' default of 110 pods per node they take 10.

(MODELED, `node model.mjs --turns-per-hour 6,30`.) The restore also adds a median of 114 to 172 ms before each turn (MEASURED, [REPORT.md section 4.3](REPORT.md#43-latency-measured)). A pool with too few slots makes turns wait rather than fail ([section 4.4](REPORT.md#44-queueing-measured)).

Per-turn CPU starts to count when agents are busy. At 15% to 30% of agents busy at once (about 188 to 376 turns per agent per hour), Substrate uses 50 and 99 CPU. That is more than a burstable worker pool requests, and always-on pods cut down to their measured footprint then reserve less CPU than Substrate ([REPORT.md section 5.3](REPORT.md#53-scenarios)).

Use Substrate for many agents that wait most of the time. There it reserves 2× to 65× less CPU and 3× to 27× less memory than always-on pods, depending on how the pods would have been sized, needs 1 to 3 nodes where the pods need 4 to 79, and absorbs its higher CPU per turn inside that smaller footprint. For agents that work almost continuously, run the model with your own sizing before choosing.

These results come from 13 agents on one kind node; the 1,000-agent figures are modeled from those measurements. [REPORT.md section 7](REPORT.md#7-assumptions-and-limits) lists what the benchmark did not cover. To check the numbers against your own fleet, run the model with your node size, pod requests and activity (next section).

## Run the model with your own numbers

The model needs only Node.js (tested with 26.12.0) and no npm packages. It reads `model-inputs.json`, where every input has a value, a kind (measured, config or assumption) and its source. Any flag overrides any input.

```
node model.mjs                                   # every sizing profile, 5% / 15% / 30% concurrently active
node model.mjs --profile same-size --turns-per-hour 6,30
node model.mjs --profile this-rig --aon-cpu 500m --aon-mem 1Gi --aon-cpu-limit 1 --aon-mem-limit 2Gi --node-cpu 32 --node-mem 128Gi --active 0.15
node model.mjs --markdown                        # the tables in REPORT.md
```

| Flag | Meaning |
|---|---|
| `--agents`, `--nodes` | fleet size; nodes sets the atelet DaemonSet count |
| `--node-cpu`, `--node-mem`, `--fill`, `--max-pods` | node allocatable, packing target (0.8), pods per node (250) |
| `--aon-cpu`, `--aon-mem`, `--aon-cpu-limit`, `--aon-mem-limit` | always-on pod requests and limits |
| `--actor-cpu`, `--actor-mem` | actor size (kagent `runtimeDefaults`, or the Agent's own) |
| `--worker-cpu`, `--worker-mem`, `--worker-cpu-limit`, `--worker-mem-limit` | worker pod requests (default: equal to the limits) and limits; the limits set the actor slots per worker |
| `--active 0.05,0.15` or `--turns-per-hour 6,30` | activity: the share of agents with a turn in flight, or turns per agent per hour |
| `--z` | slot sizing percentile (2.326 = p99, 1.645 = p95) |
| `--ds-nodes` | nodes that run atelet, if fewer than all |
| `--m-<input>` | replace a measured input, for example `--m-workerCpuSecondsPerTurn 0.3` |
| `--profile`, `--json`, `--markdown` | sizing profile and output format |

The three profiles in `model-inputs.json` are `this-rig` (kagent 0.10.5 default pod requests against the measured worker pool), `same-size` (1 CPU / 1 GiB per agent on both sides, request = limit) and `fit-to-measured` (both sides cut down toward the measured footprint; not run). REPORT.md section 5 explains the formulas.

## Run the measurement on your cluster

### Prerequisites

- A Kubernetes cluster with kagent 1.0 and Agent Substrate 1.0 installed. Tested with the `kagent` Helm chart 1.0.0-rc3 and the `substrate`, `substrate-atelet`, `substrate-crds` and `substrate-podcert` charts 1.0.0 on kind (Kubernetes 1.37). Install them as their own documentation describes; this repo does not install them.
- A kagent ModelConfig the agents use. `always-on.mjs` maps the Anthropic provider only and reads the API key Secret the ModelConfig names. The measured run used `claude-haiku-4-5`.
- `kubectl`, and Node.js on the machine that drives the load. `docker` too if the cluster runs on Docker (kind): the sampler records `docker stats` to show how busy the host was, and names every container that is not one of the cluster's nodes `other-1`, `other-2`, and so on.
- The always-on baseline pulls `ghcr.io/kagent-dev/kagent/golang-adk:0.10.5`, `ghcr.io/kagent-dev/kagent/app:0.10.5` (Python runtime) and `node:22-alpine` (the task API stand-in).
- Every turn is a paid model call. The driver stops at `--max-turns`; always set it. The measured run sent 3,333 turns.

Set `KUBE_CONTEXT` to the cluster's kube context. Every script that touches a cluster refuses to run without it.

### 1. The agents and the worker pool

`fleet/agents.yaml` holds the 13 agents the run measured: a system prompt each on the `kagent` Harness and the `default-model-config` ModelConfig, with no tools.

```
kubectl --context <context> apply -f fleet/agents.yaml
```

A Substrate 1.0 worker reports its capacity from its pod limits, minus 64 MiB it keeps for itself, and actors are placed at their limits (1 CPU / 1 GiB by default). The measured pool had 2 slots per worker:

```
kubectl --context <context> patch workerpool.ate.dev kagent-default -n kagent --type merge -p '{"spec":{"template":{"resources":{"requests":{"cpu":"250m","memory":"512Mi"},"limits":{"cpu":"2","memory":"2304Mi"}}}}}'
kubectl --context <context> scale workerpools.ate.dev kagent-default -n kagent --replicas=3
```

A Helm upgrade of kagent resets a patched pool. To keep the sizing, set `substrateWorkerPool.template.resources` in the kagent chart's values; the measured cluster set it there, to the same numbers.

### 2. The always-on baseline

`always-on.mjs` reads the live Agents and prints a Deployment, Service and Secret per agent, configured the way kagent 0.10.5 configured them (same model, prompt and description; 0.10.5's default requests and limits). Pods are named `aon-<agent>` (Go runtime) or `aonpy-<agent>` (Python runtime).

```
KUBE_CONTEXT=<context> node always-on.mjs > aon.json
kubectl --context <context> apply -f aon.json

KUBE_CONTEXT=<context> node always-on.mjs --runtime python > aonpy.json
kubectl --context <context> apply -f aonpy.json
```

The Python runtime saves its A2A tasks through kagent 0.10's `/api/tasks`, which kagent 1.0 no longer serves. `--runtime python` therefore also deploys `aon-task-stub`, an in-memory stand-in from `lib/task-stub/`. The benchmark does not count its CPU or memory.

Flags: `--selector` (default `scope.demo/pool=default`), `--image`, `--cpu-request`, `--mem-request`, `--cpu-limit`, `--mem-limit`, `--copies`, `--prefix`.

### 3. Runs

`run.sh` does one run: Prometheus snapshot, resource sampler, load driver, second snapshot, analysis. Everything lands in `data/<name>/`.

```
KUBE_CONTEXT=<context> ./run.sh 01-idle idle --duration 300
KUBE_CONTEXT=<context> ./run.sh 04-substrate-p2-w3 substrate --duration 720 --idle 20 --think 8 --turns 3 --long 0.5 --max-turns 900
KUBE_CONTEXT=<context> ./run.sh 05-alwayson-p2 always-on --duration 720 --idle 20 --think 8 --turns 3 --long 0.5 --max-turns 900
KUBE_CONTEXT=<context> ./run.sh 06-alwayson-python-p2 always-on --aon-prefix aonpy --duration 720 --idle 20 --think 8 --turns 3 --long 0.5 --max-turns 900
```

The driver runs one simulated user per agent: idle ~ Exponential(`--idle` s) between conversations, Geometric(`--turns`) turns per conversation, think time ~ Exponential(`--think` s) between turns, and `--long` the share of first turns that ask for about 200 words. `--only a,b` limits the agents, `--kinds quick` makes every first turn a one-line question, and `--selector` picks the agents.

What each run records, and how `analyze.mjs` turns it into `measured.json`, is in REPORT.md section 3. To recompute a run: `node analyze.mjs data/<run>`.

### 4. Model inputs from your runs

```
node fill-inputs.mjs --idle 01-idle --baseline 03-alwayson-p1,05-alwayson-p2,06-alwayson-python-p2,09-alwayson-seq --substrate 02-substrate-p1-w3,04-substrate-p2-w3 --always-on 03-alwayson-p1,05-alwayson-p2 --always-on-python 06-alwayson-python-p2
```

This rewrites the `measured` block of `model-inputs.json`, with each value's source naming the runs and fields it came from. `--baseline` takes runs with no Substrate turns, for the idle CPU of the shared components.

### 5. Cleanup

```
KUBE_CONTEXT=<context> node cleanup.mjs --yes
kubectl --context <context> delete deploy,svc,secret,configmap -n kagent -l bench=always-on
kubectl --context <context> delete deploy,svc,configmap -n kagent -l bench=always-on-stub
kubectl --context <context> scale workerpools.ate.dev kagent-default -n kagent --replicas=1
```

`cleanup.mjs` deletes only the kagent Sessions the driver made (named `bench <run>`). Without `--yes` it lists them.

## Files

| Path | What |
|---|---|
| `REPORT.md` | results, the model, scenarios, assumptions and limits |
| `model.mjs`, `model-inputs.json` | the sizing model and its inputs |
| `run.sh` | one run, end to end |
| `drive.mjs` | load driver (Substrate through the kagent A2A gateway, always-on through the API server proxy) |
| `sample.mjs` | kubelet stats every 5 s, pod specs, host load |
| `scrape.mjs` | Substrate Prometheus histograms before and after |
| `analyze.mjs` | raw data to `measured.json` |
| `fill-inputs.mjs` | `measured.json` files to model inputs |
| `always-on.mjs` | always-on Deployments from the live Agents |
| `cleanup.mjs` | deletes the driver's Sessions |
| `fleet/agents.yaml` | the 13 measured agents |
| `lib/kagent.mjs`, `lib/grpcweb.mjs`, `lib/schema.json` | minimal kagent 1.0 client (A2A, gRPC-Web) |
| `lib/task-stub/` | stand-in for kagent 0.10's task API (Python always-on runtime) |
| `data/<run>/` | raw data and `measured.json` for each recorded run |
