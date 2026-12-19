# Setup Config TUI — Design Spec

Date: 2026-10-19
Status: approved in conversation, pending artifact review

## Purpose

Add a cross-platform (macOS and Linux) curses configuration tool for this Ansible
playbook, modeled on `armbian-config` / `raspi-config`:

1. Expose the playbook's package-group flags as three-state toggles, with a
   description of what each group installs or removes.
2. Expose the simple non-group settings that are safe to edit per machine.
3. Persist every change to the user's local preference file, `~/.setup-options`.
4. Offer to run the playbook immediately after every change.
5. Provide a top-level "re-apply now" action and a non-interactive
   `--apply-now` flag.
6. Install a symlink at `~/.local/bin/setup-config` that runs the copy of the
   tool in the Ansible-managed checkout at `~/.setup/`.

## Background / current state

- `main.yml` loads `default.config.yml`, then includes `~/.setup-options` when it
  exists. Values in `~/.setup-options` override the repo defaults.
- Package-group toggles are three-valued:
  - `true` — install and manage the group.
  - `false` — remove what the group installed.
  - `ignore` — skip the group entirely, leaving the machine untouched.
- Most package groups are gated on `ansible_facts.pkg_mgr == "homebrew"`. On a
  machine without Homebrew the playbook silently skips them.
- Package lists (`*_formulae`, `*_casks`, `*_taps`, the MAS app ID lists, and
  `agent_python_packages`) are intentionally managed in `default.config.yml` so
  they stay consistent across machines. The TUI must not edit them.
- `bootstrap.sh` and `run-ansible-pull.sh` create and maintain `~/.setup`.
- `templates/zshrc.j2` already puts `~/.local/bin` on `PATH`.

## Non-goals

- No list editor for package names, formulae, casks, taps, MAS IDs, or Python
  packages.
- No Windows support.
- No third-party Python dependencies.
- No git fetch/reset or `ansible-pull` invocation from inside the tool.
- No credential or secret management.
- No change to existing playbook semantics or defaults.
- No automatic background refresh of the `~/.setup` checkout.

## Design

### 1. Files

| File | Purpose |
|---|---|
| `setup-config` (mode 0755) | Executable Python 3.8+ TUI, configuration engine, apply runner, CLI |
| `setup-config-menu.json` | Declarative categories, labels, summaries, control types, key names, package-list references |
| `tasks/setup-config.yml` | Ensures `~/.local/bin` and creates the managed symlink |
| `main.yml` (modified) | Imports `tasks/setup-config.yml` unconditionally |
| `tests/test_setup_config.py` | Stdlib `unittest` coverage for everything below the curses UI |
| `README.md` (modified) | Short usage notes for `setup-config` and `--apply-now` |

The executable is self-contained except for the menu JSON, which is resolved
from the real path of the script. Running through
`~/.local/bin/setup-config` therefore loads
`~/.setup/setup-config-menu.json`.

### 2. Menu model

`setup-config-menu.json` has this shape (abbreviated; the real file includes
every category and item):

```json
{
  "version": 1,
  "categories": [
    {
      "id": "groups",
      "label": "Package groups",
      "items": [
        {
          "key": "install_sync_tools",
          "label": "Sync tools",
          "summary": "Nextcloud and Syncthing clients for keeping files in sync.",
          "type": "tristate",
          "requires": "homebrew",
          "lists": ["sync_formulae", "sync_casks"]
        }
      ]
    },
    {
      "id": "system",
      "label": "System & shell",
      "items": [
        {
          "key": "hostname_sanity_check",
          "label": "Hostname sanity check",
          "summary": "Detects and fixes drift between the UNIX hostname and the macOS ComputerName.",
          "type": "bool"
        }
      ]
    }
  ],
  "package_keys": [
    "sync_formulae", "sync_casks",
    "misc_formulae", "misc_casks",
    "entertainment_formulae", "entertainment_casks",
    "media_formulae", "media_casks",
    "kube_taps", "kube_formulae", "kube_casks",
    "dev_cli_formulae", "dev_cli_casks",
    "dev_gui_formulae", "dev_gui_casks",
    "ai_dev_tools_formulae", "ai_dev_tools_casks",
    "common_cli_formulae", "common_cli_casks",
    "aws_formulae", "aws_casks",
    "install_other_formulae", "install_other_casks",
    "remove_other_formulae", "remove_other_casks",
    "agent_python_packages",
    "install_mas_apps", "remove_mas_apps"
  ]
}
```

