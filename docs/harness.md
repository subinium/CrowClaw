# Agent harness (v0.10.0)

The harness is everything wrapped around the model on every turn: who the agent
is, the order of its system prompt, which models it falls back to, which skills
and tools it can reach, which MCP servers are live, and which preset bundles are
available. In CrowClaw the harness is **one plain JSON document**. Edit it as
blocks in the dashboard (`#harness`), or export it, edit it in a text editor,
and import it back.

Nothing in the document is a secret. Provider API keys, tokens and MCP
credentials stay in `runtime-config.json` / the environment and never appear in
the harness, its diffs or its exports.

## Where it lives

| What | Where |
| --- | --- |
| Harness settings (order, pins, chains, custom toolsets) | `runtime-config.json`, `harness` key |
| Identity, generation and loop settings | `runtime-config.json`, `agentConfig` key |
| Presets (in display order) | `runtime-config.json`, `configPresets` key |
| Skills created through the API | `<dataDir>/skills/learned/` (`FileSkillStore`) |

The document served by `/api/harness` is built from these. Values equal to the
defaults are stored as absent, so an untouched install keeps a small config file.

## Document format

```jsonc
{
  "version": 1,
  "identity": { "name": "Crow", "systemPrompt": "You are a careful research assistant." },
  "prompt": {
    "sections": [
      { "id": "persona",  "label": "Persona", "enabled": true },
      { "id": "system",   "label": "System prompt", "enabled": true },
      { "id": "base",     "label": "Entrypoint prompt and safety notices", "enabled": true, "locked": true },
      { "id": "agent",    "label": "Agent role", "enabled": true },
      { "id": "runtime",  "label": "Runtime context", "enabled": true },
      { "id": "language", "label": "Response language", "enabled": true },
      { "id": "guidance", "label": "Reasoning guidance", "enabled": false },
      { "id": "tools",    "label": "Tool list", "enabled": true }
    ]
  },
  "models": {
    "primary": "gpt-4o",
    "fallbackChain": ["gpt-4o-mini", "anthropic:claude-sonnet-4-20250514", "fallback"]
  },
  "skills": [
    { "slug": "web-research", "name": "Web research", "source": "builtin", "enabled": true, "pinned": true, "priority": 0 }
  ],
  "tools": {
    "activeToolset": "research-lite",
    "toolsets": [
      { "name": "research-lite", "description": "Search and read only", "tools": ["web.search", "web.fetch"], "builtIn": false }
    ],
    "disabled": ["shell.exec"]
  },
  "mcp": [{ "name": "github", "enabled": true, "order": 0 }],
  "presets": [
    {
      "name": "research", "order": 0, "toolset": "research-lite",
      "skills": ["web-research"], "mcp": ["braveSearch"],
      "model": null, "tools": [], "systemPromptAppend": "Cite sources."
    }
  ],
  "activePreset": null,
  "agent": {
    "temperature": null, "maxTokens": null, "maxToolIterations": 12,
    "concurrentToolCalls": false, "synthesizeOnExhaustion": true,
    "maxToolResultLength": 2000, "requireApprovalForDangerousTools": true
  }
}
```

`label`, `locked`, `priority`, `order`, `source`, `always` and `builtIn` are
**output only**. They describe the document and are ignored on input.

## Ordering semantics

Order is always the array order. To move something, move the entry.

- **Prompt sections** render in the listed order. Disabled sections are left
  out. `base` is locked on because it carries the entrypoint prompt plus the
  runtime's injection warnings, plan directive and tool guidance. You can move it
  but not disable it. Unknown ids are dropped, and missing ids are put back after
  their nearest default neighbour.
- **Skills**: always-on skills come first, then pinned skills, then the rest
  in list order. This order decides which skills survive the prompt token
  budget. Skills you leave out of the list keep their place after the listed
  ones.
- **Fallback chain** is tried top to bottom when the primary model fails.
  Each entry is one of:
  - a model id (`gpt-4o-mini`): the primary provider with that model.
  - `provider:model` (`anthropic:claude-sonnet-4-20250514`): a different
    provider family. It reuses the credentials of any configured slot of that
    family. If no slot has credentials, the entry fails and the next one is tried.
  - a slot name (`fallback`, `fast`, `vision`, `compression`): that configured
    provider slot.

  With no chain saved, the legacy behaviour applies: the `fallback` slot is used
  if it is configured.
- **MCP servers**: the order is used for display here and in presets. A
  disabled server is disconnected, and presets skip it when they are applied.
- **Presets**: listed order is the display order. The list is authoritative,
  so a preset you remove from the document is deleted (and so are deleted
  default presets, which stay deleted after a restart).
- **Custom toolsets**: the list is authoritative, and a toolset's `tools`
  order is preserved. Built-in toolsets are read-only.

## Runtime effects

- **Model precedence**: request override, then active preset `model`, then
  `models.primary`, then the provider default. The complexity router (fast slot)
  only runs when none of these is set.
