# Setup Config TUI Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a cross-platform curses `setup-config` tool that edits `~/.setup-options` with minimal overrides, offers to apply the playbook after every change, and is linked into `~/.local/bin` by Ansible.

**Architecture:** One executable Python 3.8+ script (`setup-config`) holds the menu model, YAML-subset config store, curses UI, and apply runner. A JSON file describes the menu. Core logic is pure and unit-tested; the curses layer is a thin driver verified manually. Ansible creates a symlink to the script in the managed `~/.setup` checkout.

**Tech Stack:** Python 3.8+ standard library (`curses`, `argparse`, `dataclasses`, `json`, `os`, `pathlib`, `stat`, `subprocess`, `tempfile`, `shutil`, `textwrap`, `unittest`), Ansible, macOS/Linux.

**Spec:** `docs/superpowers/specs/2026-10-19-setup-config-tui-design.md`

## Global Constraints

- Python 3.8 or newer; standard library only. No PyYAML, no third-party packages.
- macOS and Linux only; no Windows-specific code.
- `~/.setup-options` is the only preference file. Package-list keys are read-only: the tool never edits them, and the only write that touches them is the explicit clear-overrides action, which removes overrides.
- Writes are minimal overrides: returning a value to its `default.config.yml` value removes the key. Writes are atomic and create `~/.setup-options.bak` first.
- Apply command is exactly `ansible-playbook -i localhost, -c local main.yml`, run with cwd set to the repo root.
- The symlink source is `~/.setup/setup-config`; the destination is `~/.local/bin/setup-config`.
- Interactive mode requires stdin and stdout to be TTYs. `--apply-now` is non-interactive.
- The tool performs no git operations and never invokes `ansible-pull`.
- `setup-config` is executable (mode 0755) and has no `.py` extension.

## Review Focus

These are the input classes and failure modes most likely to bite a user. Each line names the test that pins it.

1. **Hand-edited preference file with comments, unknown keys, and a managed key using an unsupported nested mapping.** Must preserve the file byte-for-byte except for intended edits, and show the managed key read-only rather than rewriting it. Tests in Tasks 1, 3, and 5.
2. **`agent_python_venv` default is Jinja, not a literal path.** The tool must expand `{{ lookup('env', 'HOME') }}` and `~/`, and saving the default must remove the override rather than write a literal path. Tests in Task 5 (`expand_home_formula`, `normalize_venv_path`, `save_venv_value`).
3. **Turning a group OFF removes more than packages for `install_ai_dev_tools`.** The confirmation must include opencode, omp, and managed configs, not just formulae/casks. Test in Task 5 (`removal_summary`).
4. **`ansible-playbook` is missing, or the TUI is started without a TTY.** Must produce an actionable message and the documented exit code, never a traceback. Tests in Task 4.
5. **Clearing package overrides while non-package overrides exist.** Only `package_keys` may be removed; everything else, plus a `.bak`, must remain. Test in Task 3.

---

### Task 1: YAML-subset reader

**Files:**
- Create: `setup-config`
- Create: `tests/test_setup_config.py`

**Interfaces:**
- Produces: `ListItem(value: str, comment: Optional[str])`, `UnsupportedValue(raw: str)`, `Block(key: Optional[str], lines: List[str])`, `split_blocks(text: str) -> List[Block]`, `parse_yaml_subset(text: str) -> Dict[str, object]`.
- Values are `bool`, `str`, `None`, `List[ListItem]`, or `UnsupportedValue`.

- [ ] **Step 1: Write the failing tests**

```python
# tests/test_setup_config.py
import importlib.machinery
import importlib.util
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]

def load_tool():
    loader = importlib.machinery.SourceFileLoader("setup_config", str(ROOT / "setup-config"))
    spec = importlib.util.spec_from_loader("setup_config", loader)
    module = importlib.util.module_from_spec(spec)
    loader.exec_module(module)
    return module.__dict__

TOOL = load_tool()

SAMPLE = '''
# leading comment
dotfiles: true
vscode: false
agent_python_venv: "{{ lookup('env', 'HOME') }}/.local/share/default-venv"
install_mas_apps:
  - 1352778147 # Bitwarden
  - 409183694
remove_mas_apps: []
agent_python_packages: [pyyaml, requests]
nested:
  key: value
'''

class YamlSubsetTests(unittest.TestCase):
    def test_scalars_and_ignore(self):
        data = TOOL["parse_yaml_subset"]("a: true\nb: false\nc: ignore\nd: \"x y\"\n")
        self.assertIs(data["a"], True)
        self.assertIs(data["b"], False)
        self.assertEqual(data["c"], "ignore")
        self.assertEqual(data["d"], "x y")

    def test_block_list_keeps_inline_comments(self):
        data = TOOL["parse_yaml_subset"](SAMPLE)
        items = data["install_mas_apps"]
        self.assertEqual([(i.value, i.comment) for i in items],
                         [("1352778147", "Bitwarden"), ("409183694", None)])

    def test_flow_lists_and_empty_list(self):
        data = TOOL["parse_yaml_subset"](SAMPLE)
        self.assertEqual([i.value for i in data["agent_python_packages"]], ["pyyaml", "requests"])
        self.assertEqual(data["remove_mas_apps"], [])

    def test_nested_mapping_is_unsupported(self):
        data = TOOL["parse_yaml_subset"](SAMPLE)
        self.assertIsInstance(data["nested"], TOOL["UnsupportedValue"])

    def test_split_blocks_keeps_comments_as_trivia(self):
        blocks = TOOL["split_blocks"]("# header\n\ndotfiles: true\n\n# about vscode\nvscode: false\n")
        self.assertEqual([(b.key, len(b.lines)) for b in blocks],
                         [(None, 2), ("dotfiles", 1), (None, 2), ("vscode", 1)])
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `python3 -m unittest discover -s tests -p 'test_*.py' -v`
Expected: FAIL with `ModuleNotFoundError` for `setup-config` or missing `parse_yaml_subset`.

- [ ] **Step 3: Create `setup-config` with the reader**

At the top of the script, define the executable header and imports:

```python
#!/usr/bin/env python3
"""Curses configuration tool for the workstation setup playbook."""

