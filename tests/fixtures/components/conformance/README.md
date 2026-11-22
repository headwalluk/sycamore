# Component conformance fixtures

Three helper zips, and `expected.json` with each one's literal hashes: the zip's own
SHA-256 (`zip_sha256`), the content hash (`content_hash`), the hash of the canonical zip
the hub would store and serve for it (`asset_sha256`), and each file's path, executable
flag, SHA-256 and size.

| Zip                    | What it covers                                                         |
| ---------------------- | ---------------------------------------------------------------------- |
| `plain.zip`            | A plain helper, deflated, no folder entries                            |
| `folders-reversed.zip` | Folder entries, files in reverse order, stored, with Unix modes        |
| `nested.zip`           | Nested folders, an executable outside `bin/`, a file with CRLF endings |

The hub's `tests/components-conformance.test.ts` checks the zips against these values, and
Sycamore copies the set into its own tests and checks against the same ones. If either side
changes how a hash is computed, both suites fail.

`generate.ts` made them. Rerun it only to add a fixture, and never to make a failing test
pass: a changed value means a changed hash, which every installed component would then fail.
