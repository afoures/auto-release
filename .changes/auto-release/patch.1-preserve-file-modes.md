- Preserve file modes and symlinks on GitHub release branches

  Every file on the release branch used to be rewritten as a regular, non-executable file, so
  merging a release PR dropped executable bits and broke symlinks. Only the files changed by the
  release are now sent, and updated or moved files keep their executable bit.

  Very large repositories are handled too: GitHub truncates their full file listing, which could
  leave consumed change files on the release branch. Only the directories touched by the release
  are now listed.