from __future__ import annotations

import json
import os
import re
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Dict, Iterable, List, Mapping, Optional, Sequence, Tuple

REPO_ROOT = Path(__file__).resolve().parent
DEFAULT_CONFIG = REPO_ROOT / "default.config.yml"
MENU_FILE = REPO_ROOT / "setup-config-menu.json"
PREFERENCES = Path.home() / ".setup-options"

KEY_RE = re.compile(r"^([A-Za-z_][A-Za-z0-9_]*):(?:\s*(.*))?$")
HOME_FORMULA_RE = re.compile(r"\{\{\s*lookup\('env',\s*'HOME'\)\s*\}\}")


class ToolError(Exception):
    """User-facing setup-config error."""


@dataclass(frozen=True)
class ListItem:
    value: str
    comment: Optional[str] = None


@dataclass(frozen=True)
class UnsupportedValue:
    raw: str


@dataclass
class Block:
    key: Optional[str]
    lines: List[str]
```

Implement `split_blocks` so that a key block contains only the top-level key line plus indented continuation lines. Blank lines and column-0 comments become `Block(None, [...])` trivia and are never consumed by a removed key.

Implement `parse_yaml_subset` over the blocks:
- `key: value` parses a scalar when the value is non-empty and not a comment.
- `key:` followed by `  - item` lines parses a block list; each item becomes `ListItem(value, comment)` where the comment is the text after ` #`.
- `key:` followed by other indented lines becomes `UnsupportedValue("\n".join(block.lines))`.
- Flow lists `[]` and `[a, b]` become `List[ListItem]`.
- `true`/`false` become `bool`; `ignore` stays the string `"ignore"`; `null`, `~`, and an empty value become `None`; quoted strings are unquoted; numeric-looking values stay strings.
- Strip an inline ` # comment` only when `#` is outside quotes and preceded by whitespace.

- [ ] **Step 4: Run the tests to verify they pass**

Run: `python3 -m unittest discover -s tests -p 'test_*.py' -v`
Expected: PASS for all `YamlSubsetTests`.

- [ ] **Step 5: Commit**

```bash
git add setup-config tests/test_setup_config.py
git commit -m "Add YAML-subset reader for setup-config"
```

---

### Task 2: Menu metadata and validation

**Files:**
- Create: `setup-config-menu.json`
- Modify: `setup-config`
- Modify: `default.config.yml`
- Test: `tests/test_setup_config.py`

**Interfaces:**
- Consumes: `parse_yaml_subset` from Task 1.
- Produces: `MenuItem(key, label, summary, kind, requires, lists, extras, removals)`, `Category(id, label, items)`, `Menu(categories, package_keys)`, `load_menu(path: Path, defaults: Mapping[str, object]) -> Menu`, `validate_menu(menu: Menu, defaults: Mapping[str, object]) -> List[str]`.

- [ ] **Step 1: Write the failing tests**

