<div align="center" width="100%">
    <img src="./frontend/public/icon.svg" width="128" alt="" />
</div>

# Dockge

A fancy, easy-to-use and reactive self-hosted docker compose.yaml stack-oriented manager.

[![GitHub Repo stars](https://img.shields.io/github/stars/louislam/dockge?logo=github&style=flat)](https://github.com/louislam/dockge) [![Docker Pulls](https://img.shields.io/docker/pulls/louislam/dockge?logo=docker)](https://hub.docker.com/r/louislam/dockge/tags) [![Docker Image Version (latest semver)](https://img.shields.io/docker/v/louislam/dockge/latest?label=docker%20image%20ver.)](https://hub.docker.com/r/louislam/dockge/tags) [![GitHub last commit (branch)](https://img.shields.io/github/last-commit/louislam/dockge/master?logo=github)](https://github.com/louislam/dockge/commits/master/)


View Video: https://youtu.be/AWAlOQeNpgU?t=48

## + Fork Features

This is a fork of [louislam/dockge](https://github.com/louislam/dockge) (via [Dracrius/dockge](https://github.com/Dracrius/dockge) and [senpaiSubby/dockge](https://github.com/senpaiSubby/dockge)), kept up to date with upstream. The image is published to `ghcr.io/facinorous-420/dockge` (see [How to Install](#-how-to-install)).

### Added in this fork

- Git-based stacks: if a service in a stack builds from a git repo inside the stack folder, the Update button becomes an Update dropdown:
	- **Update all**: git pull, rebuild, pull newer images for the other services, then restart once if running
	- **Update pull**: git pull and rebuild, then restart if running (other images are left alone)
	- **Update images**: pull newer images for the other services, then restart if running (locally built images are skipped)
	- Git pulls are fast-forward only and never hang waiting for a password prompt
- Host SSH keys can be mounted for private git repos (see [SSH keys for git pull](#ssh-keys-for-git-pull))
- Stacks with one-shot containers (init or migration jobs that exited with code 0) are shown as running instead of exited
- Custom app name and icon (Settings > Appearance), shown in the header, browser tab and favicon, including on the login page (originally by: @senpaiSubby)
- Optional deletion of stack files: deleting a stack only stops and removes its containers unless "Also delete all stack files" is ticked (originally by: @husa)
- Settings > About shows the git commit the image was built from next to the version
- Update checker with badges, and opt-in auto update for the containers you choose (see [Update checker and auto update](#update-checker-and-auto-update))
- Docker Compose pinned to v2 and plain progress output, so the progress terminal no longer freezes or floods
- Docker image published to GitHub Container Registry by GitHub Actions
- Database migration that adds the agent name column to databases created before agent friendly names existed

### Update checker and auto update

The update checker tells you when a stack has something newer to run. Auto update (optional, off by default) can then apply it for the containers you pick. The checker is read-only: it never changes a container. Both are added in this fork and are not in upstream Dockge.

The screenshots in this section come from a test harness that renders the real frontend with made-up demo data (fictional stacks, no live Dockge, no real hosts). The stack-page screenshots hide the compose.yaml editor column.

#### Update checker

- **How often:** every 6 hours by default. Change it in **Settings > Updates** ("Check for updates every": a number plus minutes, hours or days; minimum 5 minutes, maximum 30 days). It is stored in seconds (an older hours value is converted automatically) and re-read every minute, so no restart is needed.
- **Check now:** the button in **Settings > Updates** runs a check straight away. It shows progress ("Checking... 3/12") and, afterwards, "Last checked 5 min ago". Results are stored and survive a restart.
- **After an update:** the stack Update, the per-container Update button and auto update each re-check the stack at once, so its badges clear without a reload.
- **Why a badge:** hover a badge to see why it is there: the short local and registry digests (for an image) or the number of commits behind (for a git repo), and when it was checked.
- **Images:** for each container, Dockge compares the digest of the image it is running with the digest the registry currently serves for the same tag. It asks the registry directly over HTTPS (anonymous pull token, then a manifest request), so `docker buildx` is not needed for the check. This works with registries that follow the Docker Registry v2 API and allow anonymous pulls, such as Docker Hub, `ghcr.io`, `lscr.io` and `quay.io`. A request times out after 15 seconds.
- **What is not reported as an update:**
	- Rate limited (for example anonymous Docker Hub pulls), timeout, registry down, or a private image that needs a login: shown as "Update check unavailable" with the reason, and tried again at the next check. It is never treated as an update. Dockge does not use registry credentials yet, so private images stay in this state.
	- Image or tag not found, or an unexpected answer: shown as "Update check failed" with the reason.
	- Images built locally (no registry digest): shown as "Local build".
	- Images pinned by digest (`image: name@sha256:...`): skipped, since they cannot move.
- **Git stacks:** if a service builds from a git repo inside the stack folder, Dockge runs `git fetch` and counts how many commits the repo is behind its upstream. The services built from a repo that is behind are marked as having an update, but their own status stays "Local build".
- Only stacks in your stacks folder are checked, on this Dockge instance. Stacks on remote agents are checked by their own instance.

#### Where updates show

Badges always show, whatever the auto update settings are:

- **Stack list:** a small up-arrow icon to the left of the active / inactive / exited badge. Hover it for what is new.
- **Stack page:** an "Update available" badge next to the stack name.
- **Container card:** an "Update available" badge on each container that has a newer image, or that is built from a git repo that is behind.

<picture>
	<source media="(prefers-color-scheme: dark)" srcset="docs/images/stack-list-dark.png">
	<img src="docs/images/stack-list-light.png" width="250" alt="Stack list: an update icon on three stacks, and the active, exited and inactive badges">
</picture>

#### Container cards

Each service of a stack page is a card (the same layout for one container or many):

- **CPU ring:** CPU in percent of one core, so the number can go over 100 on a multi-core host (the ring itself stops at a full circle). Above 80 % the ring changes to a warning colour, above 95 % to a danger colour, both with a "!".
- **MEM:** memory in use (without the page cache), with a bar against the memory limit when the container has one.
- **R, W, up and down:** disk read, disk written, network sent and network received. These are totals since the container started, not rates.
- **Dashes** instead of numbers when the container is stopped or no recent sample has arrived.
- The numbers are live only while the stack page is open: Dockge polls about every 4 seconds and stops when you leave the page. The feed is read-only (it only reads Docker's stats; it never starts, stops or changes anything).
- **Image line:** the image and tag, or "Built from ./app" for a service that has a `build:` and no `image:`. A service with both shows the image with "built locally".
- **Buttons** are below the info: Bash, Restart and Stop while it runs (Start when stopped), the per-container **Update** button, and the **Auto** toggle (only while the global Auto update switch is on).

The **Update** button on a card is enabled only when that container has an update. It pulls the new image and recreates only that one service (`docker compose pull <service>`, then `docker compose up -d --no-deps <service>`), and the stack is re-checked afterwards. It does not touch other services and never uses `--remove-orphans`. A stopped service is pulled and recreated with `up --no-start`, so it stays stopped. For a service built from a git repo the button is disabled: use the stack's Update menu instead (see "Git-based stacks" above).

<picture>
	<source media="(prefers-color-scheme: dark)" srcset="docs/images/stack-containers-dark.png">
	<img src="docs/images/stack-containers-light.png" width="520" alt="Stack page with three container cards: CPU ring, memory, disk and network totals, an Update available badge, the Update button and the Auto toggle">
</picture>

A service that is built from a git repo shows "Built from ./app" and, on the stack page, an extra **Auto (git)** toggle next to the stack buttons:

<picture>
	<source media="(prefers-color-scheme: dark)" srcset="docs/images/stack-repo-built-dark.png">
	<img src="docs/images/stack-repo-built-light.png" width="690" alt="Stack page with a repo-built service: Built from ./app, the Auto (git) toggle and the line Auto updated 14:02">
</picture>

#### Auto update

Off by default. An image service needs **two** switches, and a service built from a git repo needs **three**. All of them must be on:

1. The global **Auto update** switch in **Settings > Updates**.
2. The container's own **Auto: On/Off** toggle on its stack page.
3. For a service built from a git repo only: the stack's **Auto (git): On/Off** toggle (it appears on git stacks, next to the stack buttons).

The **Auto (git)** toggle alone never rebuilds anything: it only allows the repo to be pulled for the services that also have their own toggle on. A git-built service with its own toggle on but **Auto (git)** off is skipped, and the stack page says why.

The toggles on the stack page only appear while the global switch is on. **Enable all** and **Disable all** in Settings > Updates set every container and git toggle at once (they also only appear while the global switch is on, and Enable all asks you to confirm). Turning the global switch off keeps your toggles but stops all updates; Disable all clears them.

<picture>
	<source media="(prefers-color-scheme: dark)" srcset="docs/images/settings-updates-dark.png">
	<img src="docs/images/settings-updates-light.png" width="720" alt="Settings > Updates: the Auto update switch, Enable all and Disable all, the check interval with its unit, and Check now">
</picture>

While a check runs, Check now shows a spinner and the progress:

<picture>
	<source media="(prefers-color-scheme: dark)" srcset="docs/images/settings-checking-dark.png">
	<img src="docs/images/settings-checking-light.png" width="720" alt="Settings > Updates while a check is running: Checking... 3/6">
</picture>

What it does after a check finds an update:

- Only containers whose own toggle is on are touched. Other containers in the stack, and the services they depend on, are left alone: for an image service it runs `docker compose pull <service>` and then `docker compose up -d --no-deps <service>`, never a bare `up` and never `--remove-orphans`.
- Only services that are running are redeployed. A service you stopped stays stopped. A stopped git-built service is still rebuilt, and the result says so ("rebuilt, container is stopped; start it to use the new build").
- A locally built image is never pulled. For a git-built service (global switch, the stack's **Auto (git)** toggle and the service's own toggle all on) Dockge runs `git pull --ff-only` in its repo, then `docker compose build <service>` and `docker compose up -d --no-deps <service>` for the flagged services only. The build is the same `docker compose build` the manual Update button runs, with no separate buildx check.
- A git update **refuses to run** (nothing is pulled or rebuilt) when the repo has uncommitted changes to tracked files, is on a detached HEAD, has no upstream branch (shown as a git rev-list error), or has diverged from its upstream (it only fast-forwards). The reason is shown on the stack page.
- The stack page shows the last result under the Containers heading: "Auto updated 14:02", "Auto update skipped: <reason>" or, in red, "Auto update failed: <reason>". If a build fails, the status line shows the last lines of the build output (progress noise removed, passwords and tokens masked). At most the last 200 stacks are remembered, and the message is shortened to 400 characters.
- Every command has a hard time limit: git 2 minutes, `compose pull` and `up` 10 minutes, `compose build` 30 minutes. A command that hangs (for example a git server waiting for credentials) is stopped, along with everything it started, and the stack shows "Auto update failed: git pull timed out after 2 min". Git never prompts for a password or key.
- If the lookup failed or is unknown, nothing is redeployed.
- If the stack is busy with an action started from the UI, the stack is skipped until the next check.
- Every auto update, skip and failure is written to the Dockge log under `auto-update` (for example with `docker logs` on the Dockge container), with the stack, the services and the reason.

<picture>
	<source media="(prefers-color-scheme: dark)" srcset="docs/images/stack-single-failed-dark.png">
	<img src="docs/images/stack-single-failed-light.png" width="520" alt="A one-container stack with the full button set and a red line: Auto update failed">
</picture>

Known limits: a git repo shared by several stacks shows its "behind" badge on each of them; a build context that is a symlink out of the stack folder is built as is; and git hooks in the repo run during `git pull`. Only enable auto update for repos you trust.

#### Try it safely

1. Leave the global switch off and look at the badges for a few checks. Use **Check now** to see them straight away.
2. Turn the global **Auto update** switch on. Nothing happens yet: all toggles start off.
3. Pick one low-stakes container (something you can lose for a minute and that is easy to roll back), and turn on its **Auto** toggle on the stack page.
4. Watch the Dockge log after the next check, or after **Check now**, and confirm that only that container was updated.
5. Add more containers one at a time. Use **Enable all** only when you really want everything updated unattended.

### From the Dracrius fork

These have since been merged upstream as well; the changes listed under them are still specific to this fork.

- Builds frontend during docker build (#634 originally by:@Jamie- edited to use npm instead)
- Agent friendly names (#414 by: @lohrbini)
	- Bug fixes and changes by me:
		- Renamed the "Current" Agent from "Controller" back to the original name
		- Removed edit button from "Current" agent (You can't rename the current agent so having the edit button caused multiple bugs)
		- Removed empty brackets from stacks hosted by the "Current" agent
- Improved stack list UI when using multiple agents (#800 by: @maca134)
	- Bug fixes and changes by me:
		- Adjusted to display names not just url's
		- Reverted removal of the endpoint sub title in the stack list (Nice when the group title is scrolled off screen)
- Replaced editor with Codemirror solving a few bugs caused  by Prism (#786 by:@andersmmg)
	- Changes by me:
		- Swapped back to louislam/dockge in package.json
- Removed logging of terminal buffer to console (#582 by:@black-dragon74)
- Individual container controls (#649 by:@mizady)
	- Bug fixes and changes by me:
		- Switched to a button group and matched existing UI style (no more eye searing stop and restart buttons)
		- Fixed message output to include a space after Service
		- Added Processing prop and Start,Stop,Restart events
		- Hide container controls if there is only one container in a stack (to avoid redundant UI)
		- Hide Bash button if a container is not running

## ⭐ Base Features

- 🧑‍💼 Manage your `compose.yaml` files
  - Create/Edit/Start/Stop/Restart/Delete
  - Update Docker Images
  - Start/Stop/Restart individual containers
- 📊 CPU and memory usage per container on the stack page
- 🌐 Global `.env` file (Settings > Global .env) applied to every stack
- ⌨️ Interactive Editor for `compose.yaml`
- 🦦 Interactive Web Terminal, with copy/paste and cursor keys
- 🎨 Light, dark and auto themes
- 🕷️ (1.4.0 🆕) Multiple agents support - You can manage multiple stacks from different Docker hosts in one single interface
- 🏪 Convert `docker run ...` commands into `compose.yaml`
- 📙 File based structure - Dockge won't kidnap your compose files, they are stored on your drive as usual. You can interact with them using normal `docker compose` commands


- 🚄 Reactive - Everything is just responsive. Progress (Pull/Up/Down) and terminal output are in real-time
- 🐣 Easy-to-use & fancy UI - If you love Uptime Kuma's UI/UX, you will love this one too


## 🔧 How to Install

> [!IMPORTANT]
> The fork features above are only in this fork's image. In your `compose.yaml`, use `image: ghcr.io/facinorous-420/dockge:latest` instead of `louislam/dockge:1` (the downloaded and generated files below use the upstream image, so change that line after downloading).

Requirements:
- [Docker](https://docs.docker.com/engine/install/) 20+ / Podman
- (Podman only) podman-docker (Debian: `apt install podman-docker`)
- OS:
  - Major Linux distros that can run Docker/Podman such as:
     - ✅ Ubuntu
     - ✅ Debian (Bullseye or newer)
     - ✅ Raspbian (Bullseye or newer)
     - ✅ CentOS
     - ✅ Fedora
     - ✅ ArchLinux
  - ❌ Debian/Raspbian Buster or lower is not supported
  - ❌ Windows (Will be supported later)
- Arch: armv7, arm64, amd64 (a.k.a x86_64)

### Basic

- Default Stacks Directory: `/opt/stacks`
- Default Port: 5001

```
# Create directories that store your stacks and stores Dockge's stack
mkdir -p /opt/stacks /opt/dockge
cd /opt/dockge

# Download the compose.yaml
curl https://raw.githubusercontent.com/louislam/dockge/master/compose.yaml --output compose.yaml

# Start the server
docker compose up -d

# If you are using docker-compose V1 or Podman
# docker-compose up -d
```

Dockge is now running on http://localhost:5001

### Advanced

If you want to store your stacks in another directory, you can generate your compose.yaml file by using the following URL with custom query strings.

```
# Download your compose.yaml
curl "https://dockge.kuma.pet/compose.yaml?port=5001&stacksPath=/opt/stacks" --output compose.yaml
```

- port=`5001`
- stacksPath=`/opt/stacks`

Also, once compose is generated/downloaded, add the `PUID` and `PGID` section below to your compose `environment:` section to set stack ownership, otherwise default is `root`

```
      # Both PUID and PGID must be set for it to do anything
      - PUID=1000 # Set the stack file/dir ownership to this user
      - PGID=1000 # Set the stack file/dir ownership to this group
```

Interactive compose.yaml generator is available on: 
https://dockge.kuma.pet

### -OR-
Copy and paste your compose from the following:

If you want to store your stacks in another directory, you can change the `DOCKGE_STACKS_DIR` environment variable and volumes.

compose:
```
services:
  dockge:
    image: ghcr.io/facinorous-420/dockge:latest
    restart: unless-stopped
    ports:
      # Host Port:Container Port
      - 5001:5001
    volumes:
      - /var/run/docker.sock:/var/run/docker.sock
      - ./data:/app/data
        
      # If you want to use private registries, you need to share the auth file with Dockge:
      # - /root/.docker/:/root/.docker

      # If your git-based stacks pull from private repos over SSH, share your SSH keys (read-only):
      # - /home/<user>/.ssh:/root/.ssh-host:ro

      # Stacks Directory
      # Your stacks directory in the host (The paths inside container must be the same as the host)
      # ⚠️ If you did it wrong, your data could end up be written into a wrong path.
      # ✔️ CORRECT EXAMPLE: - /my-stacks:/my-stacks (Both paths match)
      # ❌ WRONG EXAMPLE: - /docker:/my-stacks (Both paths do not match)
      - /opt/stacks:/opt/stacks
    environment:
      # Tell Dockge where your stacks directory is
      - DOCKGE_STACKS_DIR=/opt/stacks
      # Both PUID and PGID must be set for it to do anything
      - PUID=1000 # Set the stack file/dir ownership to this user
      - PGID=1000 # Set the stack file/dir ownership to this group
```

### SSH keys for git pull

The Update dropdown on git-based stacks runs `git pull` inside the container. For private repos over SSH, mount the host user's `~/.ssh` folder read-only at `/root/.ssh-host` (see the commented line in the compose above). On startup Dockge copies the keys and `config`/`known_hosts` into `/root/.ssh` owned by root with strict permissions, because ssh refuses keys or a config owned by another user (e.g. a TrueNAS admin user's home folder).

Git and ssh never wait for a prompt: a repo that needs a password or a key you haven't mounted fails with an error in the terminal instead of hanging. A host seen for the first time is added to `known_hosts` automatically; a host whose key has changed is rejected.

## How to Update

```bash
cd /opt/dockge
docker compose pull && docker compose up -d
```

## Screenshots

Screenshots of this fork's UI are in [Update checker and auto update](#update-checker-and-auto-update).

## Motivations

- I have been using Portainer for some time, but for the stack management, I am sometimes not satisfied with it. For example, sometimes when I try to deploy a stack, the loading icon keeps spinning for a few minutes without progress. And sometimes error messages are not clear.
- Try to develop with ES Module + TypeScript

If you love this project, please consider giving it a ⭐.


## 🗣️ Community and Contribution

### Bug Report
https://github.com/louislam/dockge/issues

### Ask for Help / Discussions
https://github.com/louislam/dockge/discussions

### Translation
If you want to translate Dockge into your language, please read [Translation Guide](https://github.com/louislam/dockge/blob/master/frontend/src/lang/README.md)

### Create a Pull Request

Be sure to read the [guide](https://github.com/louislam/dockge/blob/master/CONTRIBUTING.md), as we don't accept all types of pull requests and don't want to waste your time.

## FAQ

#### "Dockge"?

"Dockge" is a coinage word which is created by myself. I originally hoped it sounds like `Dodge`, but apparently many people called it `Dockage`, it is also acceptable.

The naming idea came from Twitch emotes like `sadge`, `bedge` or `wokege`. They all end in `-ge`.

#### Can I manage a single container without `compose.yaml`?

The main objective of Dockge is to try to use the docker `compose.yaml` for everything. If you want to manage a single container, you can just use Portainer or Docker CLI.

#### Can I manage existing stacks?

Yes, you can. However, you need to move your compose file into the stacks directory:

1. Stop your stack
2. Move your compose file into `/opt/stacks/<stackName>/compose.yaml`
3. In Dockge, click the " Scan Stacks Folder" button in the top-right corner's dropdown menu
4. Now you should see your stack in the list

#### Is Dockge a Portainer replacement?

Yes or no. Portainer provides a lot of Docker features. While Dockge is currently only focusing on docker-compose with a better user interface and better user experience.

If you want to manage your container with docker-compose only, the answer may be yes.

If you still need to manage something like docker networks, single containers, the answer may be no.

#### Can I install both Dockge and Portainer?

Yes, you can.

## Others

Dockge is built on top of [Compose V2](https://docs.docker.com/compose/migrate/). `compose.yaml`  also known as `docker-compose.yml`.
