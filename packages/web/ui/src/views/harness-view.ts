/**
 * Harness studio (#harness) — the agent harness as rearrangeable blocks.
 *
 * Reads and writes one JSON document through /api/harness. Edits happen on a
 * local draft (drag to reorder, toggles, inline forms); Save sends a full PUT
 * guarded by If-Match, Revert restores the last saved document. Raw JSON mode
 * edits the same document as text with live server validation and a diff
 * review before saving. Export/Import move the document in and out as a file.
 */
import { LitElement, html, css, nothing, type TemplateResult } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import { api, ApiError } from '../lib/api.js';
import { getCurrentLocale, useT, type Locale, type TranslationKey } from '../lib/i18n.js';
import { showToast } from '../components/toast.js';
import { moveItem, type ReorderDetail, type SortableListStrings } from '../components/sortable-list.js';
import '../components/sortable-list.js';

// ---------------------------------------------------------------------------
// Document types (mirror of runtime-node/src/harness.ts)
// ---------------------------------------------------------------------------

export interface HarnessPromptSection { id: string; label: string; enabled: boolean; locked?: boolean }
export interface HarnessSkill { slug: string; name: string; source: string; enabled: boolean; pinned: boolean; priority: number | null; always?: boolean }
export interface HarnessToolset { name: string; description?: string; tools: string[]; builtIn: boolean }
export interface HarnessMcpServer { name: string; enabled: boolean; order: number }
export interface HarnessPreset {
  name: string;
  description?: string;
  order: number;
  toolset: string | null;
  skills: string[];
  mcp: string[];
  model: string | null;
  tools: string[];
  systemPromptAppend: string | null;
}
export interface HarnessAgentSettings {
  temperature: number | null;
  maxTokens: number | null;
  maxToolIterations: number;
  concurrentToolCalls: boolean;
  synthesizeOnExhaustion: boolean;
  maxToolResultLength: number;
  requireApprovalForDangerousTools: boolean;
}
export interface HarnessDocument {
  version: 1;
  identity: { name: string; systemPrompt: string };
  prompt: { sections: HarnessPromptSection[] };
  models: { primary: string | null; fallbackChain: string[]; fast?: string; vision?: string };
  skills: HarnessSkill[];
  tools: { activeToolset: string | null; toolsets: HarnessToolset[]; disabled: string[] };
  mcp: HarnessMcpServer[];
  presets: HarnessPreset[];
  activePreset: string | null;
  agent: HarnessAgentSettings;
}

interface HarnessIssue { path: string; message: string }
interface ValidationResponse {
  valid: boolean;
  errors: HarnessIssue[];
  warnings: HarnessIssue[];
  diff?: { summary: string[]; changes: unknown[] };
}
interface ToolInfo { name: string; description?: string; dangerLevel?: string }

export type BlockId = 'identity' | 'prompt' | 'models' | 'skills' | 'tools' | 'mcp' | 'presets' | 'agent';
const BLOCKS: BlockId[] = ['identity', 'prompt', 'models', 'skills', 'tools', 'mcp', 'presets', 'agent'];

const SECTION_DESCRIPTIONS: Record<string, string> = {
  persona: 'Active persona files (identity, soul, procedures, user).',
  system: 'Identity name, system prompt, and the active preset append.',
  base: 'Entrypoint prompt plus runtime safety notices.',
  agent: 'Agent preset role, goal and backstory.',
  runtime: 'Runtime, session, workspace and user ids.',
  language: 'Response language directive for the UI locale.',
  guidance: 'Tool-use reasoning guidance.',
  tools: 'Alphabetical tool list (first 24).',
};

// ---------------------------------------------------------------------------
// Pure helpers (exported for tests)
// ---------------------------------------------------------------------------

export function cloneDoc<T>(doc: T): T {
  return JSON.parse(JSON.stringify(doc)) as T;
}

/**
 * Equality for dirty tracking. Skill `priority` is derived by the server from
 * position (and nulled when the order is the natural one), so it is ignored.
 */
export function docsEqual(a: unknown, b: unknown): boolean {
  const strip = (key: string, value: unknown) => (key === 'priority' ? undefined : value);
  return JSON.stringify(a, strip) === JSON.stringify(b, strip);
}

/** Mirror the runtime order: always-on first, pinned next, then list position. */
export function normalizeSkillOrder(skills: HarnessSkill[]): HarnessSkill[] {
  const ordered = [
    ...skills.filter((s) => s.always),
    ...skills.filter((s) => !s.always && s.pinned),
    ...skills.filter((s) => !s.always && !s.pinned),
  ];
  return ordered.map((s, index) => ({ ...s, priority: index }));
}

export function reindexOrder<T extends { order: number }>(list: T[]): T[] {
  return list.map((item, order) => ({ ...item, order }));
}

