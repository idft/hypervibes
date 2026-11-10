---
slug: /installation
---

# Installation

HyperVibes runs from the published npm package, a container image, or source.

## NPX

NPX is the quickest way to run HyperVibes on your own computer. Install
Node.js 22.23.3 or newer, then run:

```sh
npx hypervibes
```

Open [http://localhost:3003](http://localhost:3003). The first start creates
private secrets in your per-user `config.json`. Back up that file with your
database. Keep existing encryption keys when upgrading.

To install it once instead, run `npm install -g hypervibes` and start it
with `hypervibes`.

For access from a phone or another computer, use
[Tailscale private HTTPS](#remote-access-with-tailscale-preferred).

Continue with [Quick start](QuickStart.md) after opening the app.

## From source

Install Node.js 22.23.3 or newer and pnpm. In the source checkout, run:

```sh
pnpm install
pnpm start
```

Keep development dependencies installed: startup builds fresh production assets.

## Containers

The Linux AMD64 and ARM64 image is available at
`ghcr.io/idft/hypervibes:0.4.0`. Earlier images use the legacy application and
are not interchangeable with this setup.

Use `compose.yaml` from this repository:

```sh
docker compose up -d
```

Open [http://localhost:3003](http://localhost:3003). The example exposes only the host loopback address.
For remote access, use [Tailscale Serve](#remote-access-with-tailscale-preferred)
on the host and set `APP_ORIGIN` in the container environment. Keep the published
host port bound to loopback. The app must still listen on `0.0.0.0` inside the
container; this does not expose the host port publicly.

The named volume holds both the SQLite database and generated secrets:

- Database: `/var/lib/hypervibes/data/hypervibes/hypervibes.sqlite`
- Secrets: `/var/lib/hypervibes/config/hypervibes/config.json`

Back up the complete volume with the app stopped. Keep it when replacing the
container; never use `docker compose down -v` unless you intend to delete all
app data and secrets. Losing the encryption key prevents recovery of saved
credentials. Restore the original secrets with an existing database, not newly
generated replacements. Bind mounts must be writable by container UID/GID 1000.
The `/tmp` cache is disposable. Shutdown waits for running agent work; the
example allows 31 minutes before the container runtime forces termination.

To upgrade, back up the volume, update the image version in `compose.yaml`, and
run `docker compose pull && docker compose up -d`.

## Remote access with Tailscale (preferred)

Tailscale Serve provides private HTTPS access from your phone or another computer,
with automatic certificates. This also meets the HTTPS requirement of browser
wallets. No public ports, custom domain, or separate reverse proxy are needed.

1. [Install Tailscale](https://tailscale.com/download) on the HyperVibes host
   and each device you will use, including your phone. Connect them to the same
   tailnet. On a headless Linux host, run `sudo tailscale up` and follow its
   sign-in link.
2. On the host, enable the private HTTPS proxy:

   ```sh
   sudo tailscale serve --bg --https=443 http://127.0.0.1:3003
   ```

   Follow the approval link if prompted. Enable MagicDNS and HTTPS certificates
   in the tailnet settings if required. **Use Serve, not Funnel:** Funnel allows
   access from the public internet. Certificate issuance makes the host's
   `*.ts.net` name publicly visible in certificate-transparency logs, but does
   not make the app public.
3. Copy the HTTPS address printed by Serve. Set these HyperVibes environment
   variables, replacing the example with that exact address:

   ```dotenv
   APP_HOST=127.0.0.1
   APP_ORIGIN=https://your-host.your-tailnet.ts.net
   APP_ALLOW_INSECURE_HTTP=false
   ```

   Use the app's `.env` file or service environment. For containers, keep
   `APP_HOST=0.0.0.0` inside the container and publish port `3003` only on host
   loopback, as in the example Compose file.
4. Restart HyperVibes (recreate the container if its environment changed).
   Connect Tailscale on your phone or computer and open the exact HTTPS address.
   Check that the login page and wallet connection work.

Access follows your tailnet's access rules. Do not forward public ports or enable
Funnel. `tailscale serve status` shows the proxy configuration; `--bg` keeps it
configured across host restarts while Tailscale is running. Keep the host's
Tailscale service enabled and its device authorization valid.

On Android, Tailscale normally replaces any other active VPN connection.

## Desktop app

Desktop builds are planned for:

- macOS
- Windows
- Linux

Downloads and installation steps are not available.

## Server hosting

A Raspberry Pi or a virtual private server may be useful if you want agents
to run while your personal computer is off. Server installation steps and
Raspberry Pi hardware compatibility checks are still to do.

For any always-on installation:

- Keep the host running and connected to the internet for scheduled work and Telegram.
- Keep access private. Do not expose the app directly to the public internet.
- Back up your app data and encryption secrets together. Both are needed to recover stored credentials.
- Protect the host as you would a device with access to your trading account.

Public release downloads will be linked when available.
