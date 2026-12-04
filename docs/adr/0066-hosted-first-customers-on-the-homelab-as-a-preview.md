# ADR-0066: First hosted customers run on the homelab, sold as a preview with no SLA

- Status: Accepted (2026-11-25, by the product owner)
- Date: 2026-11-25
- Deciders: Jian (product owner)

## Context

The hosted server runs nowhere yet. ADR-0013 chose k3s on the owner's homelab as the first home, and the plan in
`docs/hosted/` puts the service at `kampong.abangai.dev`. An enterprise buyer review (2026-11-24) said not to run
paid pilots on a single homelab site, because it has no failover, no status history and no SLA. The owner's
answer is to keep the homelab for the first customers but be plain about what it is, and to make sure anyone who
needs more can run Kampong themselves.

## Options

1. **A cloud host from day one.** Gives failover and a story for an SLA. Costs money before any customer has
   asked for hosted, and the work to move is the same whenever it happens.
2. **The homelab, presented as if it were production.** Rejected: a customer would assume an uptime the box
   cannot deliver.
3. **The homelab, labelled a preview with no SLA, with a published way to self-host.** Chosen.

## Decision

- The first customers run at `https://kampong.abangai.dev` on the homelab k3s cluster.
- The app shows a notice on every screen while it is a preview. The server reads it from `PREVIEW_NOTICE` and
  reports it on `/healthz`; the hosted canvas pins it to the top. Suggested text: "Preview: no uptime
  guarantee. Back up anything you cannot lose."
- No SLA is offered, and the status page (KAM-330) says "preview" until that changes. `docs/hosted/availability.md`
  states the aim, the measurement (an outside probe of `/readyz`) and the incident process; the monitor and the status
  page themselves need the owner's accounts and are not yet live.
- Anyone who wants more control can self-host or try it locally on minikube or k3s (KAM-343, in the first
  customer gate), which is also an enterprise expectation.
- **Traffic.** The homelab is a machine in the owner's home, so it opens no port. A Cloudflare Tunnel
  (`cloudflared` in the cluster, the chart's `tunnel` value) dials out and carries `kampong.abangai.dev` to the
  server, which also hides the home address and ends TLS at Cloudflare. Cloudflare therefore sees the traffic in clear
  text and is a subprocessor. A port-forward was rejected (exposes the home network, fails behind CGNAT or a changing
  address), as was Tailscale Funnel (no custom domain). `docs/hosted/install-homelab.md` is the install.
- **Replicas.** The chart defaults to two, with a disruption budget and a preference for different nodes. KAM-340
  shows a scheduled tick fires once across two. One machine is still one failure: two replicas protect a rolling
  upgrade and a crashed pod, not the machine, the disk or the link. An approval can be resolved on any replica (KAM-348, done): a paused run records its
  approval key, and a replica that does not hold the run resumes it from the shared state store, where the
  engine's claim lets exactly one caller win. The live event stream of a run still updates only on the replica
  running it. Rate limits are per replica (KAM-322).
- **Backups** go to Cloudflare R2 (free tier, S3-compatible), outside the house, so losing the machine does not lose
  the data. They share a Cloudflare account with the tunnel, so one account compromise reaches both; accepted for the
  preview. R2 has not yet been run against the restore drill. A backup that has not been restored is not a backup. KAM-329 runs and times a restore before any
  customer pays: the drill and runbook are in `docs/hosted/restore-runbook.md`, and the drill passes in CI on a test
  cluster. It still has to be run, and its time recorded, on the real homelab install.
- **Invoicing** is manual (KAM-346) and says so.

## When to move to a cloud host

Move when any one of these is true: a customer asks for an SLA or a contractual uptime, a second customer
depends on it for something time-sensitive, the homelab link or power has caused an outage a customer noticed,
or the restore drill shows recovery slower than the preview terms promise. The move is a Helm install elsewhere
plus a database restore, so the chart and the runbook are written to be host-independent.

## Consequences

- A single site is a single point of failure, and the preview wording is what keeps that honest.
- The label has to be turned on in the real values file; the chart default is empty so a local install is not
  stamped.
- Sales conversations that need an SLA end here until the move.
