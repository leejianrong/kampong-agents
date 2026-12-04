# Install Kampong on the homelab

This is the install for the first customers: k3s on a machine at home, reached from the internet through a Cloudflare
Tunnel, with the database backed up to Cloudflare R2. It is the plan in [ADR-0066](../adr/0066-hosted-first-customers-on-the-homelab-as-a-preview.md):
a **preview with no SLA**, labelled as one. For a trial on your laptop use [Run it yourself](self-host.md) instead.

**What has been run.** The chart, the smoke flow and the restore drill run in CI on a kind cluster, and the tunnel
and disruption budget are rendered and checked there. Nothing here has run on the real homelab, against a real
Cloudflare account or against R2. The first install is the test of this page: where a step fails, that is a bug in
the page, so say so. The R2 backup and the drill in step 9 are the two steps most likely to need a fix.

## What you need

| Need                         | Notes                                                                                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------- |
| A Linux machine you control  | 4 cores, 8 GB of memory and 40 GB of free disk is plenty. Ethernet, not Wi-Fi.                  |
| A Cloudflare account         | Free plan. `abangai.dev` must use Cloudflare's nameservers (the registration can stay elsewhere). |
| Docker, `kubectl`, `helm`    | On the machine, to build the image and install the charts. Node 22 only if you run the smoke flow. |
| A checkout of this repository | On the machine.                                                                                |

## 1. Make the machine fit to be a server

A home machine fails in ways a data centre does not. Do these before anything else.

- **Never sleep.** `sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target`, and turn off
  any "suspend when the lid closes" setting.
- **Come back after a power cut.** In the BIOS or UEFI, set "restore on AC power loss" to **power on**. k3s and the
  charts restart by themselves once the machine is up.
- **A fixed LAN address** (a DHCP reservation on the router) so you can always reach it by SSH. It does not need a
  public address: the tunnel dials out.
- **Disk.** The database lives on this disk. Check it is healthy (`sudo smartctl -a /dev/<disk>`) and that it has room.
  A single disk is the reason the backups in step 7 exist.
- **A UPS** is worth having and is not required. Without one, an unclean power-off is something Postgres recovers from,
  at the cost of a longer restart.

## 2. Install k3s

Traefik is not needed (the tunnel replaces it), so leave it out. k3s keeps its default `local-path` storage.

```bash
curl -sfL https://get.k3s.io | INSTALL_K3S_EXEC="--disable traefik" sh -
mkdir -p ~/.kube && sudo cp /etc/rancher/k3s/k3s.yaml ~/.kube/config && sudo chown "$USER" ~/.kube/config
kubectl get nodes          # one node, Ready
kubectl create namespace kampong
kubectl config set-context --current --namespace=kampong
```

## 3. Cloudflare: the bucket and the tunnel

Do these in the Cloudflare dashboard. Keep the values you are given in a password manager; you will paste them in step 6.

1. **The bucket.** R2 Object Storage, create a bucket (for example `kampong-backups`). Then **Manage API tokens**,
   create a token with **Object Read & Write**, limited to that one bucket. Note the access key id, the secret and the
   account's S3 endpoint `https://<account-id>.r2.cloudflarestorage.com`. Add a lifecycle rule that deletes objects
   after 35 days; the database's own retention is 30 days. R2 may ask for a payment method even on the free tier
   (10 GB).
2. **The tunnel.** Zero Trust, Networks, Tunnels, **Create a tunnel**, type **Cloudflared**, name it `kampong`. Copy
   the **token** from the install command it shows (the long string after `--token`). Do not run its install command;
   the chart runs `cloudflared` in the cluster.
3. **The route.** On the tunnel's **Published application routes** tab add a route: hostname `kampong.abangai.dev`,
   service type **HTTP**, URL `kampong-kampong-server.kampong.svc.cluster.local:80`. That name is the release name
   `kampong` joined to the chart name, in the namespace `kampong`.

## 4. Operators the database needs