```python
class MenuTests(unittest.TestCase):
    def setUp(self):
        self.defaults = TOOL["parse_yaml_subset"]((ROOT / "default.config.yml").read_text())
        self.menu = TOOL["load_menu"](ROOT / "setup-config-menu.json", self.defaults)

    def test_categories_and_counts(self):
        self.assertEqual([c.id for c in self.menu.categories], ["groups", "system", "macos"])
        self.assertEqual(len(self.menu.categories[0].items), 11)
        self.assertEqual(len(self.menu.categories[1].items), 7)
        self.assertEqual(len(self.menu.categories[2].items), 4)

    def test_package_keys_cover_read_only_lists(self):
        self.assertIn("agent_python_packages", self.menu.package_keys)
        self.assertIn("install_mas_apps", self.menu.package_keys)
        self.assertIn("remove_mas_apps", self.menu.package_keys)
        for category in self.menu.categories:
            for item in category.items:
                for key in item.lists:
                    self.assertIn(key, self.menu.package_keys)

    def test_duplicate_keys_are_rejected(self):
        item = TOOL["MenuItem"]("dotfiles", "Dotfiles", "x", "bool")
        menu = TOOL["Menu"]((TOOL["Category"]("a", "A", (item, item)),), ())
        errors = TOOL["validate_menu"](menu, self.defaults)
        self.assertTrue(any("duplicate" in e.lower() for e in errors))

    def test_unknown_key_and_type_mismatch_are_rejected(self):
        unknown = TOOL["MenuItem"]("nope", "Nope", "x", "bool")
        wrong = TOOL["MenuItem"]("dotfiles", "Dotfiles", "x", "string")
        menu = TOOL["Menu"]((TOOL["Category"]("a", "A", (unknown, wrong)),), ())
        errors = TOOL["validate_menu"](menu, self.defaults)
        self.assertTrue(any("unknown" in e.lower() for e in errors))
        self.assertTrue(any("type" in e.lower() for e in errors))
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `python3 -m unittest discover -s tests -p 'test_*.py' -v`
Expected: FAIL because `setup-config-menu.json` and `load_menu` do not exist.

- [ ] **Step 3: Define the missing `kube_taps` default and create `setup-config-menu.json`**

`main.yml` already passes `{{ kube_taps }}` to the kube group, but `default.config.yml` does not define it. Add `kube_taps: []` immediately before `kube_formulae:` so the tool can validate the kube group and fresh checkouts do not hit an undefined variable. This only defines the empty tap list; it does not change any package contents.

Use the spec's JSON shape and the table below. `type` is one of `tristate`, `bool`, `string`. `lists` names package-list keys from `default.config.yml`; `extras` is an optional array of non-brew items shown in descriptions and removal confirmations.

| Category | Key | Label | Type | Requires | Lists / extras |
|---|---|---|---|---|---|
| groups | `install_sync_tools` | Sync tools | tristate | homebrew | `sync_formulae`, `sync_casks` |
| groups | `install_misc_apps` | Misc apps | tristate | homebrew | `misc_formulae`, `misc_casks` |
| groups | `install_entertainment_apps` | Entertainment apps | tristate | homebrew | `entertainment_formulae`, `entertainment_casks` |
| groups | `install_media_tools` | Media tools | tristate | homebrew | `media_formulae`, `media_casks` |
| groups | `install_kube_apps` | Kubernetes tools | tristate | homebrew | `kube_taps`, `kube_formulae`, `kube_casks` |
| groups | `install_dev_cli_tools` | Dev CLI tools | tristate | homebrew | `dev_cli_formulae`, `dev_cli_casks` |
| groups | `install_dev_gui_tools` | Dev GUI tools | tristate | homebrew | `dev_gui_formulae`, `dev_gui_casks` |
| groups | `install_ai_dev_tools` | AI dev tools | tristate | homebrew | `ai_dev_tools_formulae`, `ai_dev_tools_casks`; extras: `opencode`, `omp`, `managed opencode/omp/herdr configs`, `agent skills`; removals: `opencode`, `omp`, `managed opencode/omp/herdr configs` |
| groups | `install_common_cli_tools` | Common CLI tools | tristate | homebrew | `common_cli_formulae`, `common_cli_casks` |
| groups | `install_aws_tools` | AWS tools | tristate | homebrew | `aws_formulae`, `aws_casks` |
| groups | `install_other_apps` | Other packages | tristate | homebrew | `install_other_formulae`, `install_other_casks` |
| system | `hostname_sanity_check` | Hostname sanity check | bool | — | — |
| system | `setup_ansible_pull` | Ansible-pull cron jobs | bool | — | — |
| system | `dotfiles` | Dotfiles | bool | — | — |
| system | `oh_my_zsh` | Oh My Zsh + powerlevel10k | bool | — | — |
| system | `agent_python` | Agent Python venv | bool | — | `agent_python_packages` |
| system | `agent_python_venv` | Agent Python venv path | string | — | — |
| system | `vscode` | VS Code settings | bool | — | — |
| macos | `mac_app_store` | Mac App Store management | bool | darwin | `install_mas_apps`, `remove_mas_apps` |
| macos | `install_apple_office` | Apple Office apps | bool | darwin | — |
| macos | `install_garageband` | GarageBand | bool | darwin | — |
| macos | `install_imovie` | iMovie | bool | darwin | — |

`extras` is the "Also installs/sets up" list shown in descriptions. `removals` is the non-brew list shown in the OFF confirmation; it defaults to `extras` when absent, but for `install_ai_dev_tools` it deliberately omits `agent skills` because `tasks/ai-dev-tools.yml` installs skills additively and never removes them.

Write summaries that match the playbook:
- Group summaries name the main packages and say that OFF removes the group.
- `hostname_sanity_check`, `setup_ansible_pull`, `dotfiles`, `oh_my_zsh`, `agent_python`, and `vscode` say that OFF skips management (it does not delete existing files).
- `mac_app_store` says it is required for the Apple app toggles.
- `install_apple_office`, `install_garageband`, and `install_imovie` say they remove their app when OFF **and** `mac_app_store` is ON.
- `agent_python_venv` says it accepts an absolute path or `~/...`.

`package_keys` must contain every list key above, including `remove_other_formulae`, `remove_other_casks`, and the three read-only lists (`agent_python_packages`, `install_mas_apps`, `remove_mas_apps`).

- [ ] **Step 4: Implement `load_menu` and `validate_menu`**

`load_menu` reads JSON, maps `"type"` to `kind`, maps `lists`/`extras`/`removals` to tuples, builds frozen dataclasses, and raises `ToolError("\n".join(errors))` if `validate_menu` returns errors. Wrap `json.JSONDecodeError`, `KeyError`, and `TypeError` from malformed metadata in `ToolError` with the file path and a short reason.

`validate_menu` returns a list of strings and checks:
- category ids and item keys are unique;
- at least one category exists and every category has at least one item;
- `kind` is `tristate`, `bool`, or `string`;
- `requires` is absent, `homebrew`, or `darwin`;
- `lists`, `extras`, and `removals` are arrays of strings;
- every item key exists in `defaults` and is not in `package_keys` (package lists are read-only);
- `tristate` accepts a bool or `"ignore"`; `bool` requires a bool; `string` requires a str;
- every `lists` key exists in `defaults`, is a list, and is present in `package_keys`;
- every `package_keys` entry exists in `defaults` and is a list;
- `agent_python_packages`, `install_mas_apps`, and `remove_mas_apps` are in `package_keys`.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `python3 -m unittest discover -s tests -p 'test_*.py' -v`
Expected: PASS for `YamlSubsetTests` and `MenuTests`.

- [ ] **Step 6: Commit**

```bash
git add setup-config setup-config-menu.json default.config.yml tests/test_setup_config.py
git commit -m "Add declarative setup-config menu and validation"
```

### Task 3: Config store and minimal-override writer

**Files:**
- Modify: `setup-config`
- Test: `tests/test_setup_config.py`

**Interfaces:**
- Consumes: `split_blocks`, `parse_yaml_subset`, `ListItem`, `UnsupportedValue` from Task 1.
- Produces: `ConfigError`, `PREFERENCES_HEADER`, `update_preferences_text(text: str, desired: Mapping[str, object], remove: Iterable[str]) -> str`, `write_preferences(path: Path, new_text: str, old_text: str) -> None`, and `Config(defaults_path: Path, prefs_path: Path, package_keys: Sequence[str], tristate_keys: Sequence[str] = ())`.
- `Config` methods: `effective(key) -> object`, `source(key) -> str`, `set(key, value) -> bool`, `reset(key) -> bool`, `package_overrides() -> List[Tuple[str, object]]`, `clear_package_overrides() -> List[str]`, `unsupported_keys() -> List[str]`, `reload() -> None`.
- `Config.set` and `Config.reset` return `True` only when the file changed; they write atomically on every change.

- [ ] **Step 1: Write the failing tests**

```python
class ConfigTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = Path(self.tmp.name)
        self.defaults = self.dir / "default.config.yml"
        self.defaults.write_text(
            "dotfiles: true\n"
            "vscode: false\n"
            "agent_python_venv: \"{{ lookup('env', 'HOME') }}/venv\"\n"
            "install_mas_apps:\n  - 1352778147 # Bitwarden\n"
            "sync_casks:\n  - nextcloud\n"
        )
        self.prefs = self.dir / ".setup-options"
        self.package_keys = ("install_mas_apps", "sync_casks")

    def config(self):
        return TOOL["Config"](self.defaults, self.prefs, self.package_keys)

    def test_effective_and_source(self):
        self.prefs.write_text("vscode: true\n")
        cfg = self.config()
        self.assertIs(cfg.effective("vscode"), True)
        self.assertEqual(cfg.source("vscode"), "override")
        self.assertIs(cfg.effective("dotfiles"), True)
        self.assertEqual(cfg.source("dotfiles"), "default")

    def test_set_writes_override_and_preserves_file(self):
        self.prefs.write_text("# keep me\n\ninstall_mas_apps:\n  - 1352778147 # Bitwarden\n# trailing\n")
        cfg = self.config()
        self.assertTrue(cfg.set("dotfiles", False))
        text = self.prefs.read_text()
        self.assertIn("# keep me", text)
        self.assertIn("# trailing", text)
        self.assertIn("dotfiles: false", text)
        self.assertIn("- 1352778147 # Bitwarden", text)

    def test_set_default_removes_override(self):
        self.prefs.write_text("dotfiles: false\n")
        cfg = self.config()
        self.assertTrue(cfg.set("dotfiles", True))
        self.assertNotIn("dotfiles", self.prefs.read_text())
        self.assertEqual(cfg.source("dotfiles"), "default")

    def test_reset_keeps_nearby_comment(self):
        self.prefs.write_text("# about vscode\nvscode: true\n")
        cfg = self.config()
        self.assertTrue(cfg.reset("vscode"))
        self.assertIn("# about vscode", self.prefs.read_text())
        self.assertNotIn("vscode:", self.prefs.read_text())

    def test_noop_does_not_create_file(self):
        cfg = self.config()
        self.assertFalse(cfg.set("dotfiles", True))
        self.assertFalse(self.prefs.exists())

    def test_clear_package_overrides_removes_only_package_keys(self):
        self.prefs.write_text(
            "dotfiles: false\n"
            "sync_casks:\n  - nextcloud\n"
            "install_mas_apps:\n  - 1352778147 # Bitwarden\n"
        )
        cfg = self.config()
        removed = cfg.clear_package_overrides()
        self.assertEqual(set(removed), {"sync_casks", "install_mas_apps"})
        text = self.prefs.read_text()
        self.assertIn("dotfiles: false", text)
        self.assertNotIn("sync_casks", text)
        self.assertNotIn("install_mas_apps", text)
        self.assertTrue((self.dir / ".setup-options.bak").exists())

    def test_unsupported_managed_value_is_not_rewritten(self):
        self.prefs.write_text("dotfiles:\n  nested: true\n")
        cfg = self.config()
        self.assertIn("dotfiles", cfg.unsupported_keys())
        with self.assertRaises(TOOL["ConfigError"]):
            cfg.set("dotfiles", False)
        self.assertIn("nested: true", self.prefs.read_text())

    def test_creates_file_with_header(self):
        cfg = self.config()
        self.assertTrue(cfg.set("vscode", True))
        self.assertTrue(self.prefs.read_text().startswith("# Local overrides"))

    def test_ignore_allowed_for_tristate_keys(self):
        cfg = TOOL["Config"](self.defaults, self.prefs, self.package_keys, ("dotfiles",))
        self.assertTrue(cfg.set("dotfiles", "ignore"))
        self.assertIn("dotfiles: ignore", self.prefs.read_text())
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `python3 -m unittest discover -s tests -p 'test_*.py' -v`
Expected: FAIL because `Config` and `ConfigError` do not exist.

