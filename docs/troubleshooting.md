# Troubleshooting a remote install

Problems met while setting up the factory on a Linux host with Docker, and how
to find and fix each one. Addresses below are documentation examples
(`192.0.2.0/24`); use your own.

## The dashboard does not open from another machine

Symptom: `curl http://<host-ip>:8787/health` from your workstation times out, but
the same command run on the host answers `200`, and SSH to the host works.

A timeout (not "connection refused") means a firewall drops the packets. Work
through these checks in order.

1. **Is the port published on the LAN address?** On the host, `ss -ltn | grep 8787`
   must show the LAN address, not `127.0.0.1`. If it shows loopback, set
   `FACTORY_BIND=<host-ip>` in `~/software-factory/settings.env` (or run
   `deploy/remote-setup.sh --lan`) and `deploy/compose-live.sh up -d`. Use the
   host's own address, not `0.0.0.0`.
2. **Are both machines on the same network?** `ip route get <host-ip>` on the
   workstation must go out through the LAN interface, not a VPN.
3. **Is something dropping the packets?** On the host, watch the kernel log while
   you run the `curl` from the workstation (needs `sudo` or the `adm` group):
   `journalctl -k -f | grep 8787`. A line starting `[UFW BLOCK] IN=<nic> OUT=`
   with an empty `OUT` is ufw's input chain. No line at all, with the `curl`
   still timing out, means the drop is silent, which points at `DOCKER-USER`
   (step 4). ufw logs at most 3 lines a minute, so absence of a line is not
   proof by itself.
4. **Read the real rules** (needs root): `sudo iptables-save -c`. Look at the
   counters in square brackets, `[packets:bytes]`, for the rule that grows
   when you retry. Check `DOCKER-USER` first. Hardened hosts often have
   `-A DOCKER-USER -i <nic> -m conntrack --ctstate NEW -j DROP`, which drops
   every new connection from the LAN to any container. In the packet order
   `FORWARD` runs `DOCKER-USER` first, then Docker's own accept rules, then
   ufw's forward rules, so ufw rules never get a chance and Docker's accept for
   the published port is never reached.
5. **Fix it.** Run `deploy/server-setup.sh --lan` on the host. It adds an ACCEPT
   rule for exactly this port, address and network at the top of `DOCKER-USER`,
   as a small systemd unit that is reapplied whenever Docker starts, and, when
   ufw is active, the two matching ufw rules (`ufw allow` and `ufw route allow`).
   `--dry-run` shows what it would do and `--remove-lan` undoes it.
6. **Test from the other machine.** Testing from the host proves nothing, since
   local traffic skips `FORWARD`.

Why not just `ufw allow 8787`? Docker publishes ports with its own `iptables`
rules and the traffic goes through `FORWARD`, not `INPUT`. ufw's `allow` writes
an `INPUT` rule, and `ufw route allow` a `FORWARD` rule, and any `DOCKER-USER`
rule is evaluated before both.

Why a rule on the original destination instead of the container address? The
rule uses `-m conntrack --ctorigdst <host-ip> --ctorigdstport 8787`, which
matches the address and port the client typed. The container's internal address
changes whenever the container is recreated, and a rule on it would silently
stop matching.

## A rerun of `remote-setup.sh` changed the model

Fixed. The model, its URL and the bind address live in
`~/software-factory/settings.env` as `FACTORY_MODEL`, `FACTORY_MODEL_URL` and
`FACTORY_BIND`. A rerun writes only the settings whose options you pass and
keeps the rest. Defaults apply on the first run only. To change one without the
script, edit the line and run `deploy/compose-live.sh up -d`.

The generated `projects.json` refers to the model as `${FACTORY_MODEL}`. If Koda
exits at start with `Project config needs FACTORY_MODEL to be set`, the line is
missing from `settings.env`, or the container was started without that file.
Start the stack with `deploy/compose-live.sh`, which passes the file to both the
container and Compose.

## Compose ignores `FACTORY_BIND`

`FACTORY_BIND` is read by Compose itself, not only by the container, so it must
come from an env file Compose is given. `deploy/compose-live.sh` passes
`settings.env` with `--env-file`. A plain `docker compose up` from the app
folder does not, and falls back to `127.0.0.1`.

## The model endpoint answers with an HTTP error

Free model IDs may only work from the provider's own app. Use a paid model ID
through `FACTORY_MODEL`. A run that was in progress stops when the model changes
("Project settings changed during run"). Clear it and queue the issue again:
`deploy/compose-live.sh exec -T koda rm -rf state/<project>/<KEY>`.

## The first run fails with HTTP 403 on the issue

Symptom: the run stops at the plan or implement stage and the dashboard shows
`POST /repos/<owner>/<repo>/issues/1/assignees HTTP 403 (Resource not
accessible by personal access token; the token needs issues=write)`.

A fine-grained token only covers the repositories chosen when it was created.
Reading a public repository works with any token, so `remote-setup.sh` and the
repository page can look fine while every write is refused. Edit the token at
https://github.com/settings/personal-access-tokens, add the sandbox repository
and give it Contents, Issues and Pull requests: Read and write. The new
permissions apply at once, with no new token string. Then retry the run from
the dashboard. `remote-setup.sh` checks this and prints a warning.

## A reinstall still shows the old runs

The run state lives in the Docker volume `app_runs` (Compose names it after the
`app` folder), not in `~/software-factory/state`. Replacing or moving the
`software-factory` folder keeps the volume, so queueing an issue that already
ran answers `{"accepted":false}` and the dashboard lists the old run. To start
clean, stop the stack, keep a copy if you want one, and remove the volume:

```sh
~/software-factory/app/deploy/compose-live.sh down
docker run --rm -v app_runs:/v -v "$PWD":/b alpine tar -C /v -cf /b/app_runs.tar .
docker volume rm app_runs
~/software-factory/app/deploy/compose-live.sh up -d
```

## The sandbox repository is empty

A repository created on GitHub with no files has no `main` branch, so the
clone in the implement stage fails. `remote-setup.sh` offers to push
`examples/counter` to it. By hand, push the contents of `examples/counter` to
`main`.

## `docker compose up --build` fails with "parent snapshot ... does not exist"

Seen when rebuilding an image that already exists, on a host whose Docker uses
the containerd image store: `failed to prepare extraction snapshot ... parent
snapshot sha256:... does not exist: not found`. It is a Docker cache problem,
not a Koda one. Run the same `compose-live.sh up -d --build` again; the second
build succeeds.

## Checking what is exposed

- Published ports: `docker ps --format '{{.Names}} {{.Ports}}'`. Expect the LAN
  address, never `0.0.0.0`.
- The dashboard needs its token for everything but the page itself and
  `/health`: `curl -s -o /dev/null -w '%{http_code}\n' http://<host-ip>:8787/runs`
  must print `401`.
- The dashboard is plain HTTP. On a LAN, the token can be read by anyone who can
  watch the traffic. Prefer the SSH tunnel (`--loopback`) on shared networks.
- Never paste the contents of `settings.env` in chats, issues or logs. Print only
  the names: `sed 's/=.*/=<hidden>/' settings.env`.