- **Identity**: `name` and `systemPrompt` (plus the active preset's
  `systemPromptAppend`) render in the `system` section. A non-empty
  `systemPrompt` replaces the entrypoint's default prompt.
- **Presets** apply their toolset, skills, MCP servers, extra `tools` (which
  are re-enabled when they were disabled), `model` and `systemPromptAppend`.
- **Agent loop**: `temperature`/`maxTokens` are sent with every provider
  request. `maxToolIterations`, `concurrentToolCalls`, `synthesizeOnExhaustion`
  and `maxToolResultLength` configure the loop.
- **Approval gate**: `requireApprovalForDangerousTools: false` only takes
  effect when the runtime also starts with `CROWCLAW_ALLOW_UNGATED_TOOLS=1`
  (or `true`). Without that variable the gate stays on. Either way a warning is
  logged once, so a dashboard toggle alone can never silently remove the gate.

## Editing by hand

```bash
# Export (or use Export in the dashboard)
curl -s -H "authorization: Bearer $CROWCLAW_DASHBOARD_TOKEN" \
  http://localhost:3117/api/harness/export > harness.json

# ...edit harness.json...

# Preview: validation result plus a diff, nothing is written
curl -s -X POST -H "authorization: Bearer $CROWCLAW_DASHBOARD_TOKEN" -H "content-type: application/json" \
  --data-binary @harness.json "http://localhost:3117/api/harness/import?dryRun=1"

# Apply
curl -s -X POST -H "authorization: Bearer $CROWCLAW_DASHBOARD_TOKEN" -H "content-type: application/json" \
  --data-binary @harness.json http://localhost:3117/api/harness/import
```

Validation errors block the write and point at the field
(`presets[1].toolset: Unknown toolset "x"`). Warnings, for example an unknown
skill that is kept for when it appears, do not block it.

## API

All mutations require dashboard auth, the same as other config writes.

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/api/harness` | The document, with an `etag` header |
| PUT | `/api/harness` | Full replace. Send `If-Match: <etag>`; a stale etag returns `409 HARNESS_CONFLICT` |
| PATCH | `/api/harness` | `{ "ops": [...] }`, see below. Also honours `If-Match` |
| POST | `/api/harness/validate` | Always 200: `{ valid, errors, warnings, diff?, document? }` |
| GET | `/api/harness/export` | Download as `crowclaw-harness-YYYY-MM-DD.json` |
| POST | `/api/harness/import` | Same as PUT; `?dryRun=1` validates and diffs only |

Successful writes return `{ ok, document, diff: { changes, summary }, warnings }`.
Failures use `{ ok: false, error: { code, message }, errors, warnings }`. The
codes are `HARNESS_INVALID`, `HARNESS_PATCH_INVALID`, `HARNESS_CONFLICT`,
`INVALID_JSON` and `BODY_TOO_LARGE` (the limit is 1 MiB).

On PUT, every block must be present except `activePreset`. Scalars left out
inside `identity`, `models` and `agent` keep their current value.

`POST /api/config` now returns `501 NOT_IMPLEMENTED` with `see: "/api/harness"`.
`POST /api/config/agent` still works and validates its body strictly.

### PATCH ops

Paths are JSON pointers. A list segment matches by `id`, `slug` or `name`
first, then by index. Escape `/` as `~1` and `~` as `~0`.

```json
{ "ops": [
  { "op": "move",   "path": "/prompt/sections", "key": "tools", "to": 0 },
  { "op": "toggle", "path": "/prompt/sections/guidance/enabled" },
  { "op": "set",    "path": "/skills/web-research/pinned", "value": true },
  { "op": "add",    "path": "/models/fallbackChain", "value": "gpt-4o-mini", "index": 0 },
  { "op": "remove", "path": "/tools/disabled/shell.exec" }
] }
```

`move` takes `key` (or a numeric `from`) and `to`. `toggle` flips a boolean, or
sets it to `value` when given. The patched document is validated like a PUT
before anything is written.

## Dashboard studio

`#harness` shows the document as blocks: Identity, Prompt sections, Models,
Skills, Tools, MCP servers, Presets and Agent loop.

- Drag a handle to reorder, or use the keyboard: Space/Enter picks an entry up,
  the arrow keys move it, Space/Enter drops it and Escape cancels. Each step is
  announced to screen readers.
- **Edit** opens a block in the inspector for inline editing: identity text,
  slot models, custom toolsets and their tool order, per-tool toggles, and preset
  bundles (create, duplicate, delete).
- Edits stay in a local draft. The top bar shows whether there are unsaved
  changes. **Save** (or Ctrl/Cmd+S) validates, then PUTs with `If-Match`.
  **Revert** drops the draft.
- **Raw JSON** edits the same document as text. It is validated as you type,
  and Save shows a diff for confirmation before writing.
- **Export** downloads the document, including unsaved studio edits. **Import**
  shows the diff and asks for confirmation before applying.
