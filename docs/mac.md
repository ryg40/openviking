# Run the stack on a Mac

This page builds the image and starts the stack on an Apple silicon Mac (`arm64`).
On a Mac, this page uses Colima only. Colima runs the Docker Engine in a native `arm64` Linux virtual machine (VM).

The steps passed on 2026-12-16 with macOS 27.3 (`arm64`, 16 GB of memory), Colima 0.10.3, Docker Engine 29.5.2, Docker CLI 29.10.2, Docker Compose 5.8.1, Buildx 0.39.1 and Git 2.56.1.
That run used `portable-v0.9.0`. A statement with "Not verified" was not part of it.

## What the repo needs

| Need | Why |
| --- | --- |
| Colima with the runtime `docker` | It runs the Docker Engine in the VM. Docker Desktop is not necessary. |
| Docker CLI, Docker Compose v2 and Buildx 0.19 or later | The scripts call `docker`, `docker compose` and `docker buildx bake`. |
| 4 CPUs and 8 GiB of VM memory for the build (recommended) | The Rust compiler alone used 3.0 GiB. With 4 GiB and no swap, the kernel stopped it and the build failed. With 4 GiB and a swap file, the build passed. Not verified: a build with 8 GiB. |
| About 1 GiB of VM memory for the server | The server with the quick start configuration used 0.8 to 0.9 GiB. |
| About 10 GB of free disk in the VM | A cold Docker build used 6.7 GB at its peak and 8.9 GB after two builds on Linux `amd64`. |
| A checkout and a `TMPDIR` in your home directory | Colima shares only the home directory with the VM by default. Compose mounts `data/`; the tests mount temporary files. |
| Git 2.24 or later | Git runs the `pre-merge-commit` hook from 2.24. `core.hooksPath` needs 2.9; the scanner needs 2.10. |
| POSIX `sh` and `python3` | The scripts use `sh`. The scanner and the verifier use the Python standard library and Python 3.8 syntax. |
| Node 24 or later | Hard requirement of the kit, including the Pi extension and its tests ([testing.md](testing.md)). |

Not verified: the minimum versions.
Check the installed versions with `git --version`, `colima version`, `docker compose version`, `docker buildx version` and `node --version`.

