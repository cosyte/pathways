---
"@cosyte/pathways": patch
---

`VERSION` is now typed `string`, where it was the literal type of the release (`"0.0.5"`), so a caller's own types no longer change with every release; its value is unchanged.

The package's `homepage` on npm is now its page on the docs site, `https://docs.cosyte.com/pathways`, where it was the GitHub README.
