# Linting locally and in CI

## Context

CI ran the tests, and its only static check was `py_compile` on two files.

## Decision

- **Ruff** (`pyproject.toml`): `E4,E7,E9,F,B`, listed explicitly because ruff's defaults
  change between versions; target py311; pinned in `requirements-dev.txt`. It includes
  the extensionless `packaging/agent/archive-agent`.
- **ESLint 9** (`eslint.config.js`): recommended rules over `static/js` and `tests/js`.
  The `DEFAULT_*` globals are read from `templates/index.html`. Empty `catch` blocks and
  `_`-prefixed unused names are allowed.
- **ShellCheck** at warning severity, over every tracked file with a shell shebang.
- **`scripts/lint`** is the one entry point, used by `scripts/test-all` and by
  `.github/workflows/lint.yml`. Build Check and the release workflow both call that, and
  the release image and `.deb` jobs depend on it.

## Findings fixed

- `B023` (closures over loop variables in `generation_service.py`): none was a live bug,
  since `run_stage` calls the closure before the loop advances. They are now
  `functools.partial`, which binds at creation. Arguments are therefore evaluated once,
  before the retry loop.
- `B904`: re-raises now chain explicitly.
- `_AppFixture` in `tests/test_app_routes.py` defined `setUp`/`tearDown` twice; the dead
  first pair is gone.
- Unused imports and variables, and ambiguous `l` names.

## Not done

- No Python type checking (Pyright reported a handful of `Optional` errors).
- `node_modules/` is still tracked in git. It is now ignored for new files only.