Once per cluster. These are the commands from [`deploy/helm/kampong-postgres/README.md`](https://github.com/leejianrong/kampong-agents/blob/main/deploy/helm/kampong-postgres/README.md) steps 1a to 1c.

```bash
helm repo add cnpg https://cloudnative-pg.github.io/charts --force-update
helm repo add jetstack https://charts.jetstack.io --force-update
helm upgrade --install cnpg -n cnpg-system --create-namespace cnpg/cloudnative-pg --version 0.29.0
helm upgrade --install cert-manager jetstack/cert-manager -n cert-manager --create-namespace --set crds.enabled=true
helm upgrade --install plugin-barman-cloud -n cnpg-system cnpg/plugin-barman-cloud --version 0.8.0
kubectl -n cnpg-system rollout status deploy/cnpg-controller-manager
kubectl -n cnpg-system rollout status deploy/plugin-barman-cloud
```

cert-manager is only there for the plugin's internal certificates. The public certificate is Cloudflare's.

## 5. Build the image

There is no registry: the image is built on the machine and imported into k3s, as in [Run it yourself](self-host.md).

```bash
docker build -f packages/server/Dockerfile -t kampong-server:local .
docker save kampong-server:local | sudo k3s ctr images import -
```

Repeat both lines, with a new tag, for each upgrade.

## 6. Create the secrets

These are created by hand and the chart only refers to them. **Make the keys on the machine, and copy
`byok-root-key` and `auth-secret` to somewhere that is not this machine** (a password manager). Lose
`BYOK_ROOT_KEY` and every stored model key and connector secret is unreadable for good.

```bash
kubectl create secret generic kampong-server-secrets \
  --from-literal=auth-secret="$(openssl rand -base64 32)" \
  --from-literal=byok-root-key="$(openssl rand -base64 32)"

kubectl create secret generic kampong-postgres-s3-credentials \
  --from-literal=ACCESS_KEY_ID='<r2 access key id>' --from-literal=ACCESS_SECRET_KEY='<r2 secret>'

kubectl create secret generic cloudflared-token --from-literal=token='<the tunnel token>'
```

To read a key back later: `kubectl get secret kampong-server-secrets -o jsonpath='{.data.byok-root-key}' | base64 -d`.

## 7. Install the database

One machine means one node, so one Postgres instance: a second instance on the same disk gives no protection from the
machine failing. The backups are the protection. Use two instances only when there are two nodes.

```bash
helm upgrade --install kampong-postgres deploy/helm/kampong-postgres \
  --set cluster.instances=1 \
  --set cluster.storage.storageClass=local-path --set cluster.storage.size=20Gi \
  --set backup.objectStore.bucket=kampong-backups --set backup.objectStore.pathPrefix=prod \
  --set backup.objectStore.endpointURL=https://<account-id>.r2.cloudflarestorage.com \
  --set backup.objectStore.region=auto \
  --wait --timeout 600s
kubectl get cluster                       # "Cluster in healthy state"
```

Take a backup now instead of waiting for 02:00, and check it finished:

```bash
kubectl apply -f - <<'YAML'
apiVersion: postgresql.cnpg.io/v1
kind: Backup
metadata: { name: first-backup }
spec: { cluster: { name: kampong-postgres }, method: plugin, pluginConfiguration: { name: barman-cloud.cloudnative-pg.io } }
YAML
kubectl wait --for=jsonpath='{.status.phase}'=completed backup/first-backup --timeout=300s
```

If it fails, `kubectl describe backup first-backup` and `kubectl logs -n cnpg-system deploy/plugin-barman-cloud` say why.
Fix this before going on: a database whose backups do not work must not take customers.

## 8. Install the server

```bash
cp deploy/helm/kampong-server/values-homelab.example.yaml ~/kampong-values.yaml
$EDITOR ~/kampong-values.yaml          # security.contact and security.policy; the rest is right as it stands
helm upgrade --install kampong deploy/helm/kampong-server -f ~/kampong-values.yaml --wait --timeout 300s
kubectl get pods                       # two kampong-server, two tunnel, Running
```

The migration job runs first. Then check from outside the house (a phone on mobile data works):

```bash
scripts/verify-install.sh https://kampong.abangai.dev
```

It checks that the app, `/healthz` (with the preview notice) and `/readyz` answer over https, that `security.txt` is
served, and that an anonymous API call is refused. It writes nothing. Open the address, sign up, and make your own
workspace. Whoever creates a workspace is its admin.

## 9. Prove the restore, on this install

The backup in step 7 is not yet a backup until it has been restored. Run the drill in
[Backup and restore runbook](restore-runbook.md#run-the-drill-on-your-own-cluster) (`scripts/restore-drill.sh`). With one instance it
skips the failover step. It restores into a new cluster, compares a checksum, and prints three times. Write the date
and the times under "What the drill proved" in the runbook, as a new row for the real install. CI measured 6 s, 54 s and 17 s on a 25 MB database; the real ones will
differ, and they are the figures customers are told.

## Operate it

| Task                    | How                                                                                                  |
| ----------------------- | ---------------------------------------------------------------------------------------------------- |
| Upgrade                 | Pull, build and import a new image tag (step 5), then `helm upgrade ... --set image.tag=<tag>`. The migration job runs first. |
| Roll back               | `helm rollback kampong`. A migration is not undone: restore from backup if one went wrong.          |
| See the logs            | `kubectl logs deploy/kampong-kampong-server --tail=100`, and `deploy/kampong-kampong-server-tunnel` for the tunnel. |
| After a power cut       | Nothing, if step 1 was done. `kubectl get pods` once the machine is up.                              |
| Rotate the tunnel token | Roll it in the dashboard, then `kubectl create secret generic cloudflared-token --from-literal=token=... --dry-run=client -o yaml \| kubectl apply -f -` and `kubectl rollout restart deploy/kampong-kampong-server-tunnel`. |
| Take it down            | `helm uninstall kampong`. The database and its backups stay.                                         |

## What is true while it runs two replicas

- **The limits are per replica**, so the effective webhook and per-address limits are doubled.
- **A run's live stream** updates only on the replica running it. A reconnect that lands on the other replica shows
  the run's state, not its live events.
- **Per-address limits can be dodged.** Behind the tunnel the server believes `X-Forwarded-For`, and a client can
  send its own. The per-deployment limit and the per-workspace run limits still hold.
- **Cloudflare sees traffic in clear text** at its edge, and holds the backups. Both are on the
  [subprocessor list](subprocessors.md). Both sit in one Cloudflare account, so a compromise of that account reaches
  both; it is accepted for the preview.
- **A stream is kept open** by a comment line every 25 seconds, because Cloudflare closes a connection that is silent
  for about 100 seconds.

## If something fails

| You see                                             | It means, and what to do                                                                       |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Error 1033 or 502 from Cloudflare                   | The tunnel is down or the route is wrong. `kubectl logs deploy/kampong-kampong-server-tunnel`; check the route's URL (step 3). |
| 524 after a minute                                  | A request took over 100 s with no byte sent. Streams send a keep-alive; a plain request cannot. |
| `/readyz` is 503                                    | The database is unreachable. `kubectl get cluster`, then the Postgres pod's log.               |
| Sign-up works, creating a workspace is refused      | `BETTER_AUTH_URL` is not the address in the browser (step 8).                                  |
| A backup fails with a checksum or signature error   | R2 and the backup tool disagree on a setting. Save the error text and raise it as a bug; this has not been run against R2. |
| `ErrImageNeverPull`                                 | The image is not in k3s. Repeat step 5.                                                       |
