# Plan: stop tracking node_modules (#19)

`node_modules` is listed in `.gitignore` but 2,734 files under it are committed.

1. Check that nothing relies on the committed copy: scripts, Dockerfile, workflows.
2. `git rm -r --cached node_modules`.
3. Drop the `':!node_modules'` pathspec in `scripts/lint` and fix the `.gitignore`
   comment.
4. Verify in a fresh clone: `npm ci`, `npm run test:js`, `./scripts/lint`.

History is not rewritten. Existing checkouts lose the directory on their next pull
and need `npm ci`.