- [ ] **Step 3: Implement the pure writer**

Add `ConfigError(ToolError)` and:

```python
PREFERENCES_HEADER = (
    "# Local overrides for the workstation setup playbook.\n"
    "# Managed by setup-config; unmanaged keys are preserved.\n"
)


def update_preferences_text(text, desired, remove):
    """Return text with only the desired top-level keys replaced/added/removed."""
```

Algorithm:
1. `blocks = split_blocks(text)`.
2. Build output lines by walking blocks. If a block's key is in `remove`, skip it. If it is in `desired`, replace it with `render_key_lines(key, desired[key])` and mark the key handled. Trivia blocks are copied verbatim.
3. For each desired key not handled, append a blank line if the last output line is not blank, then the rendered key lines.
4. Join with `\n`, strip trailing blank lines, and end with exactly one `\n`.

`render_key_lines(key, value)` supports:
- `bool` -> `key: true` / `key: false`
- `"ignore"` -> `key: ignore`
- other `str` -> `key: <json.dumps(value)>`
- `list` -> `key:` plus `  - <item>` lines, using `json.dumps` for strings that are not simple identifiers and bare text otherwise
- anything else -> `raise ConfigError(f"{key}: unsupported value type")`

Add `write_preferences(path, new_text, old_text)`:
- If `old_text` is non-empty and `path.exists()`, `shutil.copy2(path, path.with_name(path.name + ".bak"))`.
- `path.parent.mkdir(parents=True, exist_ok=True)`.
- `mode = stat.S_IMODE(path.stat().st_mode)` if the file exists, else `0o644`.
- `fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=f".{path.name}.")`; write, `flush`, `os.fsync`, close; `os.chmod(tmp, mode)`; `os.replace(tmp, path)`.
- On any exception, unlink `tmp` if it exists and raise `ConfigError(f"could not write {path}: {exc}")`.

- [ ] **Step 4: Implement `Config`**

- The constructor stores `package_keys` and `tristate_keys` (default `()`), then calls `reload()`.
- `reload()` reads `default.config.yml` (raise `ConfigError` if missing/unreadable), reads `~/.setup-options` if present, and stores `self.defaults`, `self.overrides`, and `self.prefs_text`.
- `effective(key)` returns the override when present, otherwise the default.
- `source(key)` returns `"override"` or `"default"`.
- `set(key, value)`:
  - raise `ConfigError` if `key` is not in defaults, if the effective value or the new value is an `UnsupportedValue`, or if the value type does not match: `tristate` keys accept a bool or `"ignore"`; other `bool` keys require a bool; `string` keys require a str.
  - return `False` if `value == self.effective(key)`.
  - compute `desired` overrides: remove `key` when `value == self.defaults[key]`, otherwise set it.
  - call `update_preferences_text` with only the changed keys (`to_set` / `to_remove`) so untouched keys keep their formatting.
  - if the new text equals `self.prefs_text`, return `False`.
  - prepend `PREFERENCES_HEADER` when the old text is empty.
  - call `write_preferences`, then update `self.prefs_text` and `self.overrides`.
  - return `True`.
