#!/usr/bin/env node
// Startup times: from "start this agent" to its first answer, one agent at a
// time so nothing else competes for the node. Every first answer is a real
// model call (one short question); --max caps how many agents are started.
//
//   --mode pods        always-on Deployments from always-on.mjs (apply them first).
//                      Each one is scaled to 0, then back to 1, and timed from the
//                      scale request through pod scheduled, container running,
//                      the agent answering its card on the pod, the pod Ready
//                      behind its Service, and the first answer. A second
//                      question on the same, now warm, pod is the baseline.
//   --mode substrate   a new conversation on each existing agent: CreateSession,
//                      then the first answer from an actor restored from the
//                      agent's golden snapshot.
//   --mode new-agent   a brand-new Agent, a copy of an existing one under a new
//                      name (label bench=startup): apply, golden snapshot Ready,
//                      first answer. The copy is deleted afterwards.
//
//   KUBE_CONTEXT=<context> node startup.mjs --mode pods --prefix aon --out data/<run>
//   KUBE_CONTEXT=<context> node startup.mjs --mode pods --prefix aonpy --out data/<run>
//   KUBE_CONTEXT=<context> node startup.mjs --mode substrate --out data/<run>
//   KUBE_CONTEXT=<context> node startup.mjs --mode new-agent --max 5 --out data/<run>
//
// Writes <out>/startup.jsonl (one line per agent) and <out>/startup.json
// (p50 / p95 / max of each step, in ms).
import fs from 'node:fs';
import { kubectl, background, freePort, arg, sleep, jsonl, pct, round, NS, CTX } from './lib.mjs';
import { kagent } from './lib/kagent.mjs';

const MODE = arg('mode'), OUT = arg('out');
if (!['pods', 'substrate', 'new-agent'].includes(MODE) || !OUT) {
  console.error('usage: startup.mjs --mode pods|substrate|new-agent --out <dir> [--prefix aon|aonpy] [--selector s] [--only a,b] [--max n]');
  process.exit(2);
}
const PREFIX = arg('prefix', 'aon');
const SELECTOR = arg('selector', 'scope.demo/pool=default');
const MAX = Number(arg('max', 100));
const POLL = 100;   // ms between status polls
const USER = 'admin@kagent.dev';
const QUESTIONS = ['In one short sentence, what is your job?', 'Give me one tip from your specialty. One sentence.'];
fs.mkdirSync(OUT, { recursive: true });
const rows = jsonl(`${OUT}/startup.jsonl`);

const agents = (await kubectl(['get', 'agents.api.kagent.dev', '-n', NS, '-l', SELECTOR, '-o', 'json'])).items
  .filter(a => (a.status?.conditions ?? []).some(c => c.type === 'Ready' && c.status === 'True'))
  .filter(a => !arg('only') || arg('only').split(',').includes(a.metadata.name))
  .slice(0, MAX);
if (!agents.length) { console.error('no Ready agents'); process.exit(1); }

// everything goes through one kubectl proxy: precise request timestamps, no exec per poll
const pport = await freePort();
await background(['proxy', '--port', String(pport)], /Starting to serve/);
const API = `http://127.0.0.1:${pport}`;
const api = async (path, { method = 'GET', body, type = 'application/json' } = {}) => {
  const r = await fetch(API + path, { method, headers: { 'content-type': type }, body: body && JSON.stringify(body),
                                      signal: AbortSignal.timeout(180_000) });
  const text = await r.text();
  let j = null; try { j = JSON.parse(text); } catch {}
  return { status: r.status, j, text };
};

// one A2A message/send to a kagent 0.10.5 pod (same request as drive.mjs --mode always-on)
async function a2a(url, text, id) {
  const t = Date.now();
  const r = await api(url, { method: 'POST', body: { jsonrpc: '2.0', id, method: 'message/send',
    params: { message: { kind: 'message', role: 'user', messageId: id, parts: [{ kind: 'text', text }] } } } });
  const state = r.j?.result?.status?.state ?? (r.j?.result?.kind === 'message' ? 'completed' : '');
  return { ok: r.status === 200 && !r.j?.error && /completed|input-required/i.test(state), ms: Date.now() - t,
           error: r.j?.error?.message ?? (r.status !== 200 ? `HTTP ${r.status}` : undefined) };
}

const summary = { mode: MODE, context: CTX, prefix: MODE === 'pods' ? PREFIX : null, startedAt: new Date().toISOString(), agents: [] };
const results = [];

