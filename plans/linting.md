# Plan: linting locally and in CI

CI only runs tests, plus `py_compile` on two files. Add real linting and make it pass.

1. **Ruff** — `pyproject.toml`, explicit rules `E4,E7,E9,F,B`, target py311; version
   pinned in `requirements-dev.txt`.
2. **ESLint 9** — flat `eslint.config.js` over `static/js` and `tests/js`; the
   `DEFAULT_*` globals are read from `templates/index.html`; `npm run lint`.
3. **ShellCheck** at warning severity over every shell script.
4. **One entry point**, `scripts/lint`, used by `scripts/test-all` and by a reusable
   `lint.yml` workflow that both Build Check and the release build call. The release
   image and `.deb` jobs depend on it.
5. **Fix all findings.** `B023` sites are reviewed individually, not suppressed.