- `reset(key)` follows the same write path with the key removed from overrides; return `False` when there is no override.
- `package_overrides()` returns `[(key, self.overrides[key]) for key in self.package_keys if key in self.overrides]`.
- `clear_package_overrides()` removes all keys from `package_overrides()` in one write and returns the removed key names.
- `unsupported_keys()` returns the sorted keys whose effective value is an `UnsupportedValue`, so the UI can show the preserved-file banner and mark managed rows read-only.
- A failed write must leave `self.overrides` and `self.prefs_text` unchanged; call `reload()` in the TUI error path.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `python3 -m unittest discover -s tests -p 'test_*.py' -v`
Expected: PASS for `YamlSubsetTests`, `MenuTests`, and `ConfigTests`.

- [ ] **Step 6: Commit**

```bash
git add setup-config tests/test_setup_config.py
git commit -m "Add minimal-override config store for setup-config"
```

---

### Task 4: Apply engine and CLI

**Files:**
- Modify: `setup-config`
- Test: `tests/test_setup_config.py`

**Interfaces:**
- Produces: `find_ansible_playbook(which=shutil.which, is_executable=os.access) -> Optional[str]`, `build_apply_command(executable: str) -> List[str]`, `apply_playbook(repo_root: Path, *, runner=subprocess.run, which=shutil.which, is_executable=os.access, out=print) -> int`, `parse_args(argv=None) -> argparse.Namespace`, `main(argv=None) -> int`.
- `run_tui(config, menu) -> int` is a stub in this task; Task 5 replaces it.

- [ ] **Step 1: Write the failing tests**

```python
from types import SimpleNamespace
from unittest import mock

class FakeTTY:
    def __init__(self, value):
        self.value = value
    def isatty(self):
        return self.value

class ApplyTests(unittest.TestCase):
    def test_build_apply_command(self):
        self.assertEqual(
            TOOL["build_apply_command"]("/x/ansible-playbook"),
            ["/x/ansible-playbook", "-i", "localhost,", "-c", "local", "main.yml"],
        )

    def test_missing_ansible_returns_127(self):
        out = []
        code = TOOL["apply_playbook"](
            ROOT, which=lambda name: None, is_executable=lambda path, mode: False, out=out.append
        )
        self.assertEqual(code, 127)
        self.assertTrue(any("not found" in line for line in out))

    def test_missing_playbook_returns_1(self):
        out = []
        with tempfile.TemporaryDirectory() as tmp:
            code = TOOL["apply_playbook"](
                Path(tmp), which=lambda name: "/fake/ansible-playbook", out=out.append
            )
        self.assertEqual(code, 1)
        self.assertTrue(any("main.yml" in line for line in out))

    def test_apply_uses_repo_root_and_returns_code(self):
        calls = []
        def runner(cmd, **kwargs):
            calls.append((cmd, kwargs))
            return SimpleNamespace(returncode=5)
        code = TOOL["apply_playbook"](
            ROOT, runner=runner, which=lambda name: "/fake/ansible-playbook", out=lambda line: None
        )
        self.assertEqual(code, 5)
        self.assertEqual(calls[0][0], ["/fake/ansible-playbook", "-i", "localhost,", "-c", "local", "main.yml"])
        self.assertEqual(calls[0][1]["cwd"], str(ROOT))

    def test_apply_now_propagates_exit_code(self):
        with mock.patch.dict(TOOL, {"apply_playbook": lambda repo_root: 7}):
            self.assertEqual(TOOL["main"](["--apply-now"]), 7)

    def test_non_tty_interactive_mode_returns_2(self):
        with mock.patch.object(TOOL["sys"], "stdin", FakeTTY(False)):
            with mock.patch.object(TOOL["sys"], "stdout", FakeTTY(True)):
                self.assertEqual(TOOL["main"]([]), 2)

class CliTests(unittest.TestCase):
    def test_help_exits_zero(self):
        with self.assertRaises(SystemExit) as ctx:
            TOOL["main"](["--help"])
        self.assertEqual(ctx.exception.code, 0)

    def test_unknown_argument_exits_two(self):
        with self.assertRaises(SystemExit) as ctx:
            TOOL["main"](["--nope"])
        self.assertEqual(ctx.exception.code, 2)
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `python3 -m unittest discover -s tests -p 'test_*.py' -v`
Expected: FAIL because the apply functions and `main` do not exist.

- [ ] **Step 3: Implement the apply engine**

- `find_ansible_playbook(which=shutil.which, is_executable=os.access)` checks `which("ansible-playbook")` and returns it when non-empty. Otherwise it checks the fixed candidates `/opt/homebrew/bin/ansible-playbook`, `/usr/local/bin/ansible-playbook`, `/usr/bin/ansible-playbook`, and `/home/linuxbrew/.linuxbrew/bin/ansible-playbook` with `is_executable(path, os.X_OK)`. Return the first path that passes.
- `build_apply_command` returns exactly `[executable, "-i", "localhost,", "-c", "local", "main.yml"]`.
- `apply_playbook` first verifies `(repo_root / "main.yml").is_file()`; if not, print an actionable message and return `1`. It then prints `Running: ...` and `Directory: ...`, returns `127` with an actionable message when no binary is found, and otherwise calls `runner(cmd, cwd=str(repo_root), check=False)` and returns its `returncode`. Do not pass `capture_output`; stdin/stdout/stderr stay inherited so sudo prompts work. Catch `OSError` and return `127`.
- Keep `repo_root` passed in; do not read `REPO_ROOT` inside `apply_playbook`.

- [ ] **Step 4: Implement the CLI**

Use `argparse.ArgumentParser(prog="setup-config")` with one flag: `--apply-now` (`action="store_true"`). `parse_args` returns the namespace.

`main(argv=None)`:
1. Check `sys.version_info >= (3, 8)`; otherwise print an error and return `1`.
2. Parse args.
3. If `args.apply_now`, return `apply_playbook(REPO_ROOT)`.
4. If stdin or stdout is not a TTY, print `setup-config: interactive mode requires a terminal. Use --apply-now for non-interactive apply.` to stderr and return `2`.
5. Load defaults with `parse_yaml_subset(DEFAULT_CONFIG.read_text())`, then `load_menu(MENU_FILE, defaults)`, build `tristate_keys = {item.key for category in menu.categories for item in category.items if item.kind == "tristate"}`, then `Config(DEFAULT_CONFIG, PREFERENCES, menu.package_keys, tristate_keys)`.
6. Catch `OSError` and `ToolError`, print `setup-config: <message>` to stderr, return `1`. Task 5 adds `curses.error` to this handler after importing `curses`.
7. Return `run_tui(config, menu)`.

Add a temporary stub:

```python
def run_tui(config, menu):
    raise ToolError("interactive UI is not available in this build")
