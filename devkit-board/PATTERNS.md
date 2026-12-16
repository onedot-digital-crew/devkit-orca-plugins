# Orca Board: patterns

Every Board tab is built from these five patterns, using only components from Orca's plugin UI kit
(`import … from 'orca'`; types in `Orca.app/Contents/Resources/plugins/declarative/orca-components*.d.ts`).
No own colours, fonts or CSS: the kit follows the Orca theme.

Reference example: the Issues tab as approved by the owner on 2026-12-16 (#4733, Pen frame `3015`):
filter chips "Alle 24 · bug 7 · enhancement 9"; groups "Läuft 1" (row with the worker line in accent),
"Startklar 5" (hint "Starten legt einen Task an", button "Starten", then "6 weitere anzeigen"),
"Braucht dich 2" (warning icon, button "Öffnen") and a closed "Zu prüfen 8 · Coordinator sortiert ein".
Pen is used only for a new kind of view that these patterns do not cover. A tab built from this page is
accepted with a screenshot of the real Board panel at 400 px width, not with a Pen draft.

## 1. Group with count

A tab is a stack of groups, ordered by urgency: what needs the owner first, then what runs, then
what is ready, then everything quiet.

- Heading: `<Text weight="semibold">Braucht dich</Text>` plus `<Badge tone=…>{count}</Badge>` in a `Row justify="between"`.
- Optional one-line hint under it: `<Text size="xs" muted>`.
- An empty group is not drawn. A whole tab with nothing in it shows one `EmptyState` with an icon and one sentence.
- Quiet or finished items go in a closed `<Collapsible title="Fertig oder ruhig · {n}">` at the end.
- More than 5 rows: show 5, then a `Button variant="ghost" size="xs"` "{n} weitere anzeigen".

## 2. List row

One row per item (issue, spec, worker). Built from `Box direction="row" gap="sm" align="start"`.

- Left: status icon (`IconName`, tone by state, see 5).
- Middle `Box grow`: title as `<Text size="sm" weight="medium">`, at most 2 lines; below it one meta line
  `<Text size="xs" muted>` with number, type `Badge` and `RelativeTime`. A running worker adds one
  `<Text size="xs" tone="accent">` line.
- Right, own column (`Box shrink={false}`): at most one action, `Button size="xs" variant="outline" icon=… tooltip=…`.
  Secondary actions are `IconButton` with `label`.
- Do not use `ListItem onPress` when the row has a button: the whole row then becomes the press target.

## 3. Card

For a single object with several facts (coordinator, a running worker, a setting group).

- `<Box border radius="md" padding="sm" gap="sm" background="card">`, title row with `Badge` right.
- Facts as `KeyValue` or short `Text size="sm"` lines, never a paragraph.
- A question for the owner is a `Callout tone="warning"` inside the card.
- Progress steps as `Progress` or a `Row` of `Badge`s (Umsetzen, Review, CI, Merge).
- Buttons in one `Row justify="end"` at the bottom.

## 4. Filter chips

Filters sit in one row under the tab heading: `Row gap="xs" wrap`, each chip a
`Button size="xs" variant={active ? 'solid' : 'ghost'}` with the count in the label ("bug 7").
"Alle" comes first. No dropdown for fewer than 6 filters.

## 5. Tones, texts and tooltips

| State | Tone | Icon |
|---|---|---|
| Needs the owner | `warning` | `bell` or `agent` |
| Running | `accent` | `play` or `Spinner` |
| Ready, done, merged | `success` | `check` |
| Failed, blocked | `danger` | `error` |
| Quiet, info | `neutral` | `info` |

- Texts are German, short and in the owner's words: "Starten", "Öffnen", "Braucht dich", not "Execute workflow".
- Every button and icon has a `tooltip` of at most 8 words that says what happens: "Legt einen Task für dieses Issue an".
- Saving or starting shows a result `Callout` (`success` or `danger`) with one sentence; loading shows `Skeleton`,
  never an empty tab. A failed reload keeps the last good data and shows a `warning` `Callout` above it.
