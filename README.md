# SpareMetal

SpareMetal turns a spare Android phone into a GitHub Actions runner and a host for one Node.js application. Push to `main` in your private app repository and the phone tests the commit, builds it if needed, and serves it over Wi-Fi. Future releases use the same site address. A named Cloudflare Tunnel can give the site a public HTTPS address.

**DroidRunner** runs the CI job. **Termux** runs the SpareMetal controller, Nginx, and the app after that job ends. The **dashboard** is a web page you open in the phone’s browser.

[Set up the phone](#2-install-the-phone-tools) · [Deploy the sample](#5-deploy-and-verify-the-sample) · [Use your own app](#use-your-own-nodejs-app) · [Add a public hostname](#optional-public-hostname) · [Troubleshooting](#troubleshooting)

## 1. Prepare a private app repository

For the quickest first deployment, use the included [sample app](sample-app/). In [GitHub Importer](https://github.com/new/import), enter `https://github.com/thechandanbhagat/spare-metal.git` as the source, choose your account, name the new repository `sparemetal-demo`, and select **Private**. Check that its default branch is `main` and that it contains `sample-app/package-lock.json` and [.github/workflows/sparemetal.yml](.github/workflows/sparemetal.yml). You’ll enter **your** private repository name on the phone. If you already have an app, follow [the app requirements below](#use-your-own-nodejs-app) before the first deploy.

You’ll need an **ARM64 Android phone running Android 9 or later**, Wi-Fi, and admin access to the target repository to add a deploy key, an Actions secret, and a runner. Allow space for the runner, dependencies and two releases. The controller’s preflight requires at least 512 MiB free by default. Use code you trust to run under your Termux account.

## 2. Install the phone tools

Install [Termux from F-Droid](https://f-droid.org/packages/com.termux/) and [DroidRunner from its official releases](https://github.com/m96-chan/DroidRunner/releases). On the phone, open **Termux** and paste this block.

```sh
pkg update
pkg install 'libc++' openssl nodejs-lts npm git openssh nginx termux-services
```

Open a **new Termux session** so the services login hook runs. Then clone the controller source into Termux’s private home.

```sh
cd "$HOME"
git clone https://github.com/thechandanbhagat/spare-metal.git
cd "$HOME/spare-metal"
node --version
```

Find the phone’s **IPv4 address** in Android’s Wi-Fi network details. In the next block, replace `YOUR-ACCOUNT/sparemetal-demo` with your private repository and `192.168.1.42` with the phone’s address.

```sh
repository='YOUR-ACCOUNT/sparemetal-demo'
phone_ip='192.168.1.42'
export SPAREMETAL_HOME="$HOME/.local/share/sparemetal"
node termux/setup.js init "$repository" "http://$phone_ip:8080"
```

`init` creates `registry.json`, a repository SSH key pair, and `controller.env` under `$SPAREMETAL_HOME`. The source checkout is in `~/spare-metal`. The installed controller will live in `~/.local/share/sparemetal/controller`. Keep the generated files in Termux’s private home. [Termux services](https://github.com/termux/termux-services)

## 3. Connect GitHub and DroidRunner

Make these settings in **your private app repository**.

| Setting | Where to set it | What to enter |
| --- | --- | --- |
| Read-only deploy key | **Settings → Deploy keys → Add deploy key** | In Termux, run `cat "$SPAREMETAL_HOME/deploy-key.pub"`. Paste the whole public line. Leave **Allow write access** unchecked. The controller uses it to fetch the tested commit. |
| Repository secret `SPAREMETAL_TOKEN` | **Settings → Secrets and variables → Actions → Secrets** | Use the generated value from `controller.env`. The CI job uses this secret to authenticate to the local controller. The command below lets you transfer it without copying it. |
| Repository variable `SPAREMETAL_RUNNER_LABEL` | **Settings → Secrets and variables → Actions → Variables** | Enter the exact label assigned to this phone in the next step. |

**Register the runner.** Open DroidRunner, complete its runtime setup, sign in to GitHub, choose **repository** scope, select your private app repository, and start the runner. In **GitHub → repository Settings → Actions → Runners**, open the phone’s entry and confirm it is **Online** or **Idle**. Assign it a unique label such as `sparemetal-phone` and use that value for `SPAREMETAL_RUNNER_LABEL`. The workflow requests both `self-hosted` and your chosen label. [DroidRunner setup](https://github.com/m96-chan/DroidRunner) · [GitHub runner labels](https://docs.github.com/en/actions/how-tos/manage-runners/self-hosted-runners/apply-labels)

**Set the secret.** If you prefer to avoid copying a token on the phone, run this in the same Termux session and sign in to GitHub CLI with an account that manages the private repository.

```sh
pkg install gh
gh auth login
cut -d= -f2- "$SPAREMETAL_HOME/controller.env" | gh secret set SPAREMETAL_TOKEN --repo "$repository"
```

Alternatively, run `cut -d= -f2- "$SPAREMETAL_HOME/controller.env"` privately in Termux and paste its output into the repository secret field. Keep the private SSH key, the token, and any tunnel owner key out of commits, screenshots, and workflow logs. [GitHub deploy keys](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/managing-deploy-keys)

## 4. Start the controller

In **Termux**, run the following from the **source checkout**. For the sample, the generated registry already has the right settings. For your own app, [adjust the registry first](#use-your-own-nodejs-app).

```sh
cd "$HOME/spare-metal"
node termux/setup.js preflight
node termux/setup.js install
node termux/setup.js status
```

Preflight checks the Android runtime, Node LTS and SQLite, tools, private storage, and four ports. Installation installs the controller’s dependencies and starts the supervised services. Look for **`Controller ready on 127.0.0.1:7070`**.

| Open this | From where | What you should see |
| --- | --- | --- |
| `http://127.0.0.1:7070/` | Browser **on the phone** | SpareMetal dashboard with release history and tunnel controls. |
| `http://127.0.0.1:7070/healthz` | On the phone | Controller health with `"status":"ok"`. |
| `http://192.168.1.42:8080/healthz` | A device on the **same Wi-Fi** using the phone’s IP | HTTP 503 until the first release goes live. After deployment, the sample returns its commit SHA. |

Ports `7101` and `7102` are the two internal application slots. Nginx serves the LAN on `8080`, while the controller listens on loopback on `7070`.

## 5. Deploy and verify the sample

1. **Test the connection.** In the private repo, open **Actions → SpareMetal phone CI → Run workflow**, select `main`, and run it. Enable Actions for the repo if prompted. Look for **`Authenticated controller connection for sample`**. A manual run checks credentials and runner connectivity. It leaves deployment history unchanged.
2. **Trigger a deployment.** Make a small commit to your private `main`. For the sample, you can edit the private copy’s README in GitHub and commit the change or merge it through a PR. A push triggers the workflow. In the job log, look for **`Active deployment … at <commit SHA>`**.
3. **Verify the release over Wi-Fi.** On a second device, open `http://192.168.1.42:8080/api/version`, substituting the phone’s IP. The sample returns JSON containing `sha` and `instanceId`. Compare `sha` with the pushed commit and the dashboard’s **Last verified release**. The sample is an API; `/api/version` and `/healthz` are its two routes.
4. **Check screen-locked hosting.** Leave the handset on Wi-Fi, lock its screen, and refresh the version URL from the second device. The same SHA should answer. A real Android 14 handset served a deployed site, its stylesheet, and an image during this check while USB-powered.

On each push, DroidRunner runs `npm ci` and `npm test` in the target app directory. The controller fetches that exact commit into a separate checkout, starts it on the spare port, checks its health, switches Nginx, and checks the SHA again through the site listener. A test failure ends the job before a deployment is submitted. An unhealthy candidate that fails its first check leaves the previous release serving.

## Use your own Node.js app

In the **private app repo**, include the [workflow](.github/workflows/sparemetal.yml), [CI helper](scripts/ci.js), and [error helper](src/utils/errors.js) at those same paths. The CI helper imports the error helper. They use ES modules. For an existing CommonJS project, you can give the two helpers `.mjs` extensions and update the import and workflow commands accordingly.

The application directory needs a committed `package.json`, `package-lock.json`, a working `npm test`, and a JavaScript entry point that Node can launch directly. The controller provides `HOST`, `PORT`, `RELEASE_SHA`, and a persistent `DATA_DIR`. Bind to the assigned host and port. Make `GET /healthz` return HTTP 200 and the deployed SHA when the app is ready. For Express, the essential contract looks like this. [Complete sample](sample-app/src/index.js)

```js
app.get('/healthz', (req, res) => {
  res.json({ status: 'ok', sha: process.env.RELEASE_SHA });
});

app.listen(Number(process.env.PORT), process.env.HOST);
```

In **Termux**, edit `~/.local/share/sparemetal/registry.json` after `init` and before `install`. To edit it on the phone, run `pkg install nano`, then `nano "$SPAREMETAL_HOME/registry.json"`. Save with **Ctrl+O → Enter** and exit with **Ctrl+X**. Keep the generated paths and SSH settings. The GitHub variables in the last column are **repository Actions variables**.

| Registry field | Sample default | Example for an app at the repo root | Matching Actions variable |
| --- | --- | --- | --- |
| `id` | `sample` | `my-site` | `SPAREMETAL_APP_ID` |
| `appDir` | `sample-app` | `.` | `SPAREMETAL_APP_DIR` |
| `entry` | `src/index.js` | `dist/server.js` if that is your built server, relative to `appDir` | — |
| `build` | `false` | `true` to run `npm run build` before launch | — |
| `controllerPort` | `7070` | `7070` | `SPAREMETAL_CONTROLLER_PORT` if changed |

For a static frontend, supply a Node entry point that serves the built files and the health endpoint. Store durable app files under `DATA_DIR` so that replacing a release preserves them. For custom apps, verify the deployed SHA via `/healthz`. The sample also supplies `/api/version`.

## Optional public hostname

Start with a working LAN deployment and a domain you manage in Cloudflare. In **Termux**, run these commands from the **installed controller**. Replace `example.com` with your domain.

```sh
cd "$HOME/.local/share/sparemetal/controller"
pkg install cloudflared
cloudflared tunnel login
node termux/setup.js tunnel-setup example.com
node termux/setup.js tunnel-key
```

During login, authorize the domain in the browser. Open the phone dashboard, enter a subdomain such as `demo` and the **tunnel owner key** printed by the last command, then tap **Create and start**. Open `https://demo.example.com` from a different network to verify it. The public hostname points to the tunnel, so it can keep the same name when the handset reconnects from a different IP. Only the site is exposed. **Manage connection → Stop** disconnects the public route and keeps its name for reuse. [Cloudflare Tunnel setup](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/local-management/create-local-tunnel/)

## Everyday commands

Run `cd "$HOME/.local/share/sparemetal/controller"` in Termux first.

| Task | Command |
| --- | --- |
| Inspect managed services | `node termux/setup.js status` |
| Start the controller and site | `node termux/setup.js start` |
| Restore the previous healthy release after two successful deployments | `node termux/setup.js rollback` |
| Stop the site, controller and connector | `node termux/setup.js stop` |
| Follow the controller log | `tail -f "$HOME/.local/share/sparemetal/logs/controller/current"` |

After a phone reboot or Android stopping Termux, reopen Termux, check `status`, and run `start` if needed. Check DroidRunner separately for **Online**. To update the controller, pull the desired version in `~/spare-metal` and rerun `node termux/setup.js install` **from that source checkout**.

## Troubleshooting

| Symptom | First check |
| --- | --- |
| Job stays queued or is skipped | Confirm the repo is private, the selected branch is `main`, and the runner is online with both requested labels. |
| Manual check gets HTTP 401 or 404 | For 401, check the secret contains only the token value. For 404, match `SPAREMETAL_APP_ID` to the registry’s `id`. Confirm the management port on both sides. |
| CI passes but the controller cannot fetch the app | Open the private repo’s **Deploy keys** and confirm it has this phone’s `deploy-key.pub`. DroidRunner and the controller fetch code independently. |
| Dashboard works but the site returns 503 | A manual run alone leaves the site empty. Check the most recent **push** job and open the dashboard’s deployment details. Verify the configured entry point and the app’s `/healthz` response. |
| The site stopped opening after switching Wi-Fi | Use the phone’s current IPv4 address from the new LAN. If the dashboard link is stale, update `publicUrl` in the registry. Apply the change during a planned stop/start and restart any public tunnel you want running. A DHCP reservation can keep the address stable on your home network. |

## Test SpareMetal on Linux

From a clone of this repository on Linux or WSL, use Node.js 22.13+ with `node:sqlite`, npm, Git, OpenSSH, Nginx, and runit (`runsvdir`, `sv`, `svlogd`, and `chpst` on `PATH` for the supervision tests). The integration suite creates temporary repositories and launches real Node.js and Nginx processes. It runs independently of the phone and GitHub account.

```sh
npm ci
npm --prefix sample-app ci
npm --prefix sample-app test
npm test
npm run test:integration
npm run build
```