if (MODE === 'pods') {
  for (const a of agents) {
    const name = `${PREFIX}-${a.metadata.name}`;
    const dep = `/apis/apps/v1/namespaces/${NS}/deployments/${name}`;
    const podsUrl = `/api/v1/namespaces/${NS}/pods?labelSelector=${encodeURIComponent(`app=${name}`)}`;
    const scale = n => api(`${dep}/scale`, { method: 'PATCH', type: 'application/merge-patch+json', body: { spec: { replicas: n } } });
    if ((await api(dep)).status !== 200) { console.error(`no Deployment ${name}: apply always-on.mjs first`); process.exit(1); }
    await scale(0);
    for (let i = 0; (await api(podsUrl)).j?.items?.length && i < 600; i++) await sleep(250);   // old pod gone
    await sleep(2000);

    const t0 = Date.now();
    await scale(1);
    const at = {};
    let pod = null;
    while (!at.serving || !at.ready) {
      const now = Date.now();
      if (now - t0 > 300_000) break;
      const p = (await api(podsUrl)).j?.items?.[0];
      if (p) {
        pod = p.metadata.name;
        at.podCreated ??= now;
        if (p.spec.nodeName) at.scheduled ??= now;
        if (p.status?.containerStatuses?.[0]?.state?.running) at.running ??= now;
        if (at.running && !at.serving) {
          const card = await api(`/api/v1/namespaces/${NS}/pods/${pod}:8080/proxy/.well-known/agent-card.json`);
          if (card.status === 200) at.serving = Date.now();
        }
        if ((p.status?.conditions ?? []).some(c => c.type === 'Ready' && c.status === 'True')) at.ready ??= now;
      }
      await sleep(POLL);
    }
    const svc = `/api/v1/namespaces/${NS}/services/${name}:8080/proxy/`;
    const first = await a2a(svc, QUESTIONS[0], `startup-${t0}-1`);
    at.firstAnswer = Date.now();
    const warm = await a2a(svc, QUESTIONS[1], `startup-${t0}-2`);
    const ms = Object.fromEntries(Object.entries(at).map(([k, v]) => [k, v - t0]));
    const row = { mode: MODE, agent: a.metadata.name, deployment: name, pod, t0, ms, firstTurnMs: first.ms, warmTurnMs: warm.ms,
                  ok: first.ok && warm.ok, error: first.error ?? warm.error };
    rows.write(row); results.push(row);
    console.log(`${name}: scheduled ${ms.scheduled} running ${ms.running} serving ${ms.serving} ready ${ms.ready} first answer ${ms.firstAnswer} ms (turn ${first.ms}, warm turn ${warm.ms})${row.ok ? '' : ' FAILED ' + row.error}`);
  }
} else {
  const port = await freePort();
  await background(['port-forward', '-n', NS, 'svc/kagent-controller', `${port}:8083`], /Forwarding from/);
  const kg = kagent({ apiBase: `http://127.0.0.1:${port}`, user: USER });
  const agentUrl = n => `/apis/api.kagent.dev/v1alpha3/namespaces/${NS}/agents/${n}`;

  for (const a of agents) {
    const t0 = Date.now();
    const at = {};
    let target = a.metadata.name, row;
    if (MODE === 'new-agent') {
      target = `su-${a.metadata.name}-${t0.toString(36).slice(-5)}`.slice(0, 52);
      const copy = { apiVersion: a.apiVersion, kind: 'Agent', metadata: { name: target, namespace: NS, labels: { bench: 'startup' } }, spec: a.spec };
      const r = await api(`/apis/api.kagent.dev/v1alpha3/namespaces/${NS}/agents`, { method: 'POST', body: copy });
      if (r.status >= 300) { console.error(`create ${target}: HTTP ${r.status} ${r.text.slice(0, 300)}`); process.exit(1); }
      at.applied = Date.now();
      while (!at.agentReady && Date.now() - t0 < 600_000) {
        const g = (await api(agentUrl(target))).j;
        if ((g?.status?.conditions ?? []).some(c => c.type === 'Ready' && c.status === 'True')) at.agentReady = Date.now();
        else await sleep(POLL);
      }
    }
    const id = `startup-${t0}`;
    const s0 = Date.now();
    const { contextId } = await kg.createSession(NS, target, { requestId: id, sessionName: 'bench startup' });
    at.sessionCreated = Date.now();
    const r = await kg.converse(NS, target, QUESTIONS[0], { id, contextId });
    at.firstAnswer = Date.now();
    const ms = Object.fromEntries(Object.entries(at).map(([k, v]) => [k, v - t0]));
    row = { mode: MODE, agent: a.metadata.name, target, t0, ms, createSessionMs: at.sessionCreated - s0, firstTurnMs: r.ms,
            tries: r.tries, ok: r.ok, error: r.error };
    rows.write(row); results.push(row);
    console.log(`${target}: ${MODE === 'new-agent' ? `snapshot Ready ${ms.agentReady} ms, ` : ''}session ${row.createSessionMs} ms, first answer ${ms.firstAnswer} ms (turn ${r.ms})${r.ok ? '' : ' FAILED ' + r.error}`);
    if (MODE === 'new-agent') {
      try { await kg.deleteSession(contextId, { force: true }); } catch {}
      await api(agentUrl(target), { method: 'DELETE' });
    } else {
      try { await kg.deleteSession(contextId, { force: true }); } catch {}
    }
  }
}

const stat = xs => (xs = xs.filter(x => x != null), xs.length ? { n: xs.length, p50: pct(xs, 50), p95: pct(xs, 95), max: Math.max(...xs) } : null);
const ok = results.filter(r => r.ok);
const keys = [...new Set(ok.flatMap(r => Object.keys(r.ms)))];
summary.endedAt = new Date().toISOString();
summary.agents = results.map(r => r.agent);
summary.ok = ok.length; summary.failed = results.length - ok.length;
summary.ms = Object.fromEntries(keys.map(k => [k, stat(ok.map(r => r.ms[k]))]));
for (const k of ['firstTurnMs', 'warmTurnMs', 'createSessionMs']) if (ok.some(r => r[k] != null)) summary[k] = stat(ok.map(r => r[k]));
fs.writeFileSync(`${OUT}/startup.json`, JSON.stringify(summary, null, 2) + '\n');
await rows.end();
console.log(JSON.stringify({ ok: summary.ok, failed: summary.failed, ms: summary.ms }, null, 0));
process.exit(0);