Main menu:

- **Package groups** — 11 items:
  `install_sync_tools`, `install_misc_apps`, `install_entertainment_apps`,
  `install_media_tools`, `install_kube_apps`, `install_dev_cli_tools`,
  `install_dev_gui_tools`, `install_ai_dev_tools`, `install_common_cli_tools`,
  `install_aws_tools`, `install_other_apps`.
- **System & shell** — `hostname_sanity_check`, `setup_ansible_pull`,
  `dotfiles`, `oh_my_zsh`, `agent_python`, `agent_python_venv`, `vscode`.
- **macOS apps** — `mac_app_store`, `install_apple_office`,
  `install_garageband`, `install_imovie`.
- **Actions** — "Re-apply playbook now", "Clear package overrides (N)…" when
  N > 0, "Quit".

All group items are `tristate`. All settings except `agent_python_venv` are
`bool`; `agent_python_venv` is `string`. The optional `requires` field is
`homebrew` or `darwin`; a missing requirement adds a badge but never disables
editing.

Package lists referenced by a group are rendered in the description panel from
the effective configuration. The macOS category also shows the configured MAS
app IDs (with inline names when available) as read-only reference data.

### 3. Configuration engine

#### Reading

A small top-level YAML-subset reader handles only the shapes this menu exposes:

- `key: true` / `key: false`
- `key: ignore`
- quoted and bare scalars
- empty flow lists (`[]`) and simple flow lists (`[a, b]`)
- block lists (`  - item`), including numeric MAS IDs and trailing comments
- blank lines and comments

Only top-level keys are interpreted. Indented nested mappings are preserved as
opaque block content. A managed key whose value is not one of the supported
shapes is shown read-only with an explanation; the tool never rewrites it.

Effective values are computed as `default.config.yml` overlaid by
`~/.setup-options`. Keys absent from the preference file use the repo default.

#### Writing

The writer makes **minimal overrides**:

- If the effective value equals the repo default, remove the key from
  `~/.setup-options`.
- Otherwise write the key with canonical formatting.
- Unknown keys, comments, blank lines, and ordering are preserved by replacing
  only the changed top-level key blocks in place.
- Package-list keys are never written.
- If no key changes, no file is touched and no backup is made.
- Writes are atomic: temp file in the same directory, `fsync`, `os.replace`.
  The existing file mode is preserved; new files are mode `0644`.
- Before replacing an existing file, copy it to `~/.setup-options.bak`
  (single-generation backup).
- A missing `~/.setup-options` is created with a short header comment and only
  the required overrides.

Canonical value formatting:

```yaml
key: true
key: false
key: ignore
key: "some string"
key:
  - item
```

#### Clearing package overrides

When any key in `package_keys` exists in `~/.setup-options`, the main menu shows
"Clear package overrides (N)…". Activating it:

1. Shows a confirmation listing each affected key and its current value.
2. Warns that the values from `default.config.yml` will take effect on the next
   apply.
3. On confirmation, removes every package key from the preference file, writes
   the file with the normal backup/atomic path, and offers to apply.
4. Leaves all non-package keys untouched.

### 4. UI and interaction

Two-level menu with a description panel and footer hints:

```text
 Workstation Setup — ~/.setup                    [pending apply]
 ─────────────────────────────────────────────────────────────
   Package groups                                        ›
   System & shell                                        ›
   macOS apps                                            ›
   ─────────────────────────────────────────────────────────────
   Re-apply playbook now
   Quit

 <description of the selected row, wrapped to width>
 ↑/↓ move   Enter open   a apply now   q quit
```

Package-group screen:

```text
   Sync tools                                          ON
   Misc apps                                        SKIP
   Entertainment apps                                OFF
   ...
 ↑/↓ move   Space cycle   r reset   Esc back
```

- Space cycles **ON → SKIP → OFF → ON**, mapping to `true` / `ignore` / `false`.
- ON is green, SKIP yellow, OFF red when colours are available; plain text
  otherwise.
- Switching to OFF asks for confirmation and lists the group's configured
  formulae/casks, plus any non-brew removals (the AI group removes opencode,
  omp, and its managed configs), because `false` means remove, not skip.
- The description panel shows the summary, effective package lists, the AI-tool
  extras (opencode, omp, managed configs, agent skills) where relevant, and
  whether the value comes from the repo default or an override.
- `r` resets the selected editable key to its repo default by removing the
  override. It is not available on read-only rows.