/** First free name of the form `base`, `base-2`, `base-3`, ... */
export function uniqueName(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  const stem = base.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 56) || 'item';
  if (!used.has(stem)) return stem;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${stem}-${i}`;
    if (!used.has(candidate)) return candidate;
  }
  return `${stem}-${Date.now()}`;
}

function isHarnessRoute(): boolean {
  return location.hash.slice(1).split('/')[0] === 'harness';
}

// ---------------------------------------------------------------------------
// View
// ---------------------------------------------------------------------------

@customElement('crowclaw-harness-view')
export class CrowClawHarnessView extends LitElement {
  static styles = css`
    :host { display: block; height: 100%; overflow: auto; color: var(--text); font-family: var(--font-sans); }
    .hv { display: flex; flex-direction: column; gap: var(--sp-4); padding: var(--sp-5); max-width: 1400px; margin: 0 auto; }
    .top { display: flex; flex-wrap: wrap; align-items: center; gap: var(--sp-3); position: sticky; top: 0; z-index: 5; padding: var(--sp-3) 0; background: var(--bg); border-bottom: 1px solid var(--border); }
    .title { display: flex; flex-direction: column; gap: 2px; margin-right: auto; min-width: 0; }
    .title h2 { margin: 0; font-size: var(--text-xl); letter-spacing: -0.01em; }
    .title p { margin: 0; color: var(--text-muted); font-size: var(--text-sm); }
    .status { display: inline-flex; align-items: center; gap: var(--sp-2); font-size: var(--text-sm); color: var(--text-muted); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--success); }
    .dot.dirty { background: var(--warn); }
    .actions { display: flex; flex-wrap: wrap; gap: var(--sp-2); align-items: center; }
    button, .btn {
      font: inherit; font-size: var(--text-sm); color: var(--text); background: var(--surface-1);
      border: 1px solid var(--border); border-radius: var(--radius-sm); padding: var(--sp-1) var(--sp-3);
      min-height: 32px; cursor: pointer; transition: border-color var(--duration-fast) var(--ease-spring), background var(--duration-fast) var(--ease-spring);
    }
    button:hover:not(:disabled), .btn:hover { border-color: var(--border-strong); background: var(--surface-2); }
    button:focus-visible, input:focus-visible, select:focus-visible, textarea:focus-visible, .btn:focus-within { outline: 2px solid var(--accent); outline-offset: 1px; }
    button:disabled { opacity: 0.5; cursor: not-allowed; }
    button.primary { background: var(--accent); border-color: var(--accent); color: var(--on-accent); }
    button.primary:hover:not(:disabled) { background: var(--accent-hover); border-color: var(--accent-hover); }
    button.ghost { background: transparent; border-color: transparent; color: var(--text-muted); }
    button.ghost:hover:not(:disabled) { color: var(--text); }
    button.danger { color: var(--error); }
    button.small { min-height: 26px; padding: 0 var(--sp-2); font-size: var(--text-xs); }
    .segmented { display: inline-flex; border: 1px solid var(--border); border-radius: var(--radius-sm); overflow: hidden; }
    .segmented button { border: none; border-radius: 0; min-height: 30px; }
    .segmented button[aria-pressed='true'] { background: var(--accent-soft); color: var(--accent); }
    .file-input { position: absolute; width: 1px; height: 1px; opacity: 0; pointer-events: none; }

    .layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(300px, 400px); gap: var(--sp-4); align-items: start; }
    .blocks { display: grid; grid-template-columns: repeat(auto-fill, minmax(340px, 1fr)); gap: var(--sp-4); }
    .block { background: var(--surface-1); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: var(--sp-4); display: flex; flex-direction: column; gap: var(--sp-3); min-width: 0; }
    .block.selected { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
    .block header { display: flex; align-items: center; gap: var(--sp-2); }
    .block h3 { margin: 0; font-size: var(--text-base); font-weight: 600; }
    .block header .meta { color: var(--text-muted); font-size: var(--text-xs); margin-left: auto; }
    .inspector { position: sticky; top: 72px; background: var(--surface-1); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: var(--sp-4); display: flex; flex-direction: column; gap: var(--sp-3); max-height: calc(100vh - 120px); overflow: auto; }
    .inspector h3 { margin: 0; font-size: var(--text-base); }
    .muted { color: var(--text-muted); font-size: var(--text-sm); }
    .hint { color: var(--text-muted); font-size: var(--text-xs); line-height: 1.5; margin: 0; }
    .mono { font-family: var(--font-mono); font-size: var(--text-xs); color: var(--text-muted); }
    .row { display: flex; align-items: center; gap: var(--sp-2); min-width: 0; }
    .row .grow { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .stack { display: flex; flex-direction: column; gap: var(--sp-1); min-width: 0; }
    .tag { display: inline-block; padding: 1px var(--sp-1); border: 1px solid var(--border); border-radius: var(--radius-sm); font-family: var(--font-mono); font-size: 10px; color: var(--text-muted); white-space: nowrap; }
    .tag.accent { color: var(--accent); border-color: var(--accent); background: var(--accent-soft); }
    label.field { display: flex; flex-direction: column; gap: var(--sp-1); font-size: var(--text-sm); color: var(--text-muted); }
    input[type='text'], input[type='number'], input[type='search'], select, textarea {
      font: inherit; font-size: var(--text-sm); color: var(--text); background: var(--surface-2);
      border: 1px solid var(--border); border-radius: var(--radius-sm); padding: var(--sp-1) var(--sp-2); min-height: 32px; width: 100%; box-sizing: border-box;
    }
    textarea { min-height: 140px; resize: vertical; line-height: 1.5; }
    textarea.raw { font-family: var(--font-mono); font-size: var(--text-xs); min-height: 60vh; white-space: pre; tab-size: 2; }
    .switch { display: inline-flex; align-items: center; gap: var(--sp-2); font-size: var(--text-sm); color: var(--text-muted); cursor: pointer; }
    .switch input { appearance: none; width: 32px; height: 18px; border-radius: 9px; background: var(--border-strong); position: relative; cursor: pointer; margin: 0; flex: 0 0 auto; transition: background var(--duration-fast) var(--ease-spring); }
    .switch input::after { content: ''; position: absolute; top: 2px; left: 2px; width: 14px; height: 14px; border-radius: 50%; background: var(--surface-1); transition: transform var(--duration-fast) var(--ease-spring); }
    .switch input:checked { background: var(--accent); }
    .switch input:checked::after { transform: translateX(14px); }
    .switch input:disabled { opacity: 0.5; cursor: not-allowed; }
    .checks { display: flex; flex-direction: column; gap: var(--sp-1); max-height: 220px; overflow: auto; padding: var(--sp-2); border: 1px solid var(--border); border-radius: var(--radius-sm); background: var(--surface-2); }
    .checks label { display: flex; align-items: center; gap: var(--sp-2); font-size: var(--text-sm); color: var(--text); }
    .issues { border-radius: var(--radius-md); padding: var(--sp-3); border: 1px solid var(--border); background: var(--surface-2); font-size: var(--text-sm); }
    .issues h4 { margin: 0 0 var(--sp-2); font-size: var(--text-sm); }
    .issues ul { margin: 0; padding-left: var(--sp-4); display: flex; flex-direction: column; gap: 2px; }
    .issues.error { border-color: var(--error); }
    .issues.error h4 { color: var(--error); }
    .issues.warn h4 { color: var(--warn); }
    .issues code { font-family: var(--font-mono); font-size: var(--text-xs); color: var(--text-muted); }
    .raw-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(280px, 380px); gap: var(--sp-4); align-items: start; }
    .empty { color: var(--text-muted); font-size: var(--text-sm); padding: var(--sp-3); text-align: center; border: 1px dashed var(--border); border-radius: var(--radius-md); }
    .clamp { display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-wrap; font-size: var(--text-sm); color: var(--text-muted); }
    .preset-row { display: flex; flex-direction: column; gap: 2px; width: 100%; text-align: left; background: transparent; border: none; padding: 0; min-height: 0; }
    .preset-row:hover:not(:disabled) { background: transparent; }
    .dialog-backdrop { position: fixed; inset: 0; background: var(--bg-overlay); display: flex; align-items: center; justify-content: center; z-index: 50; padding: var(--sp-4); }
    .dialog { background: var(--surface-1); border: 1px solid var(--border-strong); border-radius: var(--radius-lg); box-shadow: var(--shadow-md); width: min(640px, 100%); max-height: 80vh; overflow: auto; padding: var(--sp-5); display: flex; flex-direction: column; gap: var(--sp-3); }
    .dialog h3 { margin: 0; }
    .diff { font-family: var(--font-mono); font-size: var(--text-xs); display: flex; flex-direction: column; gap: 2px; padding: var(--sp-3); background: var(--surface-2); border-radius: var(--radius-sm); max-height: 50vh; overflow: auto; }
    .split { display: grid; grid-template-columns: 1fr 1fr; gap: var(--sp-2); }
    @media (max-width: 900px) {
      .hv { padding: var(--sp-3); }
      .layout, .raw-layout { grid-template-columns: minmax(0, 1fr); }
      .blocks { grid-template-columns: minmax(0, 1fr); }
      .inspector { position: static; max-height: none; }
    }
    @media (prefers-reduced-motion: reduce) {
      * { transition: none !important; }
    }
  `;

  @state() private saved: HarnessDocument | null = null;
  @state() private draft: HarnessDocument | null = null;
  @state() private etag = '';
  @state() private loading = true;
  @state() private loadError: string | null = null;
  @state() private saving = false;
  @state() private mode: 'studio' | 'raw' = 'studio';
  @state() private selected: { block: BlockId; key?: string } | null = null;
  @state() private skillQuery = '';
  @state() private toolQuery = '';
  @state() private presetToolQuery = '';
  @state() private newFallback = '';
  @state() private tools: ToolInfo[] = [];
  @state() private modelIds: string[] = [];
  @state() private errors: HarnessIssue[] = [];
  @state() private warnings: HarnessIssue[] = [];
  @state() private rawText = '';
  @state() private rawParseError: string | null = null;
  @state() private rawValidation: ValidationResponse | null = null;
  @state() private review: { title: string; summary: string[]; warnings: HarnessIssue[]; note?: string; confirm: () => Promise<void> } | null = null;
  @state() private conflict = false;
  @state() private locale: Locale = getCurrentLocale();

  private rawTimer: ReturnType<typeof setTimeout> | null = null;
  private rawSeq = 0;

  private get t() {
    return useT(this.locale);
  }

  private get dirty(): boolean {
    if (!this.saved) return false;
    if (this.mode === 'raw') {
      try {
        return !docsEqual(JSON.parse(this.rawText), this.saved);
      } catch {
        return true;
      }
    }
    return !!this.draft && !docsEqual(this.draft, this.saved);
  }

  override connectedCallback(): void {
    super.connectedCallback();
    window.addEventListener('keydown', this.onKeydown);
    window.addEventListener('crowclaw:locale-change', this.onLocaleChange);
    window.addEventListener('beforeunload', this.onBeforeUnload);
    window.addEventListener('hashchange', this.onHashChange);
    // The app mounts every view up front; fetch only once the studio is shown.
    if (isHarnessRoute()) void this.load();
  }

  override disconnectedCallback(): void {
    super.disconnectedCallback();
    window.removeEventListener('keydown', this.onKeydown);
    window.removeEventListener('crowclaw:locale-change', this.onLocaleChange);
    window.removeEventListener('beforeunload', this.onBeforeUnload);
    window.removeEventListener('hashchange', this.onHashChange);
    if (this.rawTimer) clearTimeout(this.rawTimer);
  }

  private readonly onHashChange = (): void => {
    // Refresh on entry so edits made in Settings or Connect show up, unless
    // that would throw away unsaved work.
    if (isHarnessRoute() && !this.saving && !this.dirty) void this.load();
  };

  private readonly onLocaleChange = (): void => {
    this.locale = getCurrentLocale();
  };

  private readonly onBeforeUnload = (event: BeforeUnloadEvent): void => {
    if (this.dirty) event.preventDefault();
  };

  private readonly onKeydown = (event: KeyboardEvent): void => {
    if (!isHarnessRoute()) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void this.save();
    } else if (event.key === 'Escape' && this.review) {
      this.review = null;
    }
  };

  // --- data ---------------------------------------------------------------

  private async load(): Promise<void> {
    this.loading = true;
    this.loadError = null;
    try {
      const res = await api<Response>('/api/harness', { raw: true });
      const doc = (await res.json()) as HarnessDocument;
      this.etag = res.headers.get('etag') ?? '';
      this.saved = doc;
      this.draft = cloneDoc(doc);
      this.rawText = JSON.stringify(doc, null, 2);
      this.rawValidation = null;
      this.rawParseError = null;
      this.conflict = false;
      this.errors = [];
    } catch (err: unknown) {
      this.loadError = err instanceof Error ? err.message : String(err);
    } finally {
      this.loading = false;
    }
    void this.loadCatalogs();
  }

  private async loadCatalogs(): Promise<void> {
    const [tools, models] = await Promise.allSettled([
      api<{ tools: ToolInfo[] }>('/api/tools'),
      api<{ models: Array<{ id: string }> }>('/api/providers/models'),
    ]);
    if (tools.status === 'fulfilled') this.tools = [...tools.value.tools].sort((a, b) => a.name.localeCompare(b.name));
    if (models.status === 'fulfilled') this.modelIds = models.value.models.map((m) => m.id);
  }

  private mutate(fn: (doc: HarnessDocument) => void): void {
    if (!this.draft) return;
    const next = cloneDoc(this.draft);
    fn(next);
    this.draft = next;
  }

  private async validate(doc: unknown): Promise<ValidationResponse> {
    return api<ValidationResponse>('/api/harness/validate', { method: 'POST', body: JSON.stringify(doc) });
  }

  private async save(): Promise<void> {
    if (!this.draft || this.saving) return;
    if (!this.dirty) {
      showToast(this.t('harness.savedNoChanges'), 'info');
      return;
    }
    if (this.mode === 'raw') {
      await this.reviewRawSave();
      return;
    }
    await this.commit(this.draft);
  }

  /** Validate (for the full error list), then PUT with If-Match. */
  private async commit(doc: unknown): Promise<void> {
    this.saving = true;
    try {
      const validation = await this.validate(doc);
      if (!validation.valid) {
        this.errors = validation.errors;
        this.warnings = validation.warnings;
        showToast(this.t('harness.invalid', { count: validation.errors.length }), 'error');
        return;
      }
      const res = await api<Response>('/api/harness', {
        method: 'PUT',
        raw: true,
        body: JSON.stringify(doc),
        headers: this.etag ? { 'if-match': this.etag } : {},
      });
      const body = (await res.json()) as { document: HarnessDocument; diff: { changes: unknown[] }; warnings: HarnessIssue[] };
      this.etag = res.headers.get('etag') ?? '';
      this.saved = body.document;
      this.draft = cloneDoc(body.document);
      this.rawText = JSON.stringify(body.document, null, 2);
      this.rawValidation = null;
      this.errors = [];
      this.warnings = body.warnings ?? [];
      this.conflict = false;
      showToast(this.t('harness.saved', { count: body.diff.changes.length }), 'success');
    } catch (err: unknown) {
      if (err instanceof ApiError && err.status === 409) {
        this.conflict = true;
        showToast(this.t('harness.conflict'), 'error');
      } else {
        showToast(err instanceof Error ? err.message : String(err), 'error');
      }
    } finally {
      this.saving = false;
    }
  }

  private revert(): void {
    if (!this.saved) return;
    this.draft = cloneDoc(this.saved);
    this.rawText = JSON.stringify(this.saved, null, 2);
    this.rawValidation = null;
    this.rawParseError = null;
    this.errors = [];
    showToast(this.t('harness.reverted'), 'info');
  }

  private async exportDoc(): Promise<void> {
    try {
      let text: string;
      let filename = `crowclaw-harness-${new Date().toISOString().slice(0, 10)}.json`;
      if (this.dirty && this.mode === 'studio' && this.draft) {
        // Export what is on screen, including unsaved edits.
        text = `${JSON.stringify(this.draft, null, 2)}\n`;
      } else {
        const res = await api<Response>('/api/harness/export', { raw: true });
        text = await res.text();
        const match = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '');
        if (match?.[1]) filename = match[1];
      }
      const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      showToast(this.t('harness.exported'), 'success');
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  private async importFile(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const file = input.files?.[0];
    input.value = '';
    if (!file) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      showToast(this.t('harness.importInvalid'), 'error');
      return;
    }
    try {
      const validation = await this.validate(parsed);
      if (!validation.valid) {
        this.errors = validation.errors;
        this.warnings = validation.warnings;
        showToast(this.t('harness.importInvalid'), 'error');
        return;
      }
      this.review = {
        title: this.t('harness.importReview'),
        summary: validation.diff?.summary ?? [],
        warnings: validation.warnings,
        note: this.dirty ? this.t('harness.dirty') : undefined,
        confirm: async () => {
          await api('/api/harness/import', { method: 'POST', body: JSON.stringify(parsed) });
          showToast(this.t('harness.importApplied'), 'success');
          await this.load();
        },
      };
    } catch (err: unknown) {
      showToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  // --- raw mode -----------------------------------------------------------

  private setMode(mode: 'studio' | 'raw'): void {
    if (mode === this.mode || !this.draft) return;
    if (mode === 'raw') {
      this.rawText = JSON.stringify(this.draft, null, 2);
      this.rawParseError = null;
      this.mode = 'raw';
      this.scheduleRawValidation();
      return;
    }
    // Back to the studio only with a document the server accepts.
    try {
      JSON.parse(this.rawText);
    } catch (err: unknown) {
      showToast(this.t('harness.rawParseError', { error: err instanceof Error ? err.message : String(err) }), 'error');
      return;
    }
    if (this.rawValidation && !this.rawValidation.valid) {
      showToast(this.t('harness.invalid', { count: this.rawValidation.errors.length }), 'error');
      return;
    }
    this.draft = JSON.parse(this.rawText) as HarnessDocument;
    this.mode = 'studio';
  }

  private onRawInput(event: Event): void {
    this.rawText = (event.target as HTMLTextAreaElement).value;
    this.scheduleRawValidation();
  }

  private scheduleRawValidation(): void {
    if (this.rawTimer) clearTimeout(this.rawTimer);
    this.rawTimer = setTimeout(() => { void this.validateRaw(); }, 350);
  }

  private async validateRaw(): Promise<void> {
    const seq = ++this.rawSeq;
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.rawText);
      this.rawParseError = null;
    } catch (err: unknown) {
      this.rawParseError = err instanceof Error ? err.message : String(err);
      this.rawValidation = null;
      return;
    }
    try {
      const result = await this.validate(parsed);
      if (seq === this.rawSeq) this.rawValidation = result;
    } catch (err: unknown) {
      if (seq === this.rawSeq) this.rawParseError = err instanceof Error ? err.message : String(err);
    }
  }

  private async reviewRawSave(): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(this.rawText);
    } catch (err: unknown) {
      showToast(this.t('harness.rawParseError', { error: err instanceof Error ? err.message : String(err) }), 'error');
      return;
    }
    const validation = await this.validate(parsed);
    this.rawValidation = validation;
    if (!validation.valid) {
      showToast(this.t('harness.invalid', { count: validation.errors.length }), 'error');
      return;
    }
    this.review = {
      title: this.t('harness.review'),
      summary: validation.diff?.summary ?? [],
      warnings: validation.warnings,
      confirm: async () => { await this.commit(parsed); },
    };
  }

  // --- render -------------------------------------------------------------

  override render() {
    const t = this.t;
    if (this.loading && !this.draft) {
      return html`<div class="hv"><p class="muted" role="status">${t('harness.loading')}</p></div>`;
    }
    if (this.loadError || !this.draft) {
      return html`<div class="hv">
        <div class="issues error" role="alert"><h4>${t('harness.loadFailed', { error: this.loadError ?? '' })}</h4></div>
        <div><button @click=${() => this.load()}>${t('harness.retry')}</button></div>
      </div>`;
    }
    return html`
      <div class="hv">
        ${this.renderTopBar()}
        ${this.conflict ? html`<div class="issues error" role="alert">
          <h4>${t('harness.conflict')}</h4>
          <button @click=${() => this.load()}>${t('harness.reload')}</button>
        </div>` : nothing}
        ${this.renderIssues(this.errors, 'error')}
        ${this.renderIssues(this.warnings, 'warn')}
        ${this.mode === 'raw' ? this.renderRaw() : this.renderStudio(this.draft)}
      </div>
      ${this.renderReview()}
    `;
  }

  private renderTopBar(): TemplateResult {
    const t = this.t;
    const dirty = this.dirty;
    return html`
      <div class="top">
        <div class="title">
          <h2>${t('harness.title')}</h2>
          <p>${t('harness.subtitle')}</p>
        </div>
        <span class="status" role="status" aria-live="polite">
          <span class="dot ${dirty ? 'dirty' : ''}" aria-hidden="true"></span>
          ${dirty ? t('harness.dirty') : t('harness.clean')}
        </span>
        <div class="actions">
          <div class="segmented" role="group" aria-label="${t('harness.modeStudio')} / ${t('harness.modeRaw')}">
            <button aria-pressed=${this.mode === 'studio'} @click=${() => this.setMode('studio')}>${t('harness.modeStudio')}</button>
            <button aria-pressed=${this.mode === 'raw'} @click=${() => this.setMode('raw')}>${t('harness.modeRaw')}</button>
          </div>
          <button @click=${() => this.exportDoc()}>${t('harness.export')}</button>
          <label class="btn">
            ${t('harness.import')}
            <input class="file-input" type="file" accept="application/json,.json" @change=${(e: Event) => this.importFile(e)}>
          </label>
          <button ?disabled=${!dirty || this.saving} @click=${() => this.revert()}>${t('harness.revert')}</button>
          <button class="primary" ?disabled=${!dirty || this.saving} @click=${() => this.save()} title="Ctrl/Cmd+S">
            ${this.saving ? t('harness.saving') : t('harness.save')}
          </button>
        </div>
      </div>
    `;
  }

  private renderIssues(issues: HarnessIssue[], kind: 'error' | 'warn'): TemplateResult | typeof nothing {
    if (issues.length === 0) return nothing;
    return html`
      <div class="issues ${kind}" role=${kind === 'error' ? 'alert' : 'status'}>
        <h4>${kind === 'error' ? this.t('harness.errors') : this.t('harness.warnings')} (${issues.length})</h4>
        <ul>${issues.map((issue) => html`<li><code>${issue.path}</code> ${issue.message}</li>`)}</ul>
      </div>
    `;
  }

  private renderReview(): TemplateResult | typeof nothing {
    const review = this.review;
    if (!review) return nothing;
    const t = this.t;
    return html`
      <div class="dialog-backdrop" @click=${(e: Event) => { if (e.target === e.currentTarget) this.review = null; }}>
        <div class="dialog" role="dialog" aria-modal="true" aria-labelledby="hv-review-title">
          <h3 id="hv-review-title">${review.title}</h3>
          ${review.note ? html`<p class="hint">${review.note}</p>` : nothing}
          ${review.summary.length === 0
            ? html`<p class="muted">${t('harness.reviewEmpty')}</p>`
            : html`<div class="diff">${review.summary.map((line) => html`<div>${line}</div>`)}</div>`}
          ${this.renderIssues(review.warnings, 'warn')}
          <div class="actions" style="justify-content:flex-end">
            <button @click=${() => { this.review = null; }}>${t('harness.cancel')}</button>
            <button class="primary" @click=${async () => {
              const pending = this.review;
              this.review = null;
              try {
                await pending?.confirm();
              } catch (err: unknown) {
                showToast(err instanceof Error ? err.message : String(err), 'error');
              }
            }}>${t('harness.confirm')}</button>
          </div>
        </div>
      </div>
    `;
  }

  private renderRaw(): TemplateResult {
    const t = this.t;
    const validation = this.rawValidation;
    return html`
      <div class="raw-layout">
        <div class="stack">
          <p class="hint">${t('harness.rawHint')}</p>
          <textarea
            class="raw"
            spellcheck="false"
            aria-label=${t('harness.modeRaw')}
            .value=${this.rawText}
            @input=${(e: Event) => this.onRawInput(e)}
          ></textarea>
        </div>
        <aside class="inspector" aria-live="polite">
          ${this.rawParseError
            ? html`<div class="issues error"><h4>${t('harness.rawParseError', { error: this.rawParseError })}</h4></div>`
            : nothing}
          ${validation?.valid ? html`<p class="muted">${t('harness.rawValid')}</p>` : nothing}
          ${validation ? this.renderIssues(validation.errors, 'error') : nothing}
          ${validation ? this.renderIssues(validation.warnings, 'warn') : nothing}
          ${validation?.diff
            ? validation.diff.summary.length > 0
              ? html`<h3>${t('harness.review')}</h3><div class="diff">${validation.diff.summary.map((line) => html`<div>${line}</div>`)}</div>`
              : html`<p class="muted">${t('harness.reviewEmpty')}</p>`
            : nothing}
        </aside>
      </div>
    `;
  }

  private renderStudio(doc: HarnessDocument): TemplateResult {
    return html`
      <div class="layout">
        <div class="blocks">${BLOCKS.map((block) => this.renderBlock(block, doc))}</div>
        <aside class="inspector" aria-label=${this.t('harness.inspector')}>${this.renderInspector(doc)}</aside>
      </div>
    `;
  }

  private sortableStrings(): SortableListStrings {
    const t = this.t;
    return {
      handle: t('harness.sortable.handle'),
      help: t('harness.sortable.help'),
      grabbed: t('harness.sortable.grabbed'),
      moved: t('harness.sortable.moved'),
      dropped: t('harness.sortable.dropped'),
      cancelled: t('harness.sortable.cancelled'),
    };
  }

  private select(block: BlockId, key?: string): void {
    this.selected = { block, ...(key !== undefined ? { key } : {}) };
  }

  private blockShell(block: BlockId, meta: string, body: TemplateResult): TemplateResult {
    const t = this.t;
    const titleKey = `harness.block.${block}` as TranslationKey;
    const isSelected = this.selected?.block === block;
    return html`
      <section class="block ${isSelected ? 'selected' : ''}" aria-labelledby="hv-block-${block}">
        <header>
          <h3 id="hv-block-${block}">${t(titleKey)}</h3>
          <span class="meta">${meta}</span>
          <button class="small" aria-pressed=${isSelected} @click=${() => this.select(block)}>${t('harness.edit')}</button>
        </header>
        ${body}
      </section>
    `;
  }

  private switchInput(label: string, checked: boolean, onChange: (value: boolean) => void, disabled = false, showLabel = false): TemplateResult {
    return html`
      <label class="switch">
        <input type="checkbox" role="switch" aria-label=${label} .checked=${checked} ?disabled=${disabled}
          @change=${(e: Event) => onChange((e.target as HTMLInputElement).checked)}>
        ${showLabel ? html`<span>${label}</span>` : nothing}
      </label>
    `;
  }

  private renderBlock(block: BlockId, doc: HarnessDocument): TemplateResult {
    const t = this.t;
    switch (block) {
      case 'identity':
        return this.blockShell(block, doc.identity.name || '', html`
          ${doc.identity.systemPrompt
            ? html`<div class="clamp">${doc.identity.systemPrompt}</div>`
            : html`<p class="hint">${t('harness.systemPromptHint')}</p>`}
        `);
      case 'prompt':
        return this.blockShell(block, t('harness.count', { count: doc.prompt.sections.filter((s) => s.enabled).length }), html`
          <crowclaw-sortable-list
            .label=${t('harness.block.prompt')}
            .items=${doc.prompt.sections}
            .keyFn=${(item: unknown) => (item as HarnessPromptSection).id}
            .labelFn=${(item: unknown) => (item as HarnessPromptSection).label}
            .strings=${this.sortableStrings()}
            .renderItem=${(item: unknown) => {
              const section = item as HarnessPromptSection;
              return html`<div class="row">
                <div class="stack grow"><span>${section.label}</span><span class="mono">${section.id}</span></div>
                ${section.locked
                  ? html`<span class="tag" title=${t('harness.lockedHint')}>${t('harness.locked')}</span>`
                  : this.switchInput(section.label, section.enabled, (value) => this.mutate((d) => {
                      const target = d.prompt.sections.find((s) => s.id === section.id);
                      if (target) target.enabled = value;
                    }))}
              </div>`;
            }}
            @reorder=${(e: CustomEvent<ReorderDetail>) => this.mutate((d) => {
              d.prompt.sections = moveItem(d.prompt.sections, e.detail.from, e.detail.to);
            })}
          ></crowclaw-sortable-list>
        `);
      case 'models':
        return this.blockShell(block, doc.models.primary ?? '', this.renderModelsBody(doc));
      case 'skills':
        return this.blockShell(block, t('harness.count', { count: doc.skills.length }), this.renderSkillsBody(doc));
      case 'tools': {
        const custom = doc.tools.toolsets.filter((ts) => !ts.builtIn).length;
        return this.blockShell(block, t('harness.disabledCount', { count: doc.tools.disabled.length }), html`
          <label class="field">${t('harness.activeToolset')}
            <select .value=${doc.tools.activeToolset ?? ''} @change=${(e: Event) => this.mutate((d) => {
              const value = (e.target as HTMLSelectElement).value;
              d.tools.activeToolset = value || null;
            })}>
              <option value="" ?selected=${!doc.tools.activeToolset}>${t('harness.allTools')}</option>
              ${doc.tools.toolsets.map((ts) => html`<option value=${ts.name} ?selected=${doc.tools.activeToolset === ts.name}>
                ${ts.name} (${ts.builtIn ? t('harness.builtIn') : t('harness.custom')})</option>`)}
            </select>
          </label>
          <p class="hint">${custom} ${t('harness.custom')} / ${doc.tools.toolsets.length - custom} ${t('harness.builtIn')}</p>
        `);
      }
      case 'mcp':
        return this.blockShell(block, t('harness.count', { count: doc.mcp.length }), doc.mcp.length === 0
          ? html`<div class="empty">${t('harness.noMcp')}</div>`
          : html`<crowclaw-sortable-list
              .label=${t('harness.block.mcp')}
              .items=${doc.mcp}
              .keyFn=${(item: unknown) => (item as HarnessMcpServer).name}
              .labelFn=${(item: unknown) => (item as HarnessMcpServer).name}
              .strings=${this.sortableStrings()}
              .renderItem=${(item: unknown) => {
                const server = item as HarnessMcpServer;
                return html`<div class="row"><span class="grow">${server.name}</span>
                  ${this.switchInput(server.name, server.enabled, (value) => this.mutate((d) => {
                    const target = d.mcp.find((m) => m.name === server.name);
                    if (target) target.enabled = value;
                  }))}</div>`;
              }}
              @reorder=${(e: CustomEvent<ReorderDetail>) => this.mutate((d) => {
                d.mcp = reindexOrder(moveItem(d.mcp, e.detail.from, e.detail.to));
              })}
            ></crowclaw-sortable-list>`);
      case 'presets':
        return this.blockShell(block, t('harness.count', { count: doc.presets.length }), this.renderPresetsBody(doc));
      case 'agent':
        return this.blockShell(block, '', html`
          <div class="split muted">
            <span>${t('harness.temperature')}: ${doc.agent.temperature ?? t('harness.providerDefault')}</span>
            <span>${t('harness.maxTokens')}: ${doc.agent.maxTokens ?? t('harness.providerDefault')}</span>
            <span>${t('harness.maxToolIterations')}: ${doc.agent.maxToolIterations}</span>
            <span>${t('harness.requireApproval')}: ${doc.agent.requireApprovalForDangerousTools ? 'on' : 'off'}</span>
          </div>
        `);
    }
  }

  private renderModelsBody(doc: HarnessDocument): TemplateResult {
    const t = this.t;
    const addFallback = () => {
      const value = this.newFallback.trim();
      if (!value || doc.models.fallbackChain.includes(value)) return;
      this.mutate((d) => { d.models.fallbackChain.push(value); });
      this.newFallback = '';
    };
    return html`
      <datalist id="hv-model-options">${this.modelIds.map((id) => html`<option value=${id}></option>`)}</datalist>
      <label class="field">${t('harness.primaryModel')}
        <input type="text" list="hv-model-options" .value=${doc.models.primary ?? ''}
          @change=${(e: Event) => this.mutate((d) => {
            const value = (e.target as HTMLInputElement).value.trim();
            d.models.primary = value || null;
          })}>
      </label>
      <div class="stack">
        <span class="muted">${t('harness.fallbackChain')}</span>
        ${doc.models.fallbackChain.length > 0 ? html`<crowclaw-sortable-list
          .label=${t('harness.fallbackChain')}
          .items=${doc.models.fallbackChain}
          .keyFn=${(item: unknown) => String(item)}
          .labelFn=${(item: unknown) => String(item)}
          .strings=${this.sortableStrings()}
          .renderItem=${(item: unknown) => html`<div class="row">
            <span class="grow mono">${String(item)}</span>
            <button class="small ghost danger" aria-label="${t('harness.remove')} ${String(item)}"
              @click=${() => this.mutate((d) => { d.models.fallbackChain = d.models.fallbackChain.filter((entry) => entry !== item); })}>
              ${t('harness.remove')}</button>
          </div>`}
          @reorder=${(e: CustomEvent<ReorderDetail>) => this.mutate((d) => {
            d.models.fallbackChain = moveItem(d.models.fallbackChain, e.detail.from, e.detail.to);
          })}
        ></crowclaw-sortable-list>` : nothing}
        <div class="row">
          <input type="text" list="hv-model-options" aria-label=${t('harness.addFallback')} placeholder="gpt-4o-mini"
            .value=${this.newFallback}
            @input=${(e: Event) => { this.newFallback = (e.target as HTMLInputElement).value; }}
            @keydown=${(e: KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); addFallback(); } }}>
          <button class="small" @click=${addFallback}>${t('harness.addFallback')}</button>
        </div>
        <p class="hint">${t('harness.fallbackHint')}</p>
      </div>
    `;
  }

  private renderSkillRow(skill: HarnessSkill): TemplateResult {
    const t = this.t;
    return html`<div class="row">
      <button class="preset-row grow" @click=${() => this.select('skills', skill.slug)}>
        <span>${skill.name}</span>
        <span class="mono">${skill.slug} · ${skill.source}</span>
      </button>
      ${skill.always ? html`<span class="tag accent">${t('harness.always')}</span>` : nothing}
      ${skill.always ? nothing : html`<button class="small ${skill.pinned ? '' : 'ghost'}" aria-pressed=${skill.pinned}
        aria-label="${skill.pinned ? t('harness.unpin') : t('harness.pin')} ${skill.name}"
        @click=${() => this.mutate((d) => {
          const target = d.skills.find((s) => s.slug === skill.slug);
          if (target) target.pinned = !target.pinned;
          d.skills = normalizeSkillOrder(d.skills);
        })}>${skill.pinned ? t('harness.pinned') : t('harness.pin')}</button>`}
      ${this.switchInput(skill.name, skill.enabled, (value) => this.mutate((d) => {
        const target = d.skills.find((s) => s.slug === skill.slug);
        if (target) target.enabled = value;
      }))}
    </div>`;
  }

  private renderSkillsBody(doc: HarnessDocument): TemplateResult {
    const t = this.t;
    const query = this.skillQuery.trim().toLowerCase();
    const filtered = query
      ? doc.skills.filter((s) => s.slug.toLowerCase().includes(query) || s.name.toLowerCase().includes(query))
      : doc.skills;
    return html`
      <input type="search" aria-label=${t('harness.searchSkills')} placeholder=${t('harness.searchSkills')}
        .value=${this.skillQuery} @input=${(e: Event) => { this.skillQuery = (e.target as HTMLInputElement).value; }}>
      ${query
        ? html`<p class="hint">${t('harness.reorderDisabledWhileFiltering')}</p>
            <div class="stack">${filtered.map((skill) => this.renderSkillRow(skill))}</div>`
        : html`<crowclaw-sortable-list
            .label=${t('harness.block.skills')}
            .items=${doc.skills}
            .keyFn=${(item: unknown) => (item as HarnessSkill).slug}
            .labelFn=${(item: unknown) => (item as HarnessSkill).name}
            .strings=${this.sortableStrings()}
            .renderItem=${(item: unknown) => this.renderSkillRow(item as HarnessSkill)}
            @reorder=${(e: CustomEvent<ReorderDetail>) => this.mutate((d) => {
              d.skills = normalizeSkillOrder(moveItem(d.skills, e.detail.from, e.detail.to));
            })}
          ></crowclaw-sortable-list>`}
    `;
  }

  private renderPresetsBody(doc: HarnessDocument): TemplateResult {
    const t = this.t;
    return html`
      <crowclaw-sortable-list
        .label=${t('harness.block.presets')}
        .items=${doc.presets}
        .keyFn=${(item: unknown) => (item as HarnessPreset).name}
        .labelFn=${(item: unknown) => (item as HarnessPreset).name}
        .strings=${this.sortableStrings()}
        .renderItem=${(item: unknown) => {
          const preset = item as HarnessPreset;
          const selected = this.selected?.block === 'presets' && this.selected.key === preset.name;
          return html`<button class="preset-row" aria-pressed=${selected} @click=${() => this.select('presets', preset.name)}>
            <span class="row"><strong class="grow">${preset.name}</strong>
              ${doc.activePreset === preset.name ? html`<span class="tag accent">${t('harness.active')}</span>` : nothing}</span>
            <span class="mono">${preset.toolset ?? '-'} · ${preset.skills.length} skills · ${preset.mcp.length} mcp${preset.model ? ` · ${preset.model}` : ''}</span>
          </button>`;
        }}
        @reorder=${(e: CustomEvent<ReorderDetail>) => this.mutate((d) => {
          d.presets = reindexOrder(moveItem(d.presets, e.detail.from, e.detail.to));
        })}
      ></crowclaw-sortable-list>
      <div><button class="small" @click=${() => this.addPreset()}>${t('harness.newPreset')}</button></div>
    `;
  }

  private addPreset(source?: HarnessPreset): void {
    if (!this.draft) return;
    const name = uniqueName(source ? `${source.name}-copy` : 'preset', this.draft.presets.map((p) => p.name));
    this.mutate((d) => {
      d.presets.push({
        ...(source ? cloneDoc(source) : { toolset: null, skills: [], mcp: [], model: null, tools: [], systemPromptAppend: null }),
        name,
        order: d.presets.length,
      } as HarnessPreset);
    });
    this.select('presets', name);
  }

  // --- inspector ----------------------------------------------------------

  private renderInspector(doc: HarnessDocument): TemplateResult {
    const t = this.t;
    const selected = this.selected;
    if (!selected) return html`<h3>${t('harness.inspector')}</h3><p class="muted">${t('harness.inspectorEmpty')}</p>`;
    const title = t(`harness.block.${selected.block}` as TranslationKey);
    let body: TemplateResult;
    switch (selected.block) {
      case 'identity': body = this.inspectIdentity(doc); break;
      case 'prompt': body = this.inspectPrompt(doc); break;
      case 'models': body = this.inspectModels(doc); break;
      case 'skills': body = this.inspectSkills(doc, selected.key); break;
      case 'tools': body = this.inspectTools(doc, selected.key); break;
      case 'mcp': body = this.inspectMcp(doc); break;
      case 'presets': body = this.inspectPresets(doc, selected.key); break;
      case 'agent': body = this.inspectAgent(doc); break;
    }
    return html`<h3>${title}</h3>${body}`;
  }

  private inspectIdentity(doc: HarnessDocument): TemplateResult {
    const t = this.t;
    return html`
      <label class="field">${t('harness.name')}
        <input type="text" maxlength="120" .value=${doc.identity.name}
          @input=${(e: Event) => this.mutate((d) => { d.identity.name = (e.target as HTMLInputElement).value; })}>
      </label>
      <label class="field">${t('harness.systemPrompt')}
        <textarea rows="12" maxlength="32000" .value=${doc.identity.systemPrompt}
          @input=${(e: Event) => this.mutate((d) => { d.identity.systemPrompt = (e.target as HTMLTextAreaElement).value; })}></textarea>
      </label>
      <p class="hint">${t('harness.systemPromptHint')} ${doc.identity.systemPrompt.length} / 32000</p>
    `;
  }

  private inspectPrompt(doc: HarnessDocument): TemplateResult {
    const t = this.t;
    return html`<div class="stack">
      ${doc.prompt.sections.map((section, index) => html`<div class="stack">
        <span class="row"><span class="mono">${index + 1}.</span><strong class="grow">${section.label}</strong>
          ${section.locked ? html`<span class="tag">${t('harness.locked')}</span>` : html`<span class="tag ${section.enabled ? 'accent' : ''}">${section.enabled ? 'on' : 'off'}</span>`}</span>
        <span class="hint">${SECTION_DESCRIPTIONS[section.id] ?? ''}</span>
      </div>`)}
      <p class="hint">${t('harness.lockedHint')}</p>
    </div>`;
  }

  private inspectModels(doc: HarnessDocument): TemplateResult {
    const t = this.t;
    const slotField = (slot: 'fast' | 'vision', label: string) => doc.models[slot] === undefined ? nothing : html`
      <label class="field">${label}
        <input type="text" list="hv-model-options" .value=${doc.models[slot] ?? ''}
          @change=${(e: Event) => this.mutate((d) => { d.models[slot] = (e.target as HTMLInputElement).value.trim(); })}>
      </label>`;
    return html`
      ${slotField('fast', t('harness.fastModel'))}
      ${slotField('vision', t('harness.visionModel'))}
      <p class="hint">${t('harness.fallbackHint')}</p>
    `;
  }

  private inspectSkills(doc: HarnessDocument, key?: string): TemplateResult {
    const t = this.t;
    const skill = key ? doc.skills.find((s) => s.slug === key) : undefined;
    if (!skill) {
      return html`<p class="hint">${t('harness.always')} &gt; ${t('harness.pinned')} &gt; #1..#${doc.skills.length}</p>`;
    }
    const index = doc.skills.findIndex((s) => s.slug === skill.slug);
    return html`
      <div class="stack"><strong>${skill.name}</strong><span class="mono">${skill.slug} · ${skill.source} · #${index + 1}</span></div>
      ${this.switchInput(t('harness.enabled'), skill.enabled, (value) => this.mutate((d) => {
        const target = d.skills.find((s) => s.slug === skill.slug);
        if (target) target.enabled = value;
      }), false, true)}
      ${skill.always ? html`<span class="tag accent">${t('harness.always')}</span>` : this.switchInput(t('harness.pin'), skill.pinned, (value) => this.mutate((d) => {
        const target = d.skills.find((s) => s.slug === skill.slug);
        if (target) target.pinned = value;
        d.skills = normalizeSkillOrder(d.skills);
      }), false, true)}
    `;
  }

  private inspectTools(doc: HarnessDocument, key?: string): TemplateResult {
    const t = this.t;
    const toolset = key ? doc.tools.toolsets.find((ts) => ts.name === key) : undefined;
    const knownTools = this.tools.length > 0 ? this.tools.map((tool) => tool.name) : [...new Set(doc.tools.toolsets.flatMap((ts) => ts.tools))].sort();
    const query = this.toolQuery.trim().toLowerCase();
    const visibleTools = query ? knownTools.filter((name) => name.toLowerCase().includes(query)) : knownTools;
    const disabled = new Set(doc.tools.disabled);
    return html`
      <div class="stack">
        ${doc.tools.toolsets.map((ts) => html`<div class="row">
          <button class="preset-row grow" aria-pressed=${key === ts.name} @click=${() => this.select('tools', ts.name)}>
            <span>${ts.name}</span><span class="mono">${ts.builtIn ? t('harness.builtIn') : t('harness.custom')} · ${ts.tools.length}</span>
          </button>
          <button class="small ghost" @click=${() => this.duplicateToolset(ts)}>${t('harness.duplicate')}</button>
        </div>`)}
        <div><button class="small" @click=${() => this.duplicateToolset()}>${t('harness.newToolset')}</button></div>
      </div>
      ${toolset ? this.renderToolsetEditor(toolset, knownTools) : nothing}
      <h3>${t('harness.toolToggles')}</h3>
      <input type="search" aria-label=${t('harness.searchTools')} placeholder=${t('harness.searchTools')}
        .value=${this.toolQuery} @input=${(e: Event) => { this.toolQuery = (e.target as HTMLInputElement).value; }}>
      <div class="checks">
        ${visibleTools.map((name) => html`<label>
          <input type="checkbox" .checked=${!disabled.has(name)} @change=${(e: Event) => this.mutate((d) => {
            const on = (e.target as HTMLInputElement).checked;
            const set = new Set(d.tools.disabled);
            if (on) set.delete(name); else set.add(name);
            d.tools.disabled = [...set].sort();
          })}>
          <span class="mono">${name}</span>
        </label>`)}
      </div>
    `;
  }

  private renderToolsetEditor(toolset: HarnessToolset, knownTools: string[]): TemplateResult {
    const t = this.t;
    if (toolset.builtIn) {
      return html`<div class="stack">
        <strong>${toolset.name}</strong>
        ${toolset.description ? html`<span class="hint">${toolset.description}</span>` : nothing}
        <span class="mono">${toolset.tools.join(', ')}</span>
      </div>`;
    }
    const update = (fn: (ts: HarnessToolset, doc: HarnessDocument) => void) => this.mutate((d) => {
      const target = d.tools.toolsets.find((ts) => ts.name === toolset.name);
      if (target) fn(target, d);
    });
    const available = knownTools.filter((name) => !toolset.tools.includes(name));
    return html`
      <label class="field">${t('harness.name')}
        <input type="text" .value=${toolset.name} @change=${(e: Event) => {
          const next = (e.target as HTMLInputElement).value.trim();
          if (!next || next === toolset.name) return;
          update((ts, d) => {
            const previous = ts.name;
            ts.name = next;
            if (d.tools.activeToolset === previous) d.tools.activeToolset = next;
            for (const preset of d.presets) if (preset.toolset === previous) preset.toolset = next;
          });
          this.select('tools', next);
        }}>
      </label>
      <label class="field">${t('harness.description')}
        <input type="text" .value=${toolset.description ?? ''} @input=${(e: Event) => update((ts) => {
          const value = (e.target as HTMLInputElement).value;
          if (value) ts.description = value; else delete ts.description;
        })}>
      </label>
      <span class="muted">${t('harness.toolOrder')}</span>
      ${toolset.tools.length > 0 ? html`<crowclaw-sortable-list
        .label=${t('harness.toolOrder')}
        .items=${toolset.tools}
        .keyFn=${(item: unknown) => String(item)}
        .labelFn=${(item: unknown) => String(item)}
        .strings=${this.sortableStrings()}
        .renderItem=${(item: unknown) => html`<div class="row"><span class="grow mono">${String(item)}</span>
          <button class="small ghost danger" aria-label="${t('harness.remove')} ${String(item)}"
            @click=${() => update((ts) => { ts.tools = ts.tools.filter((name) => name !== item); })}>${t('harness.remove')}</button></div>`}
        @reorder=${(e: CustomEvent<ReorderDetail>) => update((ts) => { ts.tools = moveItem(ts.tools, e.detail.from, e.detail.to); })}
      ></crowclaw-sortable-list>` : nothing}
      <label class="field">${t('harness.addTool')}
        <select @change=${(e: Event) => {
          const select = e.target as HTMLSelectElement;
          const value = select.value;
          select.value = '';
          if (value) update((ts) => { ts.tools.push(value); });
        }}>
          <option value="">-</option>
          ${available.map((name) => html`<option value=${name}>${name}</option>`)}
        </select>
      </label>
      <div><button class="small danger" @click=${() => {
        this.mutate((d) => {
          d.tools.toolsets = d.tools.toolsets.filter((ts) => ts.name !== toolset.name);
          if (d.tools.activeToolset === toolset.name) d.tools.activeToolset = null;
        });
        this.select('tools');
      }}>${t('harness.delete')}</button></div>
    `;
  }

  private duplicateToolset(source?: HarnessToolset): void {
    if (!this.draft) return;
    const name = uniqueName(source ? `${source.name}-copy` : 'toolset', this.draft.tools.toolsets.map((ts) => ts.name));
    this.mutate((d) => {
      d.tools.toolsets.push({
        name,
        ...(source?.description ? { description: source.description } : {}),
        tools: source ? [...source.tools] : [],
        builtIn: false,
      });
    });
    this.select('tools', name);
  }

  private inspectPresets(doc: HarnessDocument, key?: string): TemplateResult {
    const t = this.t;
    const preset = key ? doc.presets.find((p) => p.name === key) : undefined;
    const activeSelect = html`<label class="field">${t('harness.activePreset')}
      <select @change=${(e: Event) => this.mutate((d) => { d.activePreset = (e.target as HTMLSelectElement).value || null; })}>
        <option value="" ?selected=${!doc.activePreset}>${t('harness.none')}</option>
        ${doc.presets.map((p) => html`<option value=${p.name} ?selected=${doc.activePreset === p.name}>${p.name}</option>`)}
      </select>
    </label>`;
    if (!preset) return activeSelect;

    const update = (fn: (p: HarnessPreset, d: HarnessDocument) => void) => this.mutate((d) => {
      const target = d.presets.find((p) => p.name === preset.name);
      if (target) fn(target, d);
    });
    const toggleIn = (list: 'skills' | 'mcp' | 'tools', value: string, on: boolean) => update((p) => {
      const set = new Set(p[list]);
      if (on) set.add(value); else set.delete(value);
      p[list] = [...set];
    });
    const mcpNames = [...new Set([...doc.mcp.map((m) => m.name), ...preset.mcp])];
    const toolNames = this.tools.length > 0 ? this.tools.map((tool) => tool.name) : preset.tools;
    const toolQuery = this.presetToolQuery.trim().toLowerCase();
    const visibleTools = toolQuery ? toolNames.filter((name) => name.toLowerCase().includes(toolQuery)) : toolNames;
    return html`
      ${activeSelect}
      <label class="field">${t('harness.name')}
        <input type="text" .value=${preset.name} @change=${(e: Event) => {
          const next = (e.target as HTMLInputElement).value.trim();
          if (!next || next === preset.name || doc.presets.some((p) => p.name === next)) return;
          update((p, d) => {
            if (d.activePreset === p.name) d.activePreset = next;
            p.name = next;
          });
          this.select('presets', next);
        }}>
      </label>
      <label class="field">${t('harness.description')}
        <input type="text" .value=${preset.description ?? ''} @input=${(e: Event) => update((p) => {
          const value = (e.target as HTMLInputElement).value;
          if (value) p.description = value; else delete p.description;
        })}>
      </label>
      <label class="field">${t('harness.toolset')}
        <select @change=${(e: Event) => update((p) => { p.toolset = (e.target as HTMLSelectElement).value || null; })}>
          <option value="" ?selected=${!preset.toolset}>${t('harness.none')}</option>
          ${doc.tools.toolsets.map((ts) => html`<option value=${ts.name} ?selected=${preset.toolset === ts.name}>${ts.name}</option>`)}
        </select>
      </label>
      <label class="field">${t('harness.modelOverride')}
        <input type="text" list="hv-model-options" .value=${preset.model ?? ''} placeholder=${t('harness.none')}
          @change=${(e: Event) => update((p) => { p.model = (e.target as HTMLInputElement).value.trim() || null; })}>
      </label>
      <span class="muted">${t('harness.presetSkills')}</span>
      <div class="checks">${doc.skills.map((skill) => html`<label>
        <input type="checkbox" .checked=${preset.skills.includes(skill.slug)}
          @change=${(e: Event) => toggleIn('skills', skill.slug, (e.target as HTMLInputElement).checked)}>
        ${skill.name}</label>`)}</div>
      <span class="muted">${t('harness.presetMcp')}</span>
      ${mcpNames.length === 0 ? html`<p class="hint">${t('harness.noMcp')}</p>` : html`<div class="checks">${mcpNames.map((name) => html`<label>
        <input type="checkbox" .checked=${preset.mcp.includes(name)}
          @change=${(e: Event) => toggleIn('mcp', name, (e.target as HTMLInputElement).checked)}>
        ${name}</label>`)}</div>`}
      <span class="muted">${t('harness.presetTools')}</span>
      <input type="search" aria-label=${t('harness.searchTools')} placeholder=${t('harness.searchTools')}
        .value=${this.presetToolQuery} @input=${(e: Event) => { this.presetToolQuery = (e.target as HTMLInputElement).value; }}>
      <div class="checks">${visibleTools.map((name) => html`<label>
        <input type="checkbox" .checked=${preset.tools.includes(name)}
          @change=${(e: Event) => toggleIn('tools', name, (e.target as HTMLInputElement).checked)}>
        <span class="mono">${name}</span></label>`)}</div>
      <label class="field">${t('harness.promptAppend')}
        <textarea rows="4" maxlength="8000" .value=${preset.systemPromptAppend ?? ''}
          @input=${(e: Event) => update((p) => { p.systemPromptAppend = (e.target as HTMLTextAreaElement).value || null; })}></textarea>
      </label>
      <div class="actions">
        <button class="small" @click=${() => this.addPreset(preset)}>${t('harness.duplicate')}</button>
        <button class="small danger" @click=${() => {
          this.mutate((d) => {
            d.presets = reindexOrder(d.presets.filter((p) => p.name !== preset.name));
            if (d.activePreset === preset.name) d.activePreset = null;
          });
          this.select('presets');
        }}>${t('harness.delete')}</button>
      </div>
    `;
  }

  private inspectMcp(doc: HarnessDocument): TemplateResult {
    const t = this.t;
    if (doc.mcp.length === 0) return html`<p class="hint">${t('harness.noMcp')}</p>`;
    const usedBy = (name: string) => doc.presets.filter((p) => p.mcp.includes(name)).map((p) => p.name);
    return html`
      <div class="stack">
        ${doc.mcp.map((server, index) => html`<div class="row">
          <span class="mono">${index + 1}.</span>
          <div class="stack grow"><span>${server.name}</span>
            <span class="hint">${usedBy(server.name).join(', ') || '-'}</span></div>
          ${this.switchInput(server.name, server.enabled, (value) => this.mutate((d) => {
            const target = d.mcp.find((m) => m.name === server.name);
            if (target) target.enabled = value;
          }))}
        </div>`)}
      </div>
      <p class="hint">${t('harness.mcpHint')}</p>
    `;
  }

  private inspectAgent(doc: HarnessDocument): TemplateResult {
    const t = this.t;
    const numberField = (label: string, value: number | null, opts: { min: number; max: number; step: number; nullable?: boolean }, set: (d: HarnessDocument, v: number | null) => void) => html`
      <label class="field">${label}
        <input type="number" min=${opts.min} max=${opts.max} step=${opts.step} .value=${value === null ? '' : String(value)}
          placeholder=${opts.nullable ? t('harness.providerDefault') : ''}
          @change=${(e: Event) => this.mutate((d) => {
            const raw = (e.target as HTMLInputElement).value.trim();
            if (raw === '') { if (opts.nullable) set(d, null); return; }
            const parsed = Number(raw);
            if (Number.isFinite(parsed)) set(d, parsed);
          })}>
      </label>`;
    return html`
      <div class="split">
        ${numberField(t('harness.temperature'), doc.agent.temperature, { min: 0, max: 2, step: 0.1, nullable: true }, (d, v) => { d.agent.temperature = v; })}
        ${numberField(t('harness.maxTokens'), doc.agent.maxTokens, { min: 1, max: 1000000, step: 1, nullable: true }, (d, v) => { d.agent.maxTokens = v; })}
        ${numberField(t('harness.maxToolIterations'), doc.agent.maxToolIterations, { min: 1, max: 50, step: 1 }, (d, v) => { if (v !== null) d.agent.maxToolIterations = v; })}
        ${numberField(t('harness.maxToolResultLength'), doc.agent.maxToolResultLength, { min: 100, max: 100000, step: 100 }, (d, v) => { if (v !== null) d.agent.maxToolResultLength = v; })}
      </div>
      ${this.switchInput(t('harness.concurrentToolCalls'), doc.agent.concurrentToolCalls, (v) => this.mutate((d) => { d.agent.concurrentToolCalls = v; }), false, true)}
      ${this.switchInput(t('harness.synthesizeOnExhaustion'), doc.agent.synthesizeOnExhaustion, (v) => this.mutate((d) => { d.agent.synthesizeOnExhaustion = v; }), false, true)}
      ${this.switchInput(t('harness.requireApproval'), doc.agent.requireApprovalForDangerousTools, (v) => this.mutate((d) => { d.agent.requireApprovalForDangerousTools = v; }), false, true)}
      ${doc.agent.requireApprovalForDangerousTools ? nothing : html`<p class="hint" role="note">${t('harness.approvalWarning')}</p>`}
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-harness-view': CrowClawHarnessView;
  }
}
