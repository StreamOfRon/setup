# AGENTS.md — workstation setup

Ansible-based workstation setup applied via `ansible-pull`. Targets macOS
(Homebrew) and Debian/Ubuntu (apt). Configuration is driven by
`default.config.yml` plus optional `~/.setup-options` overrides managed by
the `setup-config` TUI.

## Repository layout

- `main.yml` — playbook entry point (pre_tasks + tasks).
- `tasks/` — imported task files (`git.yml`, `apt_packages.yml`, `homebrew_packages.yml`, ...).
- `templates/` — Jinja2 templates rendered into `~`.
- `default.config.yml` — default configuration values.
- `setup-config` — standalone Python TUI (PEP 723) for editing `~/.setup-options`.
- `bootstrap.sh` — one-time bootstrap (installs ansible + git, then runs ansible-pull).
- `run-ansible-pull.sh` — full/quiet apply logic based on a stamp file, and the
  place that installs `requirements.yml` collections.
- `requirements.yml` — Ansible collections used by `main.yml`.

## Agent guidelines

- Do **not** directly edit system configuration on the machine. The workstation
  setup is managed exclusively through this repository; any changes to the
  system should go through Ansible task and configuration edits here, followed
  by an `ansible-pull` run.
- When something is not working on the system, focus on diagnosing why the
  Ansible configuration produces an unexpected result and fix the playbook or
  config in the repo rather than patching the system directly. Direct system
  changes are only permitted for short-lived troubleshooting — restore the
  system to its declared state afterwards using a fresh `ansible-pull` apply.
- Before editing any file outside this repository, **check whether it is
  managed by the playbook first**:
  - Look in `files/` and `templates/` for a file with matching content or name.
  - Search `tasks/` for the target path (e.g. a task that copies or renders into it).
  - Check `default.config.yml` for variables that control the file's contents.
  - If any match is found, edit the repo source instead of the live file, then
    run `ansible-pull`.
- This covers all dotfiles rendered into `~`, git's `core.excludesFile`
  (global `.gitignore`), environment variables managed by Ansible, and any
  other file on disk. When in doubt, assume it is managed by the playbook.

## Conventions

### Group defaults
- Tristate package groups default to `ignore` in `default.config.yml`. A fresh
  apply installs and removes nothing; opting in is explicit. `false` is
  destructive and must be set deliberately.
- `tests/test_playbook.py::GroupDefaultTests` enforces this; do not weaken it.

### sudo / non-interactive runs
- Do **not** configure passwordless sudo. Bootstrap installs packages with an
  interactive `sudo`; unattended `ansible-pull` runs must not attempt sudo.
- Any task using `become: true` must be gated on `ansible_become_password is
  defined`. Running sudo-requiring tasks in a non-interactive context is a
  misconfiguration and should be skipped, not attempted.
- `tests/test_playbook.py::BecomeGateTests` enforces this.
- Apt cache updates (`ansible.builtin.apt: update_cache`) follow the same gate.

### Apt package presence checks
- Never do per-task `stat`/`command`/`which` checks for installed apt
  packages.
- Query the installed package list **once** in `pre_tasks` via
  `tasks/apt_list.yml` (`dpkg-query`) into `installed_apt_packages`, and use
  `installed_apt_packages.stdout_lines` as a condition in every apt task.
- Homebrew already follows this pattern with `tasks/homebrew_list.yml`
  (`installed_brew_formulae`, `installed_brew_casks`, `brew_taps`).

### Package manager precedence
- Prefer Homebrew whenever `brew` is available, even on Linux where
  `ansible_facts.pkg_mgr` reports `apt`. `tasks/package_manager.yml` sets
  `brew_available`; gate brew tasks on `brew_available | bool`, never on
  `pkg_mgr == "homebrew"`.
- Group dispatch lives in `tasks/package_group.yml`: Homebrew formulae run
  first, apt supplies only packages Homebrew cannot, and casks run only on
  macOS.
- `brew_apt_equivalents` in `default.config.yml` maps apt names to brew
  formulae that use a different name. Same-name packages are covered
  automatically from `brew formulae`.
- Set `prefer_homebrew: false` to force apt on a Linux machine that has
  Homebrew installed.

### Blocks for repeated conditions
- When several tasks share the same conditional check, wrap them in a
  `block:` with the `when:` at the block level so evaluation happens once.

### Idempotency / `creates`
- Shell/command install tasks (opencode, omp, herdr, uv, worktrunk, rustup,
  krew plugins, ...) must include an `args.creates` (or module `creates`)
  pointing at the resulting binary so they do not re-run on every apply.

### Debian/Ubuntu package naming
- On Debian/Ubuntu, `npx` ships in the `npm` package, separate from
  `nodejs`. Include `npm` in `*_apt_packages` whenever `npx` is needed.

### Rust toolchain fallbacks
- When a Homebrew/package-manager method is unavailable but a Rust toolchain
  is installed, install Rust-based tools (e.g. worktrunk) via
  `cargo install <crate>` with a `creates` guard on the resulting binary
  (`~/.local/bin/wt` for worktrunk, with `CARGO_HOME`/`RUSTUP_HOME` set to
  `~/.local`).

### Robustness for optional binaries
- Guard tasks that invoke optional binaries (`kubectl`, `npx`, `cargo`, ...)
  with a presence check and skip (with a debug note) when the binary is
  missing rather than failing the run.

### Agent skills
- `tasks/ai-dev-tools.yml` runs `npx -y skills add -g` on every full apply, so
  new and updated skills in the source repos are picked up automatically. Quiet
  syncs skip the playbook, so propagation waits for the next full apply.
- Skills install to the shared `~/.agents/skills` store; `-a claude-code` links
  them into `~/.claude/skills`. OpenCode discovers `~/.agents/skills` natively,
  so it must not be passed to `-a`.

### Verification
- Run `ansible-playbook --syntax-check -i localhost, main.yml` after edits.
- Run `ansible-lint` on changed task files.
- Python TUI tests: `python3 -m unittest tests.test_setup_config tests.test_playbook`.
- Push to `main` on `https://github.com/StreamOfRon/setup.git`.