The Rust, Node and Python base image pins are multi-platform index digests with an `arm64` variant.
The `Dockerfile` also has the uv wheel hashes for `aarch64`.
The scanner is the Betterleaks binary ([secret handling](secret-handling.md#scanner)); its release has an archive for macOS `arm64`.
Not verified: the scanner on a Mac.

## Container runtime

### Packages

Each formula below has a macOS `arm64` bottle. A bottle is a pre-built package.

| Formula | Purpose |
| --- | --- |
| `colima` | The VM with the Docker Engine |
| `docker` | Docker CLI only; it contains no engine |
| `docker-compose` | The plugin for `docker compose` |
| `docker-buildx` | The plugin for `docker buildx bake` |
| `node@24` | Node 24 for the kit, the Pi extension and its tests |

### Install and start Colima

1. Install the packages. Not verified: this command on a clean Mac; the test Mac had these packages.

   ```sh
   brew install colima docker docker-compose docker-buildx
   ```

2. Install Node 24 or later, if `node --version` shows an older version or none. Not verified: this formula; the test Mac had Node 24 from `nvm`.

   ```sh
   brew install node@24
   export PATH="$(brew --prefix node@24)/bin:$PATH"
   ```

   The shell of macOS is `zsh`. Put each `export` line of this page into `~/.zshrc`, so that each new terminal has it.
   Do not use `~/.bashrc` or `~/.bash_profile` on a Mac.
3. Tell the Docker CLI where Homebrew puts the plugins.
   Add `cliPluginsExtraDirs` to `~/.docker/config.json`; keep the other keys.

   ```json
   {
     "cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"]
   }
   ```

   `/opt/homebrew` is the normal Homebrew prefix on Apple silicon. `brew --prefix` prints the installed prefix.
4. Start the VM with enough memory for the build. Not verified: this command; the test Mac had a VM with 4 GiB.

   ```sh
   colima start --cpus 4 --memory 8 --disk 50
   ```

   `--memory` and `--disk` use GiB. The defaults are 2 CPUs, 2 GiB of memory and a 100 GiB disk.
   Colima makes its Docker context `colima` the active one. `docker context show` prints the name.

   Warning: a change of the memory needs a restart of Colima, which stops each container in that profile.
5. Check the engine.

   ```sh
   docker version
   docker compose version
   docker buildx version
   ```

### Directories that the VM shares

Colima shares only your home directory by default.
With another path, a bind mount gives an empty directory in the container, and Docker shows no error.
This has two results:

- Put the checkout in your home directory. For another place, give `colima start` the option `--mount <path>:w`. Not verified: this option.
- The macOS default of `$TMPDIR` is below `/var/folders`, which the VM does not see. Set `TMPDIR` for the two container tests (step 7).

## Steps

The commands are the same as on Linux ([README](../README.md#portable-install-kit-and-quick-start)).

1. Get the source.

   ```sh
   git clone <url of the Git server> openviking
   cd openviking
   ```

   With a bundle of `portable`, use `git clone -b portable openviking-portable.bundle openviking`. Not verified on a Mac: the bundle.
2. Create `upstream` and fetch the upstream tag of `scripts/upstream-base`. An install alone does not need this step. Not verified on a Mac: the fetch.

   ```sh
   sh scripts/setup-remotes.sh
   sh scripts/fetch-upstream.sh "$(awk -F '\t' '$1 == "tag" { print $2 }' scripts/upstream-base)"
   ```

   A clone does not copy the remote configuration.
   On `portable`, no upstream tag is an ancestor; `scripts/build.sh` then reads the `tag` line of `scripts/upstream-base`.
   `OPENVIKING_VERSION` is an optional override ([image.md](image.md#version)).
3. Create `.env` and the server configuration.

   ```sh
   cp .env.example .env
   openssl rand -hex 32
   ```

   Put the output into `OPENVIKING_ROOT_API_KEY` in `.env`. Then create `data/ov.conf` from the quick start file:

   ```sh
   mkdir -p data
   sed "s/REPLACE_WITH_OPENVIKING_ROOT_API_KEY/$(sed -n 's/^OPENVIKING_ROOT_API_KEY=//p' .env)/" examples/ov.conf.quickstart > data/ov.conf
   chmod 600 .env data/ov.conf
   ```

   The quick start file has placeholder model endpoints. Set real ones before you add content ([operations](operations.md#a-new-clone)).
   [host-configuration.md](host-configuration.md) lists the other settings.

   Warning: `.env` and `data/ov.conf` hold keys. Do not commit them or print them in a shared log.
4. Build the image.
   The build uses native `linux/arm64` and tags `openviking:local`.

   ```sh
   sh scripts/build.sh gateway
   ```

   Without `SOURCE_URL`, `org.opencontainers.image.source` names upstream ([image.md](image.md#variables)).
   `caffeinate -i sh scripts/build.sh gateway` keeps the Mac awake during the build.
   With 4 GiB of VM memory, use [the build with a swap file](#a-build-with-4-gib-of-vm-memory) in place of this command.
5. Check the configuration and start.

   Warning: the Compose project name is `openviking` in every checkout. If a stack with this name exists, `docker compose up -d` replaces its container, also from another checkout.
   This page describes one stack on the Mac. To try an image beside an existing stack, go to step 7: its tests use their own project, port and data.

   ```sh
   docker compose config --quiet
   docker compose up -d
   ```

6. Wait until this command shows the service as `healthy`. See [the startup check](operations.md#start) for the conditions.

   ```sh
   docker compose ps
   ```

   Then check the server:

   ```sh
   python3 scripts/verify.py http://127.0.0.1:1933
   ```

7. Run the container tests with a `TMPDIR` that the VM shares.

   ```sh
   mkdir -p .local/tmp
   TMPDIR="$PWD/.local/tmp" sh tests/test_image.sh openviking:local
   TMPDIR="$PWD/.local/tmp" OPENVIKING_IMAGE=openviking:local sh tests/test_compose.sh
   ```

   Without this `TMPDIR`, each test stops at once and tells you that the engine does not see the files.
   Not verified on a Mac: the build target `test`. [testing.md](testing.md) lists the other tests.
8. Run the scan. Not verified on a Mac.

   ```sh
   betterleaks version
   sh scripts/scan.sh tree
   ```

   The scan uses no container. [secret-handling.md](secret-handling.md#scanner) gives the install steps of the binary.
   Exit code 0 means no finding. [secret-handling.md](secret-handling.md) describes the modes and levels.
9. Run the public check before a commit or release.

   ```sh
   sh scripts/public-check.sh
   ```

   Exit code 0 means no finding; [public-check.md](public-check.md) describes the rules and other exit codes.
   The check needs Git, POSIX `sh` and Python 3. It uses no network or container.

To stop the stack and keep the container:

```sh
docker compose stop
```

`docker compose down` also removes the container. The state stays in `data/`. Compose uses no named volume.

Colima does not start again after a restart of the Mac, unless you set this up. Not verified: the start of the stack after a restart of the Mac.

## A build with 4 GiB of VM memory

Without swap, this build stops with `cannot allocate memory`.
Use this block when you cannot restart Colima with more memory. Run it in the root of the clone, in place of the command of step 4.
It makes a temporary swap file of 6 GiB in the VM, builds, and then removes the file, also after a failed build.

```sh
(
  set -e
  swap=$(colima ssh -- sudo mktemp /var/openviking-swap.XXXXXX)
  trap '
    rc=$?
    colima ssh -- sudo sh -c "if grep -q \"^$swap \" /proc/swaps; then swapoff $swap || exit 1; fi; rm -f $swap" || {
      echo "error: $swap is still in the VM" >&2
      [ "$rc" -ne 0 ] || rc=1
    }
    exit "$rc"
  ' EXIT
  colima ssh -- sudo sh -c "fallocate -l 6G $swap && mkswap $swap && swapon $swap"
  sh scripts/build.sh gateway
)
```

The block ends with the exit code of the build. If only the removal of the swap file fails, it ends with 1 and names the file.
A restart of Colima turns the swap off; then remove the file with `colima ssh -- sudo rm <file>`.
On the test Mac, the same swap commands were run one by one, and the build passed in about 7 minutes with the caches of the failed build.
Not verified on a Mac: this block as a whole, and the time of a first build.
For another Colima profile, add `-p <profile>` to each `colima ssh`, and set `DOCKER_CONTEXT=colima-<profile>`.

## Release build

The release build is a Linux task of the continuous integration (CI) runner ([ci.md](ci.md)).
It builds `linux/amd64` and `linux/arm64` with the default Docker engine ([image.md](image.md#build)).
Not verified: a release build on a Mac.

## Registry mirror and TLS inspection

`REGISTRY_PREFIX` selects a mirror for the base images ([image.md](image.md#network-endpoints-of-the-build)).
A network with TLS inspection needs its certificate authority (CA) in the VM and in each build stage that downloads.
The image build has no private CA support yet ([image.md](image.md#open-points)).
Not verified: a build through a mirror, private registry certificates or TLS inspection with this kit on a Mac.

## Sources

| Statement | Source and version |
| --- | --- |
| Build, start, health, memory, test and `TMPDIR` results | The run of 2026-12-16 with the versions at the start of this page |
| Colima options, units and defaults | `colima start --help`, Colima 0.10.3 |
| Default share of the home directory only | The mounts in a VM of Colima 0.10.3 with `mounts: []` in its configuration |
| macOS `arm64` bottles | `brew info --json=v2` for `colima` 0.10.3, `docker` 29.10.2, `docker-compose` 5.8.1 and `docker-buildx` 0.39.1 |