- Esc returns to the main menu. `q` quits from the main menu. `a` applies from
  any screen.

Settings screens use the same list/description layout. Space toggles booleans.
Descriptions must match the playbook's actual behavior: most boolean settings
skip management when off, while `install_apple_office`, `install_garageband`,
and `install_imovie` remove their apps when off *and* `mac_app_store` is on.
Descriptions also note prerequisites (for example, the MAS app settings only
act when `mac_app_store` is on).

Enter opens a single-line editor for `agent_python_venv`. The default value is
a Jinja expression (`"{{ lookup('env', 'HOME') }}/..."`), so the tool expands
that expression, plus a leading `~`, to the current home directory for display
and validation. The editor accepts an absolute path or `~/...`, normalizes it
to an absolute literal on save, and compares it against the expanded default so
that saving the default value removes the override instead of writing a
redundant literal path.

Every actual value change is saved first, then prompts:

```text
 Configuration saved. Run the playbook now?
   [Y] Yes    [N] No
```

- Yes suspends curses, runs the apply command with inherited stdio, shows the
  exit status, waits for Enter, and returns to the menu.
- No leaves the change saved and sets a session-local `[pending apply]` marker
  until an apply succeeds.
- A failed apply leaves the change saved and the marker set.
- Changing a value back to its current value does not write or prompt.

Terminal handling:

- Minimum usable size 60×18; below that, show a message instead of a broken
  screen.
- Handle `KEY_RESIZE` and re-layout.
- Degrade gracefully when `curses.has_colors()` is false.
- Ctrl-C restores the terminal through `curses.wrapper` and exits 130.

### 5. Apply engine

- Repo root is `Path(realpath(__file__)).parent`. The tool verifies that
  `main.yml` exists there.
- Resolve `ansible-playbook` from `PATH`, then check `/opt/homebrew/bin`,
  `/usr/local/bin`, `/usr/bin`, and `/home/linuxbrew/.linuxbrew/bin`.
- Run exactly:

  ```text
  ansible-playbook -i localhost, -c local main.yml
  ```

- Working directory: repo root. Environment inherited. stdin/stdout/stderr
  inherited so sudo prompts work.
- TUI apply reports success only on exit code 0.
- `--apply-now` returns the playbook's exit code, and 127 when
  `ansible-playbook` cannot be found.

### 6. CLI

| Invocation | Behavior |
|---|---|
| `setup-config` | Launch the TUI; requires stdin and stdout to be TTYs |
| `setup-config --apply-now` | Run the playbook immediately, no TUI, works without a TTY |
| `setup-config --help` / `-h` | Print usage and exit 0 |
| Unknown argument | Print usage and exit 2 |
| Python older than 3.8 | Clear error and exit 1 |

### 7. Ansible integration

New `tasks/setup-config.yml`:

```yaml
- name: Ensure ~/.local/bin exists
  ansible.builtin.file:
    path: "{{ lookup('env', 'HOME') }}/.local/bin"
    state: directory
    mode: "0755"

- name: Check for setup-config in the managed checkout
  ansible.builtin.stat:
    path: "{{ lookup('env', 'HOME') }}/.setup/setup-config"
  register: setup_config_source

- name: Link setup-config into ~/.local/bin
  ansible.builtin.file:
    src: "{{ lookup('env', 'HOME') }}/.setup/setup-config"
    dest: "{{ lookup('env', 'HOME') }}/.local/bin/setup-config"
    state: link
    force: true
  when: setup_config_source.stat.exists

- name: Warn when setup-config is missing from the managed checkout
  ansible.builtin.debug:
    msg: "~/.setup/setup-config not found; run ansible-pull to populate ~/.setup."
  when: not setup_config_source.stat.exists
```

`main.yml` imports it unconditionally in the tasks section. The task is
independent of `agent_python`, Homebrew, and every group toggle. Because
`ansible-pull` checks out the repo into `~/.setup` before running the playbook,
the source exists on the normal path. When the playbook is run from a dev
checkout before `~/.setup` is populated, the task warns instead of creating a
dangling link.

### 8. Platform handling

- macOS-only detection uses `sys.platform == "darwin"`.
- Homebrew detection uses `shutil.which("brew")` plus the common locations
  above.
- Without Homebrew, brew-gated groups and MAS settings remain visible and
  editable, with a `needs Homebrew` badge in the row and description. MAS
  settings also show `macOS only` when not on macOS.
