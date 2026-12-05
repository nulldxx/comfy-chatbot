# node_modules is no longer tracked (#19)

2,734 files under `node_modules/` were committed although `.gitignore` listed the
directory, so `npm install` dirtied the working tree.

They are removed from the index. `package-lock.json` pins the versions, and both CI
workflows that need them already run `npm ci`. The Dockerfile and the release image
never used the directory. `scripts/lint` no longer needs to exclude it when it looks
for shell scripts.

- Run `npm ci` after cloning, and after pulling this change into an existing checkout
  (the pull removes the committed copy).
- Switching to a commit from before this change brings the committed copy back, and
  switching forward removes it again.
- History is unchanged, so the repository is no smaller to clone.