```

Add the entry point:

```python
if __name__ == "__main__":
    sys.exit(main())
```

- [ ] **Step 5: Run the tests to verify they pass**

Run: `python3 -m unittest discover -s tests -p 'test_*.py' -v`
Expected: PASS for all suites.

Manual check: `python3 setup-config --help` prints usage and exits `0`; `python3 setup-config --nope` exits `2`.

- [ ] **Step 6: Commit**

```bash
git add setup-config tests/test_setup_config.py
git commit -m "Add setup-config apply engine and CLI"
```

### Task 5: Curses UI

**Files:**
- Modify: `setup-config`
- Test: `tests/test_setup_config.py`

**Interfaces:**
- Consumes: `Config`, `MenuItem`, `Menu`, `ListItem`, `expand_home_formula` inputs from Tasks 1–4.
- Produces: `TRISTATE_VALUES`, `cycle_tristate(value) -> object`, `status_label(value) -> str`, `list_label(key: str) -> str`, `format_list(items) -> str`, `expand_home_formula(value: str) -> str`, `normalize_venv_path(value: str) -> str`, `save_venv_value(config: Config, raw: str) -> bool`, `homebrew_available(which=shutil.which, is_executable=os.access) -> bool`, `is_editable(item, config) -> bool`, `item_badges(item, brew_available, is_macos) -> List[str]`, `describe_item(item, config, brew_available, is_macos) -> List[str]`, `removal_summary(item, config) -> List[str]`, `run_tui(config, menu) -> int`.

- [ ] **Step 1: Write the failing helper tests**

```python
class UiHelperTests(unittest.TestCase):
    def test_cycle_tristate_and_labels(self):
        self.assertIs(TOOL["cycle_tristate"](True), "ignore")
        self.assertIs(TOOL["cycle_tristate"]("ignore"), False)
        self.assertIs(TOOL["cycle_tristate"](False), True)
        self.assertEqual([TOOL["status_label"](v) for v in (True, "ignore", False)], ["ON", "SKIP", "OFF"])

    def test_home_formula_and_venv_normalization(self):
        home = str(Path.home())
        self.assertEqual(
            TOOL["expand_home_formula"]("{{ lookup('env', 'HOME') }}/.local/share/default-venv"),
            f"{home}/.local/share/default-venv",
        )
        self.assertEqual(TOOL["normalize_venv_path"]("~/venv"), f"{home}/venv")
        with self.assertRaises(TOOL["ToolError"]):
            TOOL["normalize_venv_path"]("relative/venv")

    def test_homebrew_available_uses_fallbacks(self):
        self.assertTrue(TOOL["homebrew_available"](
            which=lambda name: None,
            is_executable=lambda path, mode: path == "/opt/homebrew/bin/brew",
        ))
        self.assertFalse(TOOL["homebrew_available"](
            which=lambda name: None,
            is_executable=lambda path, mode: False,
        ))

    def test_homebrew_and_macos_badges(self):
        item = TOOL["MenuItem"]("mac_app_store", "Mac App Store", "x", "bool", requires="darwin")
        self.assertIn("needs Homebrew", TOOL["item_badges"](item, False, True))
        self.assertIn("macOS only", TOOL["item_badges"](item, True, False))

    def test_save_default_venv_removes_override(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            defaults = root / "default.config.yml"
            defaults.write_text("agent_python_venv: \"{{ lookup('env', 'HOME') }}/venv\"\n")
            prefs = root / ".setup-options"
            prefs.write_text(f"agent_python_venv: \"{Path.home()}/other\"\n")
            cfg = TOOL["Config"](defaults, prefs, ())
            self.assertTrue(TOOL["save_venv_value"](cfg, "~/venv"))
            self.assertNotIn("agent_python_venv", prefs.read_text())

    def test_format_list_and_removal_summary(self):
        item = TOOL["ListItem"]("1352778147", "Bitwarden")
        self.assertEqual(TOOL["format_list"]([item]), "1352778147 (Bitwarden)")
        self.assertEqual(TOOL["format_list"]([]), "(empty)")

    def test_wrong_type_override_is_read_only(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            defaults = root / "default.config.yml"
            defaults.write_text("dotfiles: true\n")
            prefs = root / ".setup-options"
            prefs.write_text("dotfiles: nope\n")
            cfg = TOOL["Config"](defaults, prefs, ())
            item = TOOL["MenuItem"]("dotfiles", "Dotfiles", "x", "bool")
            self.assertFalse(TOOL["is_editable"](item, cfg))
            text = "\n".join(TOOL["describe_item"](item, cfg, True, True))
            self.assertIn("Read-only", text)
            prefs.write_text("dotfiles:\n  nested: true\n")
            cfg = TOOL["Config"](defaults, prefs, ())
            self.assertFalse(TOOL["is_editable"](item, cfg))

    def test_describe_item_shows_value_source_and_lists(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            defaults = root / "default.config.yml"
            defaults.write_text(
                "install_ai_dev_tools: false\n"
                "ai_dev_tools_formulae:\n  - herdr\n"
                "ai_dev_tools_casks: []\n"
            )
            prefs = root / ".setup-options"
            prefs.write_text("install_ai_dev_tools: ignore\n")
            cfg = TOOL["Config"](defaults, prefs, ())
            item = TOOL["MenuItem"](
                "install_ai_dev_tools", "AI dev tools", "x", "tristate",
                lists=("ai_dev_tools_formulae", "ai_dev_tools_casks"),
            )
            text = "\n".join(TOOL["describe_item"](item, cfg, True, True))
            self.assertIn("Value: SKIP (override)", text)
            self.assertIn("Formulae: herdr", text)

    def test_removal_summary_includes_ai_extras(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            defaults = root / "default.config.yml"
            defaults.write_text(
                "install_ai_dev_tools: false\n"
                "ai_dev_tools_formulae:\n  - herdr\n"
                "ai_dev_tools_casks: []\n"
            )
            cfg = TOOL["Config"](defaults, root / ".setup-options", ())
            item = TOOL["MenuItem"](
                "install_ai_dev_tools", "AI dev tools", "x", "tristate",
                lists=("ai_dev_tools_formulae", "ai_dev_tools_casks"),
                extras=("opencode", "omp", "managed configs", "agent skills"),
                removals=("opencode", "omp", "managed configs"),
            )
            text = "\n".join(TOOL["removal_summary"](item, cfg))
            self.assertIn("herdr", text)
            self.assertIn("opencode", text)
            self.assertIn("omp", text)
            self.assertNotIn("agent skills", text)
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `python3 -m unittest discover -s tests -p 'test_*.py' -v`
Expected: FAIL because the UI helpers do not exist.

- [ ] **Step 3: Implement the helpers**

- `TRISTATE_VALUES = (True, "ignore", False)`; `cycle_tristate` returns the next value, wrapping, and starts at `True` for an unexpected value.
- `status_label` returns `ON`, `SKIP`, or `OFF`; other values fall back to `str(value)`.
- `list_label(key)` maps suffixes: `_formulae` -> `Formulae`, `_casks` -> `Casks`, `_taps` -> `Taps`, `agent_python_packages` -> `Python packages`, `install_mas_apps` -> `Install (MAS)`, `remove_mas_apps` -> `Remove (MAS)`, otherwise `Packages`.
- `format_list` joins `ListItem.value` with an optional ` (comment)`; empty lists render `(empty)`; a non-list value (an unparsed override) renders `(unparsed)`.
- `expand_home_formula` replaces `{{ lookup('env', 'HOME') }}` (with optional whitespace) using `Path.home()`, then expands a leading `~`.
- `normalize_venv_path` strips, expands, rejects empty and relative paths with `ToolError`, and returns `os.path.normpath`.
- `save_venv_value(config, raw)` normalizes, compares with `expand_home_formula(str(config.defaults["agent_python_venv"]))`, calls `config.reset("agent_python_venv")` when equal, otherwise `config.set(...)`.
- `homebrew_available` checks `which("brew")` and then `/opt/homebrew/bin/brew`, `/usr/local/bin/brew`, and `/home/linuxbrew/.linuxbrew/bin/brew` with `is_executable(path, os.X_OK)`; return true when any exists.
- `is_editable(item, config)` returns false for `UnsupportedValue` and for values whose type does not match `item.kind`; otherwise true.
- `item_badges` adds `needs Homebrew` when `item.requires in ("homebrew", "darwin")` and `brew_available` is false, and `macOS only` for `requires == "darwin"` when `is_macos` is false.
- `describe_item` returns wrapped-ready lines: the summary, a blank line, one line per `item.lists` (`"{list_label(key)}: {format_list(config.effective(key))}"`), `"Also: ..."` for extras, `"Value: {status_label or value} ({source})"`, and any badges. When `is_editable` is false, add `Read-only: unsupported YAML structure.` for `UnsupportedValue` or `Read-only: value does not match the expected type.` otherwise, and omit the value line.
- `removal_summary` returns the heading `This group is set to OFF and will remove:`, the same list lines, and `"Also: ..."` for `item.removals or item.extras`. Empty groups say `No packages are currently listed for this group.`

- [ ] **Step 4: Implement the curses app**

Add `import curses` to the script's imports. Add `class SetupConfigApp` with:
- `__init__(config, menu)` storing `screen="main"`, `category_index=0`, `selected=0`, `pending_apply=False`, `brew_available=homebrew_available()`, `is_macos=(sys.platform == "darwin")`.
- `run(stdscr)` setting up colors (`curses.start_color()`, `use_default_colors()` in a `try`, green/yellow/red pairs), `curses.curs_set(0)` in a `try`, `stdscr.keypad(True)`, and the main loop.
- Drawing methods: `_draw_header`, `_draw_list`, `_draw_description`, `_draw_footer`, `_draw_modal`, `_wrap(text, width)`. `_draw_list` renders a viewport and scrolls so the selected row stays visible when the category has more items than the available rows. Category rows show the label plus `status_label(value)` for tristates, `ON`/`OFF` for bools, or the shortened path for strings, with an `*` marker when `config.source(key) == "override"`.
- `_main_items()` returns `[("category", category) ...]`, then `("apply", "Re-apply playbook now")`, an optional `("clear", f"Clear package overrides ({n})…")` when `config.package_overrides()`, and `("quit", "Quit")`.
- `_handle_key(key)`:
  - `KEY_UP`/`KEY_DOWN`/`j`/`k` move the selection with wraparound.
  - Main screen: Enter opens the selected category or runs the action. `apply` and `a` call `_run_apply()` directly. `clear` first calls `_confirm("Remove all package overrides?", lines)` with one `key: value` line per package override (use `format_list` for lists and `(unparsed)` for unsupported values), then calls `config.clear_package_overrides()`; prompt to apply only when keys were removed.
  - Category screen: Space on `tristate` cycles; if the next value is `False` and the current value is not `False`, call `_confirm("Turn this group OFF?", removal_summary(...))` first. Space on `bool` toggles. Enter on `string` opens `_edit_text`.
  - If `is_editable(item, config)` is false, ignore Space, Enter, and `r` for that row; the description explains it is read-only.
  - `r` calls `config.reset(key)` for editable rows.
  - `Esc` returns to the main menu; `q` quits only from the main menu.
  - `a` calls `_run_apply()` directly from any screen.
  - `KEY_RESIZE` redraws.
- After any `config.set`/`reset`/`clear_package_overrides` that returns changed, call `_prompt_apply()`. If it raises `ConfigError`, show `_show_error` and `config.reload()`.
- `_prompt_apply()` draws `Configuration saved. Run the playbook now? [Y] Yes [N] No`. `Y` calls `_run_apply()`; `N` sets `pending_apply=True`.
- `_run_apply()` calls `curses.endwin()`, calls `apply_playbook(REPO_ROOT)` (which prints the command and directory), prints `Exit status: N`, waits for Enter (catching `EOFError` and `KeyboardInterrupt`), then redraws. Set `pending_apply=False` only on exit code 0.
- `_confirm(title, lines)` draws a centered box with the title and wrapped `lines`, accepts `y`/`n`/`Esc`, and returns a bool. If the lines exceed the box height, allow `KEY_UP`/`KEY_DOWN` scrolling while keeping `y`/`n`/`Esc` active.
- `_edit_text(title, initial)` draws a box, supports printable characters, Backspace, Ctrl-U, Enter (return the string), and Esc (return `None`). Validate with `normalize_venv_path`; show an error modal and reopen on `ToolError`. On a valid string, call `save_venv_value(config, text)`; prompt to apply only when it returns `True`.
- `_show_error(message)` draws a centered box and waits for Enter.
- Header shows `Workstation Setup — <repo>` and `[pending apply]` when set. When `config.unsupported_keys()` is non-empty, show `Unparsed overrides preserved: <keys>` on the header or first description line. Footer shows the key hints for the current screen.
- If `maxyx()` is below 18 rows or 60 columns, draw a single centered message and wait for a key instead of the normal layout.
- `run_tui(config, menu)` calls `curses.wrapper(SetupConfigApp(config, menu).run)` and catches `KeyboardInterrupt` returning `130`. Update `main`'s exception handler to include `curses.error`.

- [ ] **Step 5: Run the tests to verify they pass**

Run: `python3 -m unittest discover -s tests -p 'test_*.py' -v`
Expected: PASS for all suites.

- [ ] **Step 6: Manual smoke test**

Run `python3 setup-config` in a terminal at 80×24 and at a wide size. Verify:
- Main menu shows Package groups, System & shell, macOS apps, Re-apply playbook now, and Quit.
- Enter opens each category; descriptions show summaries, package lists, value source, and badges.
- Space cycles a group ON → SKIP → OFF; switching to OFF shows the removal confirmation with packages/extras; cancel leaves the value unchanged.
- Toggle a boolean, decline apply, and confirm `~/.setup-options` changed only for that key; toggle it back and confirm the key disappears.
- Edit `agent_python_venv` to `~/tmp-venv`, save, verify an override; press `r` and verify it is removed.
- Clear package overrides (if present), confirm only package keys are removed and `.bak` exists.
- Resize the terminal and quit with `q`; the terminal is restored.

- [ ] **Step 7: Commit**

```bash
git add setup-config tests/test_setup_config.py
git commit -m "Add curses UI for setup-config"
```

---

### Task 6: Ansible integration, README, and acceptance

**Files:**
- Create: `tasks/setup-config.yml`
- Modify: `main.yml`
- Modify: `README.md`
- Modify: `setup-config` (mode 0755)

**Interfaces:**
- Consumes: the executable `setup-config` from Tasks 1–5.
- Produces: `~/.local/bin/setup-config` symlink managed by Ansible.

- [ ] **Step 1: Create `tasks/setup-config.yml`**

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

- [ ] **Step 2: Import the task in `main.yml`**

Add this as the first entry under `tasks:`:

```yaml
    - name: Install setup-config command
      ansible.builtin.import_tasks: tasks/setup-config.yml
```

- [ ] **Step 3: Update `README.md`**

Append:

````markdown
## Configuration tool

Run `setup-config` to manage package groups and local settings. Changes are
written to `~/.setup-options`; each change offers to apply the playbook.

Apply without opening the TUI:

```sh
setup-config --apply-now
```
````

- [ ] **Step 4: Make the script executable and verify syntax**

Run:

```bash
chmod +x setup-config
ansible-playbook --syntax-check -i localhost, -c local main.yml
```

Expected: syntax check passes.

- [ ] **Step 5: Commit**

```bash
git add tasks/setup-config.yml main.yml README.md setup-config
git commit -m "Install setup-config command from the managed checkout"
```

- [ ] **Step 6: Publish and verify the symlink**

If `~/.setup/setup-config` is not present yet, push the commit to the branch `run-ansible-pull.sh` tracks and run `./run-ansible-pull.sh` so the managed checkout contains the new script. Then run `ansible-playbook -i localhost, -c local main.yml`. Then:

```bash
readlink ~/.local/bin/setup-config
test -x ~/.local/bin/setup-config
~/.local/bin/setup-config --help
```

Expected: the symlink resolves to `~/.setup/setup-config`, is executable, and `--help` prints usage. Run the playbook a second time and confirm the `Link setup-config into ~/.local/bin` task is `ok` (not `changed`).

- [ ] **Step 7: Verify `--apply-now`**

Run:

```bash
~/.local/bin/setup-config --apply-now
echo "exit=$?"
```

Expected: the playbook runs from `~/.setup` and the exit status is `0` (or the playbook's real failure code, with output visible).

---

### Final Acceptance

- [ ] Run `python3 -m unittest discover -s tests -p 'test_*.py' -v`; all tests pass.
- [ ] Run `python3 -c 'compile(open("setup-config").read(), "setup-config", "exec")'`; no syntax errors and no `__pycache__` written.
- [ ] Confirm `setup-config` imports only the standard library: `grep -E '^(import|from) ' setup-config`.
- [ ] Walk the acceptance criteria in the spec (1–10), including the TUI manual checks, minimal-override diff, AI removal confirmation, `--apply-now` exit code, Linux-without-Homebrew badges, and symlink idempotency.
- [ ] `git status` is clean apart from intentionally untracked files; if acceptance found a defect, fix it, rerun the relevant tests, and commit the fix.