- On Linux the tool normally manages `dotfiles`, `oh_my_zsh`, `agent_python`,
  `vscode`, hostname, and ansible-pull settings.

### 9. Failure handling

| Situation | Behavior |
|---|---|
| `default.config.yml` missing/unreadable | Clear error, exit non-zero |
| Unparseable key in `~/.setup-options` | Preserve byte-for-byte, skip it, show a banner |
| Managed key with unsupported structure | Read-only row with reason |
| Preference write failure | Atomic write leaves original intact; error modal |
| `setup-config-menu.json` missing/invalid | Clear error, exit non-zero |
| `ansible-playbook` missing | Actionable modal; `--apply-now` exits 127 |
| Non-TTY interactive start | Clear error, exit 2 |
| Terminal too small | Message instead of a broken screen |
| Apply fails | Show exit code, keep saved change, keep pending marker |
| Ctrl-C | Restore terminal and exit 130 |

### 10. Testing

Stdlib `unittest` in `tests/test_setup_config.py`:

- YAML-subset reader: booleans, `ignore`, quoted strings, block lists with
  comments, empty and simple flow lists, unknown keys.
- Default/override merge.
- Minimal-override writer:
  - add, replace, and remove keys;
  - preserve comments, unknown keys, ordering, and trailing content;
  - list formatting and quoting;
  - `.bak` creation;
  - atomic replacement;
  - no-op writes.
- Package-override detection and clearing; non-package keys survive.
- Menu-schema validation: unique keys, known types, group `lists` are declared
  package keys, every declared key exists in `default.config.yml`, and every
  package key is accounted for.
- Apply command construction, repo-root resolution, and missing-binary handling.

Manual TTY checks:

- Launch at 80×24 and a wide terminal; navigate every screen.
- Toggle each control type; decline apply and verify the preference-file diff.
- Accept apply and verify streamed output, sudo behavior, and return to menu.
- Resize the terminal while in the TUI.
- Run `setup-config --apply-now` and verify the exit code is propagated.

## File change list

New:

- `setup-config` (mode 0755)
- `setup-config-menu.json`
- `tasks/setup-config.yml`
- `tests/test_setup_config.py`

Modified:

- `main.yml` — import `tasks/setup-config.yml`
- `README.md` — usage notes

## Acceptance criteria

1. `setup-config` launches from a TTY and shows the main menu.
2. Every editable toggle writes the expected minimal override; setting a value
   back to its default removes the override.
3. Comments and unmanaged keys in `~/.setup-options` survive every save, and
   the diff contains only intended key changes.
4. ON/SKIP/OFF writes `true` / `ignore` / `false`; switching to OFF confirms
   first and lists what will be removed.
5. The tool never writes package-list keys. "Clear package overrides" removes
   exactly those keys after confirmation, creates `.bak`, and prompts to apply.
6. Every actual change prompts to apply; Yes streams the playbook from the repo
   root, No leaves a pending marker; a failed apply keeps the marker.
7. "Re-apply playbook now" and `--apply-now` both run the same command;
   `--apply-now` exits with Ansible's status.
8. On Linux without Homebrew, brew-gated rows show `needs Homebrew` and remain
   editable; macOS-only rows show `macOS only`.
9. After a playbook run, `~/.local/bin/setup-config` resolves to
   `~/.setup/setup-config`, is executable, and a second run is idempotent.
10. Unit tests pass and the tool imports only the Python standard library.

## Risks / notes

- A scheduled `ansible-pull` can coincide with an in-TUI apply. There is no
  cross-process lock in v1; Ansible or the package manager may fail and the
  failure is reported. Re-running is safe.
- Formatting preservation is limited to top-level key blocks. Comments attached
  above a removed key remain in the file.
- The tool executes the checkout it lives in. If `~/.setup` is stale, the apply
  uses that stale playbook until the next scheduled pull.
- Hand-edited complex YAML for a managed key is treated as read-only rather than
  risking corruption.
- The preference file has a single-generation `.bak`, not a history.
- The preference file is expected to stay secret-free; the tool does not add
  secrets, but users should not put any in `~/.setup-options`.

## Rollout

1. Add the new files, mark `setup-config` executable, and import the task.
2. Run the unit tests.
3. Run the playbook and verify the symlink.
4. Launch `setup-config`, make a no-op change, and verify the file diff.
5. Push; the scheduled `ansible-pull` picks up the tool and task on each machine.
