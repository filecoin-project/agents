# A second Markdown file

Links between files work. Go back to the [README](../README.md), or open the
[source file](../src/retrieve.ts).

## Inline code and a table

Use `Preview` and `Source` in the toolbar to switch between this page and its
text.

| Viewer | Reads by range |
| --- | --- |
| Video and audio | Yes |
| PDF | Yes |
| Image | No |

## A small state machine

```mermaid
stateDiagram-v2
  [*] --> Finding
  Finding --> Fetching: provider found
  Finding --> Failed: no provider
  Fetching --> Verified: block matches
  Fetching --> Fetching: next provider
  Verified --> [*]
```
