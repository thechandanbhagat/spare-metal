# SpareMetal

SpareMetal deploys Node.js apps on a spare Android phone. A repository-scoped DroidRunner job tests a commit, then an authenticated Termux controller independently fetches that SHA, checks it through Nginx and keeps the previous healthy release for rollback. The same controller also runs with a local Git source on Linux.

## How a release works

1. **Submit the commit.** A local client or the phone workflow sends the tested SHA and a delivery ID to the controller over loopback.
2. **Start a candidate.** The controller fetches that SHA, installs its locked dependencies and starts the app on an unused loopback port. The app runs independently of the client.
3. **Switch traffic.** The controller checks the candidate, reloads Nginx and verifies the SHA through the same URL users visit. If the candidate fails to start, the previous release keeps serving requests.
4. **Record the outcome.** SQLite stores the commit and deployment result. A local rollback command can restore the previous healthy release.

## First milestone

On Linux with Node.js 22.13 or later, npm, Git and Nginx available, run the following from the project root.

```sh
npm ci
npm run test:integration
```

The integration suite creates a temporary Git repository, starts a dedicated Nginx instance and launches real Node.js processes. During the failure test it observes both processes at once. Commit A answers with HTTP 200 while B's health endpoint answers with HTTP 503.

Observed on Ubuntu 22.04 under WSL2 with Node.js 22.18.0 and Nginx 1.18.0. The fixture chooses new ports and commits on each run.

| Observation | Result |
| --- | --- |
| Before B, `GET http://127.0.0.1:40377/api/version` | HTTP 200, A `1a36bbaf9808325717346d47680d220fc0d7b604` |
| Deployment `4ee381ba-7dd7-4dce-8dee-8445c89630ba` | B `7c4caddc2f75b29627575980cff8c2baf2c65ee2`, `failed`, `Candidate health check failed: HTTP 503` |
| After B, same Nginx URL | HTTP 200, A `1a36bbaf9808325717346d47680d220fc0d7b604` |

The suite also verifies a healthy update, a candidate that exits before listening, duplicate and stale deliveries, rollback with persistent data, and recovery after the controller is killed during a switch. Both integration tests passed in 28 seconds. All 23 unit tests passed with `npm test`, and `npm run build` successfully checked the JavaScript modules and runtime dependencies.

## Second milestone

The phone workflow is in `.github/workflows/sparemetal.yml`. Its phone job is disabled in public repositories. In a private repository, a manual run on `main` checks authenticated connectivity, and a push to `main` tests the triggering commit and waits for its deployment result. The Termux controller, Nginx and two application slots run under runit. The phone's browser can open `http://127.0.0.1:7070/` to see the last verified release, LAN address and recent deployment history.

On an ARM64 handset with Android 9 or later, install Termux and DroidRunner. Use a private repository containing the workflow, CI helper and app. From a trusted checkout in Termux, install the prerequisites and initialize the private registry with the repository name and the phone's Wi-Fi address.

```sh
pkg install nodejs-lts npm git nginx openssh termux-services
node termux/setup.js init OWNER/REPO http://PHONE_WIFI_IP:8080
```

Register the generated public deploy key on that repository with read-only access. Keep the private half in Termux. Use the generated controller token as the Actions repository secret `SPAREMETAL_TOKEN`. Register DroidRunner for that repository, then set the repository variable `SPAREMETAL_RUNNER_LABEL` to a label you confirmed for the phone. The sample defaults to app ID `sample` and management port 7070.

```sh
node termux/setup.js preflight
node termux/setup.js install
node termux/setup.js status
```

On 30 November 2026, a realme handset deployed a test application. A second device loaded the homepage and its assets over Wi-Fi with the phone locked and verified the deployed commit through the health and version endpoints.
