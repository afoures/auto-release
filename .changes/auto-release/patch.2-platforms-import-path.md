- Fix the import path of `github` and `gitlab` in the docs

  The README, the configuration docs and the missing `git` platform error pointed to
  `@afoures/auto-release/providers`, which does not exist. They now use
  `@afoures/auto-release/platforms`.
