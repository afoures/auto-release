- Fix `--content` examples that failed when the change starts with a bullet

  The docs and the generated skill now use `--content=<text>`, since a detached value starting with
  `-` is rejected. Re-run `auto-release generate-skill <skills-dir>` to refresh an existing skill.
  Invalid arguments now print a short error instead of a stack trace.