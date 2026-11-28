---
"@cosyte/pathways": patch
---

`pathways --help` and the command reference now list every action `pathways audit --action` takes, adding `batch`, `engine-start`, `engine-stop` and `unclean-shutdown`, which the audit log already recorded and the filter already accepted.

The doc comment of `Format` now lists `xml`, and the entry point's summary no longer keeps a hand-written list of its value exports.
