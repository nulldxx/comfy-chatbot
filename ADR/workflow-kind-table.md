# ADR: workflow types come from a single table (#16)

## Context

Adding a workflow type meant editing eight listing routes, seven one-line listers,
two constants per type plus `WORKFLOW_KIND_DIRS` in `config.py`, sixteen hand-written
picker commands, a second descriptor list for the `/workflows` table, eight template
variables and eight near-identical rows in the `/settings` summary.

## Decision

Two tables, one per language, keyed by the same kind names.

- **Server**: `config.WORKFLOW_KINDS` holds a frozen `WorkflowKind(key, label,
  directory, default)` per kind. The folder is the key under `COMFY_WORKFLOW_DIR`, and
  `listing_url` follows from the key. Listing routes are registered in a loop, each
  behind `login_required`. `catalogue.list_workflows(kind)` is the only lister.
- **Client**: `static/js/workflow_types.js` holds the descriptors, including all the
  wording, so messages stay as they were. It imports nothing, so `state.js` can generate
  the session settings from it. `activeWorkflow(kind)` replaces the repeated
  `state.currentXWorkflow || DEFAULT_X_WORKFLOW`.
- The template passes one `DEFAULT_WORKFLOWS` object, built from the server table.

The client list is written out rather than served by the API: it is mostly wording, and
the modules need it before any request returns. A test checks that both tables name the
same kinds.

## Consequences

- A new kind is one entry per side. The URL-map and settings tests pin existing names,
  so each gains a line too.
- Listing URLs, responses, session keys and environment variables are unchanged.
- Small visible changes: every picker command now echoes the typed line (only the t2i
  and face-detail ones did when opening the picker), and `/settings` lists the eight
  workflow rows together, ahead of the t2v and privacy mode rows.
