import { LitElement, html, css, nothing } from 'lit';
import { customElement, state } from 'lit/decorators.js';
import {
  cardStyles,
  tagStyles,
  formStyles,
  sectionStyles,
  searchStyles,
  gridStyles,
  kvStyles,
} from '../lib/shared-styles.js';
import { api } from '../lib/api.js';
import { showToast } from '../components/toast.js';
import '../components/toggle-switch.js';
// v0.8.1 #244 #246 — primitive component library: register custom elements
// so the templates below can use the tags directly.
import '../components/button.js';
import '../components/status-dot.js';
import '../components/icon.js';
import '../components/empty.js';
import '../components/skeleton.js';
import '../components/modal.js';
// v0.8.4 #200 — multi-step setup wizard for Telegram/Slack/Discord.
import '../components/platform-wizard.js';
import type { WizardPlatform } from '../components/platform-wizard.js';

/* ------------------------------------------------------------------ */
/*  Type definitions                                                  */
/* ------------------------------------------------------------------ */

interface ProviderSlot {
  name: string;
  provider: string;
  model: string;
  apiKey?: string;
  baseUrl?: string;
}

interface ProviderConfig {
  primary?: ProviderSlot | null;
  fallback?: ProviderSlot | null;
  vision?: ProviderSlot | null;
  compression?: ProviderSlot | null;
  embedding?: ProviderSlot | null;
}

/** Flattened view used in the provider grid UI */
interface ProviderDisplay {
  slot: string;
  name: string;
  provider: string;
  model: string;
  baseUrl: string;
  hasKey: boolean;
}

interface McpServer {
  name: string;
  command: string;
  args?: string[];
  description?: string;
  env?: Record<string, string>;
  custom?: boolean;
  catalogSlug?: string;
  repo?: string;
}

interface McpCatalogEnvVar {
  description: string;
  required: boolean;
  secret?: boolean;
}

interface McpCatalogEntry {
  slug: string;
  name: string;
  description: string;
  runtime: 'npx' | 'uvx';
  package: string;
  args: string[];
  env?: Record<string, McpCatalogEnvVar>;
  permissions: string[];
  installed?: boolean;
}

interface PluginConfigSchemaProperty {
  type?: 'string' | 'number' | 'integer' | 'boolean' | 'array';
  description?: string;
  default?: unknown;
  items?: { type?: 'string' | 'number' | 'integer' };
  enum?: Array<string | number>;
}

interface PluginConfigSchema {
  type?: 'object';
  properties?: Record<string, PluginConfigSchemaProperty>;
  required?: string[];
}

interface PluginManifest {
  name: string;
  version?: string;
  description?: string;
  author?: string;
  repo?: string;
  hooks?: string[];
  tools?: string[];
  defaultConfigSchema?: PluginConfigSchema;
  permissions?: {
    tools?: string[];
    memory?: string;
    network?: boolean;
  };
}

interface InstalledPlugin {
  name: string;
  manifest: PluginManifest;
  config?: Record<string, unknown>;
  installedAt?: string;
}

interface PluginCatalogEntry {
  slug: string;
  manifest: PluginManifest;
  source: 'builtin' | 'community';
  installed?: boolean;
}

interface GatewayPlatform {
  name: string;
  inboundRoute: string;
  inboundStatus: string;
  outboundMode: string;
  outboundRoute?: string;
  enabled: boolean;
  /** Whether this platform has valid credentials configured */
  configured?: boolean;
  /** Populated after probe */
  probeResult?: PlatformProbeResult | null;
  /** Policy settings */
  policy?: PlatformPolicy | null;
  allowlist?: string[];
}

interface PlatformProbeResult {
  ok: boolean;
  platform: string;
  botUsername?: string;
  webhookUrl?: string;
  webhookActive?: boolean;
  error?: string;
}

type DmPolicyMode = 'pairing' | 'allowlist' | 'open' | 'disabled';
type GroupPolicyMode = 'allowlist' | 'open' | 'disabled';

interface PlatformPolicy {
  dmPolicy: DmPolicyMode;
  groupPolicy: GroupPolicyMode;
  requireMention: boolean;
}

interface GatewayChannel {
  platform: string;
  channelId: string;
  lastMessageAt?: string;
  messageCount?: number;
  muted?: boolean;
}

interface PairingEntry {
  code: string;
  platform: string;
  senderId: string;
  channelId: string;
  createdAt: string;
  expiresAt: string;
}

interface GatewayActivityEntry {
  timestamp: string;
  type: 'inbound' | 'outbound' | 'validation' | 'pairing';
  platform: string;
  channelId?: string;
  userId?: string;
  ok?: boolean;
  error?: string;
  action?: string;
}

interface TelegramWebhookInfo {
  url?: string;
  has_custom_certificate?: boolean;
  pending_update_count?: number;
  last_error_date?: number;
  last_error_message?: string;
}

interface ToolInfo {
  name: string;
  description: string;
  runtime?: string;
  dangerLevel?: 'safe' | 'moderate' | 'dangerous';
  disabled?: boolean;
}

/** Matches GET /api/system/status response shape */
interface SystemStatusResponse {
  ok: boolean;
  deployment: string;
  version: string;
  runtime: string;
  service: string;
  plugins: string[];
  counts: {
    bridgeSessions: number;
    bridgeProcesses: number;
    bridgeAliveProcesses: number;
    browserSessions: number;
    schedulerJobs: number;
  };
  mcp: { degraded?: boolean; servers?: Array<{ name: string }> } | null;
  gateway: { slackSigningSecretConfigured: boolean };
  tools: ToolInfo[];
  model: string;
  provider: string;
}

/** Derived status for the overview panel */
interface SystemStatus {
  providers: ProviderDisplay[];
  gateway: { status: string; platforms: number };
  mcp: { status: string; servers: number };
  tools: { count: number };
}

/* ------------------------------------------------------------------ */
/*  Component                                                         */
/* ------------------------------------------------------------------ */

@customElement('crowclaw-connect-view')
export class ConnectView extends LitElement {
  static styles = [
    cardStyles,
    tagStyles,
    formStyles,
    sectionStyles,
    searchStyles,
    gridStyles,
    kvStyles,
    css`
      :host {
        display: block;
        width: 100%;
      }

      /* Status overview rows */
      .status-list {
        display: flex;
        flex-direction: column;
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        overflow: hidden;
      }

      .status-row {
        display: flex;
        align-items: center;
        gap: var(--sp-3);
        padding: var(--sp-3) var(--sp-4);
        border-bottom: 1px solid var(--border);
        font-size: var(--text-sm);
      }

      .status-row:last-child { border-bottom: none; }

      .status-row .label {
        font-weight: var(--weight-medium);
        color: var(--text);
        min-width: 100px;
      }

      .status-row .detail {
        color: var(--text-muted);
        font-family: var(--font-mono);
        font-size: var(--text-xs);
      }

      .status-row .count {
        margin-left: auto;
        font-family: var(--font-mono);
        font-size: var(--text-xs);
        color: var(--text-muted);
      }

      /* Provider cards */
      .provider-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
        gap: var(--sp-3);
      }

      .provider-card {
        background: var(--surface-1);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        padding: var(--sp-4) var(--sp-5);
        transition: border-color var(--duration-normal) var(--ease-spring),
                    background var(--duration-normal) var(--ease-spring);
      }

      .provider-card:hover {
        border-color: var(--border-strong);
        background: var(--surface-2);
      }

      .provider-hdr {
        display: flex;
        align-items: center;
        gap: var(--sp-2);
        margin-bottom: var(--sp-3);
      }

      .provider-name {
        font-size: var(--text-sm);
        font-weight: var(--weight-semibold);
        color: var(--text);
      }

      .provider-url {
        font-size: var(--text-xs);
        color: var(--text-muted);
        font-family: var(--font-mono);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        margin-bottom: var(--sp-3);
      }

      .provider-actions {
        display: flex;
        gap: var(--sp-2);
      }

      /* Provider inline config form */
      .provider-form {
        margin-top: var(--sp-3);
        padding-top: var(--sp-3);
        border-top: 1px solid var(--border);
      }

      .provider-form .form-group { margin-bottom: var(--sp-3); }

      .provider-form .form-actions {
        display: flex;
        gap: var(--sp-2);
        justify-content: flex-end;
        margin-top: var(--sp-3);
      }

      /* MCP server list */
      .mcp-list {
        display: flex;
        flex-direction: column;
        gap: var(--sp-2);
      }

      .mcp-item {
        display: flex;
        align-items: center;
        gap: var(--sp-3);
        padding: var(--sp-3) var(--sp-4);
        background: var(--surface-1);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        transition: border-color var(--duration-fast) var(--ease-spring),
                    background var(--duration-fast) var(--ease-spring);
      }

      .mcp-item:hover {
        border-color: var(--border-strong);
        background: var(--surface-2);
      }

      .mcp-info { flex: 1; min-width: 0; }

      .mcp-name {
        font-size: var(--text-sm);
        font-weight: var(--weight-medium);
        color: var(--text);
      }

      .mcp-cmd {
        font-size: var(--text-xs);
        color: var(--text-muted);
        font-family: var(--font-mono);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .mcp-desc {
        font-size: var(--text-xs);
        color: var(--text-muted);
        margin-top: var(--sp-0-5);
      }

      /* Add MCP server form */
      .add-form {
        background: var(--surface-1);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        padding: var(--sp-4) var(--sp-5);
        margin-top: var(--sp-3);
      }

      .add-form-title {
        font-size: var(--text-sm);
        font-weight: var(--weight-semibold);
        color: var(--text);
        margin-bottom: var(--sp-3);
      }

      .add-form .row {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: var(--sp-3);
      }

      .add-form .form-actions {
        display: flex;
        gap: var(--sp-2);
        justify-content: flex-end;
        margin-top: var(--sp-4);
      }

      /* Env var editor */
      .env-rows {
        display: flex;
        flex-direction: column;
        gap: var(--sp-2);
      }

      .env-row {
        display: flex;
        gap: var(--sp-2);
        align-items: center;
      }

      .env-row input { flex: 1; }

      .platform-card {
        background: var(--surface-1);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        padding: var(--sp-4) var(--sp-5);
        display: flex;
        flex-direction: column;
        gap: var(--sp-3);
        transition: border-color var(--duration-normal) var(--ease-spring),
                    background var(--duration-normal) var(--ease-spring);
      }

      .platform-card:hover {
        border-color: var(--border-strong);
        background: var(--surface-2);
      }

      .platform-info {
        display: flex;
        align-items: center;
        gap: var(--sp-2);
      }

      .platform-name {
        font-size: var(--text-sm);
        font-weight: var(--weight-medium);
        color: var(--text);
      }

      /* Tool browser */
      .tool-ns-group {
        margin-bottom: var(--sp-4);
      }

      .tool-ns-label {
        font-size: var(--text-xs);
        font-weight: var(--weight-semibold);
        text-transform: uppercase;
        letter-spacing: 1px;
        color: var(--text-muted);
        margin-bottom: var(--sp-2);
        padding-bottom: var(--sp-1);
        border-bottom: 1px solid var(--border);
      }

      .tool-list {
        display: flex;
        flex-direction: column;
        gap: var(--sp-1);
      }

      .tool-item {
        display: flex;
        align-items: center;
        gap: var(--sp-3);
        padding: var(--sp-2) var(--sp-3);
        border-radius: var(--radius-sm);
        transition: background var(--duration-fast);
      }

      .tool-item:hover { background: var(--surface-2); }

      .tool-name {
        font-size: var(--text-sm);
        font-weight: var(--weight-medium);
        color: var(--text);
        font-family: var(--font-mono);
        white-space: nowrap;
      }

      .tool-desc {
        font-size: var(--text-xs);
        color: var(--text-muted);
        flex: 1;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .tool-meta {
        display: flex;
        align-items: center;
        gap: var(--sp-2);
        flex-shrink: 0;
      }

      .tool-runtime {
        font-size: var(--text-2xs);
        font-family: var(--font-mono);
        color: var(--text-muted);
      }

      .danger-badge {
        display: inline-block;
        padding: 1px var(--sp-1-5);
        font-size: var(--text-2xs);
        font-weight: var(--weight-semibold);
        letter-spacing: 0.3px;
        border-radius: var(--radius-sm);
        text-transform: uppercase;
      }

      .danger-badge.safe {
        color: var(--success);
        background: var(--success-soft);
        border: 1px solid var(--success-border);
      }

      .danger-badge.moderate {
        color: var(--warn);
        background: var(--warn-soft);
        border: 1px solid var(--warn-border);
      }

      .danger-badge.dangerous {
        color: var(--error);
        background: var(--error-soft);
        border: 1px solid var(--error-border);
      }

      /* Platform card layout */
      .platform-card-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: var(--sp-3);
      }

      .platform-card-body {
        font-size: var(--text-xs);
        color: var(--text-muted);
      }

      .platform-probe-info {
        display: flex;
        flex-direction: column;
        gap: var(--sp-1);
        font-size: var(--text-xs);
        color: var(--text-muted);
        font-family: var(--font-mono);
      }

      .platform-probe-info .probe-error {
        color: var(--error);
      }

      .platform-actions {
        display: flex;
        flex-wrap: wrap;
        gap: var(--sp-2);
        margin-top: var(--sp-1);
      }

      .platform-expand-panel {
        border-top: 1px solid var(--border);
        padding-top: var(--sp-3);
        margin-top: var(--sp-2);
      }

      .platform-expand-panel .form-group {
        margin-bottom: var(--sp-3);
      }

      .platform-expand-panel .form-actions {
        display: flex;
        gap: var(--sp-2);
        justify-content: flex-end;
        margin-top: var(--sp-3);
      }

      /* Policy selector */
      .policy-row {
        display: flex;
        align-items: center;
        gap: var(--sp-3);
        margin-bottom: var(--sp-2);
      }

      .policy-row label {
        font-size: var(--text-xs);
        font-weight: var(--weight-medium);
        color: var(--text-muted);
        min-width: 100px;
      }

      .policy-row select {
        flex: 1;
        background: var(--surface-1);
        border: 1px solid var(--border);
        color: var(--text);
        font-size: var(--text-xs);
        font-family: inherit;
        padding: var(--sp-1) var(--sp-2);
        border-radius: var(--radius-sm);
        outline: none;
      }

      .policy-row select:focus {
        border-color: var(--accent);
      }

      /* Badge for pending counts */
      .badge {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 18px;
        height: 18px;
        padding: 0 var(--sp-1-5);
        font-size: var(--text-2xs);
        font-weight: var(--weight-semibold);
        border-radius: var(--radius-pill);
        background: var(--accent-strong);
        color: var(--on-accent);
      }

      .badge.muted {
        background: var(--text-muted);
      }

      /* Pairing list */
      .pairing-list {
        display: flex;
        flex-direction: column;
        gap: var(--sp-2);
        margin-top: var(--sp-2);
      }

      .pairing-item {
        display: flex;
        align-items: center;
        gap: var(--sp-3);
        padding: var(--sp-2) var(--sp-3);
        background: var(--surface-1);
        border: 1px solid var(--border);
        border-radius: var(--radius-sm);
        font-size: var(--text-xs);
      }

      .pairing-code {
        font-family: var(--font-mono);
        font-weight: var(--weight-semibold);
        color: var(--accent);
        letter-spacing: 1px;
      }

      .pairing-meta {
        flex: 1;
        color: var(--text-muted);
        font-family: var(--font-mono);
      }

      .pairing-expires {
        color: var(--warn);
        font-size: var(--text-2xs);
      }

      /* Channel list */
      .channel-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
        gap: var(--sp-3);
      }

      .channel-card {
        background: var(--surface-1);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        padding: var(--sp-3) var(--sp-4);
        transition: border-color var(--duration-fast) var(--ease-spring),
                    background var(--duration-fast) var(--ease-spring);
      }

      .channel-card:hover {
        border-color: var(--border-strong);
        background: var(--surface-2);
      }

      .channel-card-header {
        display: flex;
        align-items: center;
        gap: var(--sp-2);
        margin-bottom: var(--sp-2);
      }

      .channel-platform {
        font-size: var(--text-2xs);
        font-weight: var(--weight-semibold);
        text-transform: uppercase;
        letter-spacing: 0.5px;
        padding: 1px var(--sp-1-5);
        border-radius: var(--radius-sm);
        background: var(--surface-1);
        border: 1px solid var(--border);
        color: var(--text-muted);
      }

      .channel-id {
        font-size: var(--text-xs);
        font-family: var(--font-mono);
        color: var(--text);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .channel-stats {
        display: flex;
        gap: var(--sp-4);
        font-size: var(--text-xs);
        color: var(--text-muted);
        font-family: var(--font-mono);
        margin-bottom: var(--sp-2);
      }

      .channel-actions {
        display: flex;
        align-items: center;
        justify-content: flex-end;
        gap: var(--sp-2);
      }

      /* Remote access section */
      .remote-grid {
        display: flex;
        flex-direction: column;
        gap: var(--sp-3);
      }

      .remote-row {
        display: flex;
        align-items: center;
        gap: var(--sp-3);
        padding: var(--sp-3) var(--sp-4);
        background: var(--surface-1);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
      }

      .remote-row .label {
        font-size: var(--text-xs);
        font-weight: var(--weight-medium);
        color: var(--text-muted);
        min-width: 120px;
        flex-shrink: 0;
      }

      .remote-row .value {
        flex: 1;
        font-size: var(--text-xs);
        font-family: var(--font-mono);
        color: var(--text);
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }

      .remote-row .remote-flex {
        flex: 1;
      }

      /* Telegram webhook block — column layout */
      .remote-row.column {
        flex-direction: column;
        align-items: stretch;
      }

      .remote-row .webhook-row-head {
        display: flex;
        align-items: center;
        gap: var(--sp-3);
        margin-bottom: var(--sp-2);
      }

      .webhook-info {
        display: flex;
        flex-direction: column;
        gap: var(--sp-2);
        padding: var(--sp-3) var(--sp-4);
        background: var(--surface-1);
        border: 1px solid var(--border);
        border-radius: var(--radius-md);
        font-size: var(--text-xs);
        font-family: var(--font-mono);
        color: var(--text-muted);
      }

      .webhook-info .webhook-url {
        color: var(--text);
        word-break: break-all;
      }

      .webhook-info .webhook-error {
        color: var(--error);
      }

      .webhook-actions {
        display: flex;
        align-items: center;
        gap: var(--sp-2);
        margin-top: var(--sp-2);
      }

      .webhook-actions input {
        flex: 1;
      }

      .confirm-msg {
        font-size: var(--text-xs);
        color: var(--warn);
        margin-top: var(--sp-1);
      }

      .platform-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
        gap: var(--sp-3);
      }

      /* Loading skeleton stack — used in the initial loading state */
      .skeleton-stack {
        display: flex;
        flex-direction: column;
        gap: var(--sp-4);
        padding: var(--sp-4) 0;
      }

      /* Error message */
      .err-msg {
        color: var(--error);
        font-size: var(--text-xs);
        margin-top: var(--sp-2);
        min-height: 16px;
      }

      /* Inline action row: places a crowclaw-button row aligned right */
      .actions-row {
        display: flex;
        gap: var(--sp-2);
        align-items: center;
      }
      .actions-row.end {
        justify-content: flex-end;
      }
      .row-spacer {
        margin-top: var(--sp-3);
      }
    `,
  ];

  /* ---- reactive state ---- */

  @state() private systemStatus: SystemStatus | null = null;
  @state() private providers: ProviderDisplay[] = [];
  @state() private mcpServers: McpServer[] = [];
  @state() private mcpCatalog: McpCatalogEntry[] = [];
  @state() private platforms: GatewayPlatform[] = [];
  @state() private tools: ToolInfo[] = [];
  @state() private installedPlugins: InstalledPlugin[] = [];
  @state() private pluginCatalog: PluginCatalogEntry[] = [];

  @state() private loading = true;
  @state() private toolSearch = '';
  @state() private pluginCatalogQuery = '';

  /* Tools toggle */
  @state() private togglingTool: string | null = null;

  /* Provider test */
  @state() private testingProvider: string | null = null;

  /* Provider config form */
  @state() private configuringProvider: string | null = null;
  @state() private providerForm = { slot: '', name: '', provider: '', baseUrl: '', apiKey: '', model: '' };

  /* MCP reconnect */
  @state() private reconnectingMcp: string | null = null;

  /* MCP add form */
  @state() private showMcpForm = false;
  @state() private mcpForm = { name: '', command: '', args: '', description: '' };
  @state() private mcpEnvVars: { key: string; value: string }[] = [];
  @state() private mcpFormError = '';
  @state() private mcpCatalogQuery = '';
  @state() private selectedMcpCatalog: McpCatalogEntry | null = null;
  @state() private mcpCatalogEnvValues: Record<string, string> = {};
  @state() private installingMcpSlug: string | null = null;
  @state() private mcpAdvancedRaw = false;
  @state() private installingPluginSlug: string | null = null;
  @state() private configuringPlugin: string | null = null;

  /* #189 — modal-driven plugin install / configure / uninstall flows.
   * - selectedPluginToInstall: catalog entry whose permissions modal is open.
   * - pluginToConfigure: installed plugin whose config form modal is open.
   * - pluginToUninstall: installed plugin whose confirm-uninstall modal is open.
   * - pluginConfigForm: in-progress config draft, keyed by schema property name.
   *   Values are stored as the user-typed strings; coerced to typed values on submit.
   * - pluginConfigJson: raw JSON draft used when a plugin lacks a config schema. */
  @state() private selectedPluginToInstall: PluginCatalogEntry | null = null;
  @state() private pluginToConfigure: InstalledPlugin | null = null;
  @state() private pluginToUninstall: InstalledPlugin | null = null;
  @state() private pluginConfigForm: Record<string, string | boolean> = {};
  @state() private pluginConfigJson = '';
  @state() private pluginConfigError = '';

  /* Platform config expand */
  @state() private expandedPlatform: string | null = null;
  @state() private platformConfigForm: Record<string, string> = {};
  @state() private platformPolicyForm: PlatformPolicy = { dmPolicy: 'pairing', groupPolicy: 'open', requireMention: false };
  @state() private probingPlatform: string | null = null;

  /* v0.8.4 #200 — setup wizard state. `wizardPlatform` is non-null while the
   * wizard modal is open; closing the wizard resets it to null. */
  @state() private wizardPlatform: WizardPlatform | null = null;

  /* Channels */
  @state() private channels: GatewayChannel[] = [];

  /* Pairings */
  @state() private pairings: PairingEntry[] = [];
  @state() private gatewayActivity: GatewayActivityEntry[] = [];
  @state() private showPairings: Record<string, boolean> = {};
  @state() private approvingPairing: string | null = null;
  @state() private rejectingPairing: string | null = null;
  @state() private rotatedSecret: { platform: string; secret: string; graceUntil?: string | null } | null = null;

  /* Remote access */
  @state() private publicUrlOverride = '';
  @state() private telegramWebhookInfo: TelegramWebhookInfo | null = null;
  @state() private webhookUrlInput = '';
  @state() private showWebhookDeleteConfirm = false;
  @state() private settingWebhook = false;
  @state() private deletingWebhook = false;

  /* ---- lifecycle ---- */

  connectedCallback() {
    super.connectedCallback();
    this._fetchAll();
  }

  private async _fetchAll() {
    this.loading = true;
    await Promise.allSettled([
      this._fetchStatus(),
      this._fetchProviders(),
      this._fetchMcp(),
      this._fetchMcpCatalog(),
      this._fetchPlugins(),
      this._fetchPluginCatalog(),
      this._fetchPlatforms(),
      this._fetchTools(),
      this._fetchPairings(),
      this._fetchGatewayActivity(),
      this._fetchTelegramWebhook(),
    ]);
    this.loading = false;
  }

  private async _fetchStatus() {
    try {
      const raw = await api<SystemStatusResponse>('/api/system/status');

      // Extract tools from the status response (no separate /api/tools endpoint)
      this.tools = (raw.tools ?? []).map((t) =>
        typeof t === 'string'
          ? { name: t as string, description: '', runtime: 'worker' }
          : t,
      );

      // Derive the overview panel status from the raw response
      this.systemStatus = {
        providers: this.providers, // filled by _fetchProviders
        gateway: {
          status: raw.gateway?.slackSigningSecretConfigured ? 'live' : 'disc',
          platforms: 0, // updated after _fetchPlatforms
        },
        mcp: {
          status: raw.mcp ? (raw.mcp.degraded ? 'degraded' : 'live') : 'disc',
          servers: raw.mcp?.servers?.length ?? 0,
        },
        tools: { count: this.tools.length },
      };
    } catch {
      this.systemStatus = null;
    }
  }

  private async _fetchProviders() {
    try {
      const data = await api<{
        ok: boolean;
        config: ProviderConfig | null;
        slots: ProviderConfig;
      }>('/api/providers/config');

      const slots = data.slots ?? data.config ?? {};
      const list: ProviderDisplay[] = [];
      for (const [slotName, slot] of Object.entries(slots) as [string, ProviderSlot | null | undefined][]) {
        if (!slot || slot.provider === 'none') continue;
        list.push({
          slot: slotName,
          name: slot.name ?? slotName,
          provider: slot.provider,
          model: slot.model,
          baseUrl: slot.baseUrl ?? '',
          hasKey: slot.apiKey === '***',
        });
      }
      this.providers = list;
    } catch {
      this.providers = [];
    }
  }

  private async _fetchMcp() {
    try {
      const data = await api<{ servers: McpServer[] }>('/api/mcp/servers');
      this.mcpServers = data.servers ?? [];
    } catch {
      this.mcpServers = [];
    }
  }

  private async _fetchMcpCatalog() {
    try {
      const data = await api<{ catalog: McpCatalogEntry[] }>('/api/mcp/catalog');
      this.mcpCatalog = data.catalog ?? [];
    } catch {
      this.mcpCatalog = [];
    }
  }

  private async _fetchPlugins() {
    try {
      const data = await api<InstalledPlugin[]>('/api/plugins');
      this.installedPlugins = Array.isArray(data) ? data : [];
    } catch {
      this.installedPlugins = [];
    }
  }

  private async _fetchPluginCatalog() {
    try {
      const data = await api<{ catalog: PluginCatalogEntry[] }>('/api/plugins/catalog');
      this.pluginCatalog = data.catalog ?? [];
    } catch {
      this.pluginCatalog = [];
    }
  }

  private async _fetchPlatforms() {
    try {
      const data = await api<{
        platforms: Array<{
          name: string;
          inboundRoute: string;
          inboundStatus: string;
          outboundMode: string;
          outboundRoute?: string;
          policy?: PlatformPolicy;
          configured?: boolean;
          allowlist?: string[];
        }>;
        knownChannels?: Array<{
          platform: string;
          channelId: string;
          lastMessageAt?: string;
          messageCount?: number;
          muted?: boolean;
        }>;
        activity?: GatewayActivityEntry[];
      }>('/api/gateway/status');

      this.platforms = (data.platforms ?? []).map((p) => ({
        name: p.name,
        inboundRoute: p.inboundRoute,
        inboundStatus: p.inboundStatus,
        outboundMode: p.outboundMode,
        outboundRoute: p.outboundRoute,
        enabled: p.outboundMode !== 'not-exposed',
        configured: p.configured ?? false,
        policy: p.policy ?? null,
        allowlist: p.allowlist ?? [],
      }));

      // Extract tracked channel data
      this.channels = (data.knownChannels ?? []).map((s) => ({
        platform: s.platform,
        channelId: s.channelId,
        lastMessageAt: s.lastMessageAt,
        messageCount: s.messageCount ?? 0,
        muted: s.muted ?? false,
      }));
      this.gatewayActivity = data.activity ?? this.gatewayActivity;

      // Update the gateway platform count in systemStatus if already loaded
      if (this.systemStatus) {
        this.systemStatus = {
          ...this.systemStatus,
          gateway: {
            ...this.systemStatus.gateway,
            platforms: this.platforms.length,
          },
        };
      }
    } catch {
      this.platforms = [];
      this.channels = [];
    }
  }

  /** Tools are fetched from /api/system/status, not a separate endpoint */
  private async _fetchTools() {
    // Tools are already loaded by _fetchStatus; this is a no-op.
    // Kept for structural consistency with _fetchAll.
  }

  private async _fetchPairings() {
    try {
      const data = await api<{ pairings: PairingEntry[] }>('/api/gateway/pairings');
      this.pairings = data.pairings ?? [];
    } catch {
      this.pairings = [];
    }
  }

  private async _fetchGatewayActivity() {
    try {
      const data = await api<{ events: GatewayActivityEntry[] }>('/api/gateway/activity?limit=50');
      this.gatewayActivity = data.events ?? [];
    } catch {
      this.gatewayActivity = [];
    }
  }

  private async _fetchTelegramWebhook() {
    try {
      const data = await api<TelegramWebhookInfo>('/api/gateway/telegram/webhook');
      this.telegramWebhookInfo = data;
    } catch {
      this.telegramWebhookInfo = null;
    }
  }

  /* ---- platform operations ---- */

  private async _probePlatform(platform: GatewayPlatform) {
    this.probingPlatform = platform.name;
    try {
      const result = await api<PlatformProbeResult>(
        `/api/gateway/${encodeURIComponent(platform.name)}/probe`,
        { method: 'POST' },
      );
      this.platforms = this.platforms.map((p) =>
        p.name === platform.name ? { ...p, probeResult: result } : p,
      );
    } catch (error: unknown) {
      const errMsg = error instanceof Error ? error.message : 'Probe failed';
      this.platforms = this.platforms.map((p) =>
        p.name === platform.name
          ? { ...p, probeResult: { ok: false, platform: platform.name, error: errMsg } }
          : p,
      );
    } finally {
      this.probingPlatform = null;
    }
  }

  private _togglePlatformExpand(platform: GatewayPlatform) {
    if (this.expandedPlatform === platform.name) {
      this.expandedPlatform = null;
      return;
    }
    this.expandedPlatform = platform.name;
    this.platformConfigForm = {};
    this.platformPolicyForm = platform.policy
      ? { ...platform.policy }
      : { dmPolicy: 'pairing', groupPolicy: 'open', requireMention: false };
  }

  /* v0.8.4 #200 — wizard open / close / completion handlers. */
  private _openWizard(platform: WizardPlatform) {
    this.wizardPlatform = platform;
  }

  private _closeWizard = () => {
    this.wizardPlatform = null;
  };

  private _onWizardComplete = async () => {
    // Refresh both the platform list and the Telegram webhook info so the
    // Connect view shows the new credentials/webhook without needing a
    // manual reload.
    this.wizardPlatform = null;
    await Promise.allSettled([
      this._fetchPlatforms(),
      this._fetchTelegramWebhook(),
    ]);
  };

  private async _savePlatformConfig(platform: GatewayPlatform) {
    try {
      await api(`/api/gateway/${encodeURIComponent(platform.name)}/config`, {
        method: 'POST',
        body: JSON.stringify({
          enabled: platform.enabled,
          ...this.platformConfigForm,
        }),
      });
      this.expandedPlatform = null;
      await this._fetchPlatforms();
    } catch (error: unknown) {
      if (error instanceof Error) {
        showToast('Failed to save platform config', 'error');
      }
    }
  }

  private async _savePlatformPolicy(platform: GatewayPlatform) {
    try {
      await api(`/api/gateway/${encodeURIComponent(platform.name)}/policy`, {
        method: 'POST',
        body: JSON.stringify(this.platformPolicyForm),
      });
      await this._fetchPlatforms();
    } catch (error: unknown) {
      if (error instanceof Error) {
        showToast('Failed to save policy', 'error');
      }
    }
  }

  /* ---- pairing operations ---- */

  private _togglePairingView(platform: string) {
    this.showPairings = {
      ...this.showPairings,
      [platform]: !this.showPairings[platform],
    };
  }

  private _pendingPairingsForPlatform(platform: string): PairingEntry[] {
    const now = Date.now();
    return this.pairings.filter(
      (p) => p.platform === platform && new Date(p.expiresAt).getTime() > now,
    );
  }

  private async _approvePairing(code: string) {
    this.approvingPairing = code;
    try {
      await api('/api/gateway/pairing/approve', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      await this._fetchPairings();
      await this._fetchGatewayActivity();
    } catch (error: unknown) {
      if (error instanceof Error) {
        showToast('Failed to approve pairing', 'error');
      }
    } finally {
      this.approvingPairing = null;
    }
  }

  private async _rejectPairing(code: string) {
    this.rejectingPairing = code;
    try {
      await api('/api/gateway/pairing/reject', {
        method: 'POST',
        body: JSON.stringify({ code }),
      });
      await this._fetchPairings();
      await this._fetchGatewayActivity();
    } catch (error: unknown) {
      if (error instanceof Error) showToast('Failed to reject pairing', 'error');
    } finally {
      this.rejectingPairing = null;
    }
  }

  private async _revokePairing(platform: string, senderId: string) {
    try {
      await api(`/api/gateway/${encodeURIComponent(platform)}/pairing/revoke`, {
        method: 'POST',
        body: JSON.stringify({ senderId }),
      });
      await this._fetchPlatforms();
      await this._fetchGatewayActivity();
      showToast('Pairing revoked', 'success');
    } catch (error: unknown) {
      if (error instanceof Error) showToast('Failed to revoke pairing', 'error');
    }
  }

  private async _rotateWebhookSecret(platform: string) {
    try {
      const data = await api<{ ok: boolean; platform: string; secret: string; graceUntil?: string | null }>(
        `/api/gateway/${encodeURIComponent(platform)}/secret/rotate`,
        { method: 'POST', body: JSON.stringify({}) },
      );
      this.rotatedSecret = { platform: data.platform, secret: data.secret, graceUntil: data.graceUntil };
      await this._fetchGatewayActivity();
      showToast('Webhook secret rotated', 'success');
    } catch (error: unknown) {
      if (error instanceof Error) showToast('Failed to rotate secret', 'error');
    }
  }

  /* ---- webhook operations ---- */

  private async _setTelegramWebhook() {
    const url = this.webhookUrlInput.trim();
    if (!url) return;
    this.settingWebhook = true;
    try {
      await api('/api/gateway/telegram/webhook', {
        method: 'POST',
        body: JSON.stringify({ url }),
      });
      this.webhookUrlInput = '';
      await this._fetchTelegramWebhook();
    } catch (error: unknown) {
      if (error instanceof Error) {
        showToast('Failed to set webhook', 'error');
      }
    } finally {
      this.settingWebhook = false;
    }
  }

  private async _deleteTelegramWebhook() {
    this.deletingWebhook = true;
    try {
      await api('/api/gateway/telegram/webhook', { method: 'DELETE' });
      this.showWebhookDeleteConfirm = false;
      await this._fetchTelegramWebhook();
    } catch (error: unknown) {
      if (error instanceof Error) {
        showToast('Failed to delete webhook', 'error');
      }
    } finally {
      this.deletingWebhook = false;
    }
  }

  /* ---- channel operations ---- */

  private async _toggleChannelMute(channel: GatewayChannel) {
    const newMuted = !channel.muted;
    // Optimistic update
    this.channels = this.channels.map((c) =>
      c.platform === channel.platform && c.channelId === channel.channelId
        ? { ...c, muted: newMuted }
        : c,
    );
    try {
      await api(`/api/gateway/${encodeURIComponent(channel.platform)}/config`, {
        method: 'POST',
        body: JSON.stringify({ channelId: channel.channelId, muted: newMuted }),
      });
    } catch {
      // Revert
      this.channels = this.channels.map((c) =>
        c.platform === channel.platform && c.channelId === channel.channelId
          ? { ...c, muted: !newMuted }
          : c,
      );
    }
  }

  /* ---- clipboard helper ---- */

  private async _copyToClipboard(text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Fallback: noop in non-secure contexts
    }
  }

  /* ---- provider config ---- */

  private _openProviderConfig(provider: ProviderDisplay) {
    if (this.configuringProvider === provider.slot) {
      this.configuringProvider = null;
      return;
    }
    this.configuringProvider = provider.slot;
    this.providerForm = {
      slot: provider.slot,
      name: provider.name,
      provider: provider.provider,
      baseUrl: provider.baseUrl,
      apiKey: '',
      model: provider.model,
    };
  }

  private _closeProviderConfig() {
    this.configuringProvider = null;
  }

  private async _saveProviderConfig() {
    try {
      // Build a full provider config payload keyed by slot name
      // POST /api/providers/config expects { primary: {...}, fallback: {...}, ... }
      const slotData: ProviderSlot = {
        name: this.providerForm.name,
        provider: this.providerForm.provider,
        model: this.providerForm.model,
        baseUrl: this.providerForm.baseUrl || undefined,
      };
      if (this.providerForm.apiKey) {
        slotData.apiKey = this.providerForm.apiKey;
      }
      const payload: Record<string, ProviderSlot> = {
        [this.providerForm.slot]: slotData,
      };
      // Preserve existing slots by re-fetching current config first
      try {
        const current = await api<{ slots: ProviderConfig }>('/api/providers/config');
        const merged = { ...current.slots, ...payload };
        await api('/api/providers/config', {
          method: 'POST',
          body: JSON.stringify(merged),
        });
      } catch {
        // If we cannot fetch current config, send just the slot
        await api('/api/providers/config', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      // Clear sensitive form data immediately after successful save
      this.providerForm = { ...this.providerForm, apiKey: '' };
      this.configuringProvider = null;
      await this._fetchProviders();
      showToast('Provider config saved', 'success');
    } catch (error: unknown) {
      if (error instanceof Error) {
        showToast('Failed to save provider config', 'error');
      }
    }
  }

  /* ---- provider slot add / remove ---- */

  private _openAddSlot(slotName: string) {
    if (this.configuringProvider === slotName) {
      this.configuringProvider = null;
      return;
    }
    // Pre-fill with primary slot's provider/baseUrl so the user only types the API key.
    const primary = this.providers.find((p) => p.slot === 'primary');
    this.configuringProvider = slotName;
    this.providerForm = {
      slot: slotName,
      name: slotName,
      provider: primary?.provider ?? '',
      baseUrl: primary?.baseUrl ?? '',
      apiKey: '',
      model: primary?.model ?? '',
    };
  }

  private async _removeProviderSlot(slot: string) {
    if (slot === 'primary') return; // Guard: never remove primary
    if (!window.confirm(`Remove ${slot} slot?`)) return;
    try {
      // Re-fetch current config, drop the slot, POST the merged result.
      const current = await api<{ slots: ProviderConfig }>('/api/providers/config');
      const merged: Record<string, ProviderSlot | null> = { ...(current.slots ?? {}) };
      delete merged[slot];
      await api('/api/providers/config', {
        method: 'POST',
        body: JSON.stringify(merged),
      });
      if (this.configuringProvider === slot) {
        this.configuringProvider = null;
      }
      await this._fetchProviders();
      showToast(`Removed ${slot} slot`, 'success');
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      showToast(`Failed to remove ${slot} slot: ${msg}`, 'error');
    }
  }

  /* ---- provider test ---- */

  private async _testProvider(provider: ProviderDisplay) {
    this.testingProvider = provider.slot;
    try {
      // Sending `slot` lets the server resolve the stored apiKey/baseUrl, so the
      // dashboard never has to round-trip secrets just to run a connection test.
      const result = await api<{ ok: boolean; error?: string; response?: string }>(
        '/api/providers/test',
        {
          method: 'POST',
          body: JSON.stringify({
            slot: provider.slot,
            provider: provider.provider,
            model: provider.model,
          }),
        },
      );
      if (result.ok) {
        showToast('Provider test passed', 'success');
      } else {
        showToast(`Provider test failed: ${result.error ?? 'unknown'}`, 'error');
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      showToast('Provider test failed: ' + msg, 'error');
    } finally {
      this.testingProvider = null;
    }
  }

  /* ---- MCP server management ---- */

  private _toggleMcpForm() {
    this.showMcpForm = !this.showMcpForm;
    if (this.showMcpForm) {
      this.mcpForm = { name: '', command: '', args: '', description: '' };
      this.mcpEnvVars = [];
      this.mcpFormError = '';
      this.selectedMcpCatalog = null;
      this.mcpCatalogEnvValues = {};
      this.mcpAdvancedRaw = false;
    }
  }

  private _selectMcpCatalog(entry: McpCatalogEntry) {
    this.selectedMcpCatalog = entry;
    this.mcpFormError = '';
    const nextEnv: Record<string, string> = {};
    for (const key of Object.keys(entry.env ?? {})) {
      nextEnv[key] = this.mcpCatalogEnvValues[key] ?? '';
    }
    this.mcpCatalogEnvValues = nextEnv;
  }

  private _updateMcpCatalogEnv(key: string, value: string) {
    this.mcpCatalogEnvValues = { ...this.mcpCatalogEnvValues, [key]: value };
  }

  private async _installMcpCatalog(entry: McpCatalogEntry) {
    this.installingMcpSlug = entry.slug;
    this.mcpFormError = '';
    try {
      await api('/api/mcp/servers/install', {
        method: 'POST',
        body: JSON.stringify({
          slug: entry.slug,
          env: this.mcpCatalogEnvValues,
        }),
      });
      this.showMcpForm = false;
      this.selectedMcpCatalog = null;
      this.mcpCatalogEnvValues = {};
      await Promise.all([this._fetchMcp(), this._fetchMcpCatalog()]);
      showToast(`Installed ${entry.name}`, 'success');
    } catch (error: unknown) {
      this.mcpFormError = error instanceof Error ? error.message : 'Failed to install MCP server';
    } finally {
      this.installingMcpSlug = null;
    }
  }

  private _addEnvVar() {
    this.mcpEnvVars = [...this.mcpEnvVars, { key: '', value: '' }];
  }

  private _removeEnvVar(index: number) {
    this.mcpEnvVars = this.mcpEnvVars.filter((_, i) => i !== index);
  }

  private _updateEnvVar(index: number, field: 'key' | 'value', val: string) {
    this.mcpEnvVars = this.mcpEnvVars.map((ev, i) =>
      i === index ? { ...ev, [field]: val } : ev,
    );
  }

  private async _addMcpServer() {
    if (!this.mcpForm.name.trim() || !this.mcpForm.command.trim()) {
      this.mcpFormError = 'Name and command are required';
      return;
    }

    this.mcpFormError = '';

    const args = this.mcpForm.args
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean);

    const env: Record<string, string> = {};
    for (const ev of this.mcpEnvVars) {
      if (ev.key.trim()) {
        env[ev.key.trim()] = ev.value;
      }
    }

    try {
      await api('/api/mcp/servers', {
        method: 'POST',
        body: JSON.stringify({
          name: this.mcpForm.name.trim(),
          command: this.mcpForm.command.trim(),
          args,
          description: this.mcpForm.description.trim() || undefined,
          env: Object.keys(env).length > 0 ? env : undefined,
        }),
      });
      this.showMcpForm = false;
      await this._fetchMcp();
    } catch (error: unknown) {
      if (error instanceof Error) {
        this.mcpFormError = error.message;
      } else {
        this.mcpFormError = 'Failed to add server';
      }
    }
  }

  private async _removeMcpServer(name: string) {
    if (!window.confirm(`Remove MCP server "${name}"?`)) return;
    try {
      await api(`/api/mcp/servers/${encodeURIComponent(name)}`, {
        method: 'DELETE',
      });
      await this._fetchMcp();
    } catch (error: unknown) {
      if (error instanceof Error) {
        showToast('Failed to remove MCP server', 'error');
      }
    }
  }

  private async _reconnectMcpServer(name: string) {
    this.reconnectingMcp = name;
    try {
      const result = await api<{ ok: boolean; error?: string }>(
        `/api/mcp/servers/${encodeURIComponent(name)}/reconnect`,
        { method: 'POST' },
      );
      if (result.ok) {
        showToast(`Reconnected to ${name}`, 'success');
      } else {
        showToast(`Failed to reconnect ${name}: ${result.error ?? 'unknown'}`, 'error');
      }
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : 'Unknown error';
      showToast(`Failed to reconnect ${name}: ${msg}`, 'error');
    } finally {
      this.reconnectingMcp = null;
    }
  }

  /* ---- plugin catalog ---- */

  private _pluginPermissionSummary(manifest: PluginManifest): string {
    const permissions = manifest.permissions;
    const parts = [
      ...(manifest.hooks ?? []).map((hook) => `hook:${hook}`),
      ...(permissions?.tools ?? []).map((tool) => `tool:${tool}`),
      permissions?.memory ? `memory:${permissions.memory}` : '',
      permissions?.network ? 'network' : '',
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(', ') : 'no declared permissions';
  }

  /* #189 — All three plugin actions go through Lit modals so the user reviews
   * permissions / edits typed config / confirms uninstall in-app rather than
   * via `window.confirm` / `window.prompt`. The async submit handlers below
   * are what actually hit the runtime — the open/close handlers only manage
   * modal state. */

  private _openInstallPluginModal(entry: PluginCatalogEntry) {
    this.selectedPluginToInstall = entry;
  }

  private _closeInstallPluginModal() {
    this.selectedPluginToInstall = null;
  }

  private async _confirmInstallPlugin() {
    const entry = this.selectedPluginToInstall;
    if (!entry) return;
    this.installingPluginSlug = entry.slug;
    try {
      await api('/api/plugins/install', {
        method: 'POST',
        body: JSON.stringify({ slug: entry.slug }),
      });
      await Promise.all([this._fetchPlugins(), this._fetchPluginCatalog()]);
      showToast(`Installed ${entry.manifest.name}`, 'success');
      this.selectedPluginToInstall = null;
    } catch (error: unknown) {
      showToast(error instanceof Error ? error.message : 'Failed to install plugin', 'error');
    } finally {
      this.installingPluginSlug = null;
    }
  }

  private _openConfigurePluginModal(plugin: InstalledPlugin) {
    this.pluginToConfigure = plugin;
    this.pluginConfigError = '';
    const schema = plugin.manifest.defaultConfigSchema;
    if (this._isFormSchema(schema)) {
      this.pluginConfigForm = this._initialFormValues(schema, plugin.config ?? {});
      this.pluginConfigJson = '';
    } else {
      this.pluginConfigForm = {};
      this.pluginConfigJson = JSON.stringify(plugin.config ?? {}, null, 2);
    }
  }

  private _closeConfigurePluginModal() {
    this.pluginToConfigure = null;
    this.pluginConfigForm = {};
    this.pluginConfigJson = '';
    this.pluginConfigError = '';
  }

  /** Whether a manifest schema can drive the form-builder. We support a flat
   * `type:'object'` schema with primitive / `array<string|number>` properties.
   * Anything more elaborate falls back to the JSON textarea. */
  private _isFormSchema(schema: PluginConfigSchema | undefined): schema is PluginConfigSchema {
    if (!schema || schema.type !== 'object') return false;
    const props = schema.properties;
    if (!props || Object.keys(props).length === 0) return false;
    return true;
  }

  private _initialFormValues(
    schema: PluginConfigSchema,
    existing: Record<string, unknown>,
  ): Record<string, string | boolean> {
    const out: Record<string, string | boolean> = {};
    for (const [key, prop] of Object.entries(schema.properties ?? {})) {
      const current = existing[key];
      if (prop.type === 'boolean') {
        out[key] = typeof current === 'boolean'
          ? current
          : prop.default === true;
        continue;
      }
      if (prop.type === 'array') {
        if (Array.isArray(current)) {
          out[key] = current.map((v) => String(v)).join(', ');
        } else if (Array.isArray(prop.default)) {
          out[key] = prop.default.map((v) => String(v)).join(', ');
        } else {
          out[key] = '';
        }
        continue;
      }
      if (current !== undefined && current !== null) {
        out[key] = String(current);
      } else if (prop.default !== undefined && prop.default !== null) {
        out[key] = String(prop.default);
      } else {
        out[key] = '';
      }
    }
    return out;
  }

  /** Coerce form values back to typed JSON per the schema. Returns null and
   * sets `pluginConfigError` if a required field is missing or a number cannot
   * be parsed. */
  private _coerceFormConfig(
    schema: PluginConfigSchema,
    form: Record<string, string | boolean>,
  ): Record<string, unknown> | null {
    const out: Record<string, unknown> = {};
    const required = new Set(schema.required ?? []);
    for (const [key, prop] of Object.entries(schema.properties ?? {})) {
      const raw = form[key];
      if (prop.type === 'boolean') {
        out[key] = Boolean(raw);
        continue;
      }
      const text = typeof raw === 'string' ? raw.trim() : '';
      if (text === '') {
        if (required.has(key)) {
          this.pluginConfigError = `${key} is required`;
          return null;
        }
        continue;
      }
      if (prop.type === 'number' || prop.type === 'integer') {
        const num = Number(text);
        if (Number.isNaN(num)) {
          this.pluginConfigError = `${key} must be a number`;
          return null;
        }
        out[key] = prop.type === 'integer' ? Math.trunc(num) : num;
        continue;
      }
      if (prop.type === 'array') {
        const items = text.split(',').map((s) => s.trim()).filter(Boolean);
        if (prop.items?.type === 'number' || prop.items?.type === 'integer') {
          const nums: number[] = [];
          for (const item of items) {
            const n = Number(item);
            if (Number.isNaN(n)) {
              this.pluginConfigError = `${key} contains a non-numeric item: ${item}`;
              return null;
            }
            nums.push(prop.items?.type === 'integer' ? Math.trunc(n) : n);
          }
          out[key] = nums;
        } else {
          out[key] = items;
        }
        continue;
      }
      out[key] = text;
    }
    return out;
  }

  private async _confirmConfigurePlugin() {
    const plugin = this.pluginToConfigure;
    if (!plugin) return;
    let config: Record<string, unknown>;
    const schema = plugin.manifest.defaultConfigSchema;
    if (this._isFormSchema(schema)) {
      const coerced = this._coerceFormConfig(schema, this.pluginConfigForm);
      if (!coerced) return;
      config = coerced;
    } else {
      const raw = this.pluginConfigJson.trim();
      if (raw === '') {
        config = {};
      } else {
        try {
          const parsed: unknown = JSON.parse(raw);
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            this.pluginConfigError = 'Config must be a JSON object';
            return;
          }
          config = parsed as Record<string, unknown>;
        } catch {
          this.pluginConfigError = 'Plugin config must be valid JSON';
          return;
        }
      }
    }
    this.pluginConfigError = '';
    this.configuringPlugin = plugin.name;
    try {
      await api('/api/plugins/configure', {
        method: 'POST',
        body: JSON.stringify({ name: plugin.name, config }),
      });
      await this._fetchPlugins();
      showToast(`Configured ${plugin.name}`, 'success');
      this._closeConfigurePluginModal();
    } catch (error: unknown) {
      showToast(error instanceof Error ? error.message : 'Failed to configure plugin', 'error');
    } finally {
      this.configuringPlugin = null;
    }
  }

  private _openUninstallPluginModal(plugin: InstalledPlugin) {
    this.pluginToUninstall = plugin;
  }

  private _closeUninstallPluginModal() {
    this.pluginToUninstall = null;
  }

  private async _confirmUninstallPlugin() {
    const plugin = this.pluginToUninstall;
    if (!plugin) return;
    try {
      await api('/api/plugins/uninstall', {
        method: 'POST',
        body: JSON.stringify({ name: plugin.name }),
      });
      await Promise.all([this._fetchPlugins(), this._fetchPluginCatalog()]);
      showToast(`Uninstalled ${plugin.name}`, 'success');
      this.pluginToUninstall = null;
    } catch (error: unknown) {
      showToast(error instanceof Error ? error.message : 'Failed to uninstall plugin', 'error');
    }
  }

  /* ---- platform toggle ---- */

  private async _togglePlatform(platform: GatewayPlatform) {
    const newEnabled = !platform.enabled;
    // Confirm before disabling a platform
    if (!newEnabled && !window.confirm(`Disable platform "${platform.name}"?`)) return;
    // Optimistic update
    this.platforms = this.platforms.map((p) =>
      p.name === platform.name ? { ...p, enabled: newEnabled } : p,
    );
    try {
      // POST /api/gateway/{platform}/config — sets { enabled, token }
      await api(`/api/gateway/${encodeURIComponent(platform.name)}/config`, {
        method: 'POST',
        body: JSON.stringify({ enabled: newEnabled }),
      });
    } catch {
      // Revert on failure
      this.platforms = this.platforms.map((p) =>
        p.name === platform.name ? { ...p, enabled: !newEnabled } : p,
      );
    }
  }

  /* ---- tool toggle ---- */

  private async _toggleTool(tool: ToolInfo) {
    const newDisabled = !tool.disabled;
    this.togglingTool = tool.name;
    // Optimistic update
    this.tools = this.tools.map((t) =>
      t.name === tool.name ? { ...t, disabled: newDisabled } : t,
    );
    try {
      await api<{ ok: boolean; name: string; disabled: boolean }>(
        `/api/tools/${encodeURIComponent(tool.name)}/toggle`,
        {
          method: 'POST',
          body: JSON.stringify({ disabled: newDisabled }),
        },
      );
      // Refresh tools list to reflect the persisted state
      await this._fetchStatus();
    } catch (error: unknown) {
      // Revert
      this.tools = this.tools.map((t) =>
        t.name === tool.name ? { ...t, disabled: !newDisabled } : t,
      );
      const msg = error instanceof Error ? error.message : 'Unknown error';
      showToast(`Failed to toggle ${tool.name}: ${msg}`, 'error');
    } finally {
      this.togglingTool = null;
    }
  }

  /* ---- tools helpers ---- */

  private get _filteredTools(): ToolInfo[] {
    const q = this.toolSearch.toLowerCase();
    if (!q) return this.tools;
    return this.tools.filter(
      (t) =>
        t.name.toLowerCase().includes(q) ||
        t.description.toLowerCase().includes(q),
    );
  }

  private get _groupedTools(): Map<string, ToolInfo[]> {
    const groups = new Map<string, ToolInfo[]>();
    for (const tool of this._filteredTools) {
      const dotIndex = tool.name.indexOf('.');
      const ns = dotIndex > 0 ? tool.name.slice(0, dotIndex) : 'other';
      const list = groups.get(ns) ?? [];
      list.push(tool);
      groups.set(ns, list);
    }
    return new Map([...groups.entries()].sort(([a], [b]) => a.localeCompare(b)));
  }

  /* ---- status helpers ---- */

  private _statusLabel(status: string): string {
    if (status === 'live' || status === 'connected' || status === 'ok') return 'Live';
    if (status === 'sim' || status === 'simulated') return 'Simulated';
    return 'Disconnected';
  }

  /**
   * Map a domain-level status string to a `<crowclaw-status-dot>` status prop.
   * - live/connected/ok → 'ok'
   * - sim/simulated      → 'warn'
   * - everything else    → 'idle'
   */
  private _statusDotKind(status: string): 'ok' | 'warn' | 'idle' {
    if (status === 'live' || status === 'connected' || status === 'ok') return 'ok';
    if (status === 'sim' || status === 'simulated') return 'warn';
    return 'idle';
  }

  /* ---- render ---- */

  render() {
    if (this.loading) {
      return html`
        <div class="skeleton-stack" role="status" aria-live="polite" aria-busy="true">
          <crowclaw-skeleton-card lines="3"></crowclaw-skeleton-card>
          <crowclaw-skeleton-card lines="3"></crowclaw-skeleton-card>
          <crowclaw-skeleton-list rows="4"></crowclaw-skeleton-list>
        </div>
      `;
    }

    return html`
      ${this._renderProviders()}
      ${this._renderMcpServers()}
      ${this._renderPlugins()}
      ${this._renderPlatforms()}
      ${this._renderGatewaySecurity()}
      ${this._renderGatewayActivity()}
      ${this._renderChannels()}
      ${this._renderRemoteAccess()}
      ${this._renderTools()}
      ${this._renderPlatformWizard()}
    `;
  }

  /* v0.8.4 #200 — render the active wizard, if any. We render only when a
   * platform is selected so the modal mounts/unmounts and resets its state on
   * each open. */
  private _renderPlatformWizard() {
    if (!this.wizardPlatform) return nothing;
    return html`
      <crowclaw-platform-wizard
        platform=${this.wizardPlatform}
        ?open=${true}
        public-url=${this.publicUrlOverride}
        @close=${this._closeWizard}
        @wizard-complete=${this._onWizardComplete}
      ></crowclaw-platform-wizard>
    `;
  }

  /* ---- Section: Providers ---- */

  private static readonly KNOWN_SLOTS = ['primary', 'fallback', 'vision', 'compression', 'embedding'] as const;

  private _renderProviders() {
    const present = new Set(this.providers.map((p) => p.slot));
    const missing = ConnectView.KNOWN_SLOTS.filter((s) => !present.has(s));
    return html`
      <div class="section-block">
        <div class="section-header">Providers</div>
        ${this.providers.length === 0 && missing.length === 0
          ? html`
              <crowclaw-empty
                icon="skills"
                title="No providers configured"
                description="Connect an LLM provider (OpenAI, Anthropic, OpenRouter, ...) to start chatting."
                cta-label="Add primary provider"
                cta-event="cc-empty-add-provider"
                @cc-empty-add-provider=${() => this._openAddSlot('primary')}
              ></crowclaw-empty>
            `
          : html`
              <div class="provider-grid">
                ${this.providers.map((p) => this._renderProviderCard(p))}
                ${missing.map((slot) => this._renderAddSlotCard(slot))}
              </div>
            `}
      </div>
    `;
  }

  private _renderAddSlotCard(slotName: string) {
    const isConfiguring = this.configuringProvider === slotName;
    return html`
      <div class="provider-card">
        <div class="provider-hdr">
          <crowclaw-status-dot status="idle" aria-live="polite"></crowclaw-status-dot>
          <span class="provider-name">Add ${slotName} slot</span>
        </div>
        <div class="provider-url">No ${slotName} slot configured</div>
        <div class="provider-actions">
          <crowclaw-button
            variant=${isConfiguring ? 'primary' : 'secondary'}
            size="sm"
            aria-label="Add ${slotName} slot"
            @click=${() => this._openAddSlot(slotName)}
          >${isConfiguring ? 'Close' : 'Add'}</crowclaw-button>
        </div>
        ${isConfiguring ? this._renderProviderForm() : nothing}
      </div>
    `;
  }

  private _renderProviderCard(provider: ProviderDisplay) {
    const isConfiguring = this.configuringProvider === provider.slot;
    const canRemove = provider.slot !== 'primary';
    const dotStatus = provider.hasKey ? 'ok' : 'idle';
    return html`
      <div class="provider-card">
        <div class="provider-hdr">
          <crowclaw-status-dot status=${dotStatus} aria-live="polite"></crowclaw-status-dot>
          <span class="provider-name">${provider.name} (${provider.slot})</span>
        </div>
        <div class="provider-url">${provider.baseUrl || provider.provider} / ${provider.model}</div>
        <div class="provider-actions">
          <crowclaw-button
            variant="ghost"
            size="sm"
            aria-label="Test ${provider.name} provider"
            ?loading=${this.testingProvider === provider.slot}
            ?disabled=${this.testingProvider === provider.slot}
            @click=${() => this._testProvider(provider)}
          >${this.testingProvider === provider.slot ? 'Testing' : 'Test'}</crowclaw-button>
          <crowclaw-button
            variant=${isConfiguring ? 'primary' : 'ghost'}
            size="sm"
            aria-label="Configure ${provider.name} provider"
            @click=${() => this._openProviderConfig(provider)}
          >${isConfiguring ? 'Close' : 'Configure'}</crowclaw-button>
          ${canRemove
            ? html`
                <crowclaw-button
                  variant="danger"
                  size="sm"
                  aria-label="Remove ${provider.slot} slot"
                  @click=${() => this._removeProviderSlot(provider.slot)}
                >Remove</crowclaw-button>
              `
            : nothing}
        </div>
        ${isConfiguring ? this._renderProviderForm() : nothing}
      </div>
    `;
  }

  private _renderProviderForm() {
    return html`
      <div class="provider-form">
        <div class="form-group">
          <label class="form-label" for="provider-form-name">Name</label>
          <input
            id="provider-form-name"
            class="form-input"
            .value=${this.providerForm.name}
            @input=${(e: InputEvent) => {
              this.providerForm = {
                ...this.providerForm,
                name: (e.target as HTMLInputElement).value,
              };
            }}
          />
        </div>
        <div class="form-group">
          <label class="form-label" for="provider-form-provider">Provider</label>
          <input
            id="provider-form-provider"
            class="form-input"
            placeholder="openai, anthropic, openrouter, ..."
            .value=${this.providerForm.provider}
            @input=${(e: InputEvent) => {
              this.providerForm = {
                ...this.providerForm,
                provider: (e.target as HTMLInputElement).value,
              };
            }}
          />
        </div>
        <div class="form-group">
          <label class="form-label" for="provider-form-model">Model</label>
          <input
            id="provider-form-model"
            class="form-input"
            placeholder="gpt-4o, claude-sonnet-4-20250514, ..."
            .value=${this.providerForm.model}
            @input=${(e: InputEvent) => {
              this.providerForm = {
                ...this.providerForm,
                model: (e.target as HTMLInputElement).value,
              };
            }}
          />
        </div>
        <div class="form-group">
          <label class="form-label" for="provider-form-base-url">Base URL</label>
          <input
            id="provider-form-base-url"
            class="form-input"
            placeholder="https://api.openai.com/v1"
            .value=${this.providerForm.baseUrl}
            @input=${(e: InputEvent) => {
              this.providerForm = {
                ...this.providerForm,
                baseUrl: (e.target as HTMLInputElement).value,
              };
            }}
          />
        </div>
        <div class="form-group">
          <label class="form-label" for="provider-form-api-key">API Key</label>
          <input
            id="provider-form-api-key"
            class="form-input"
            type="password"
            placeholder="sk-..."
            .value=${this.providerForm.apiKey}
            @input=${(e: InputEvent) => {
              this.providerForm = {
                ...this.providerForm,
                apiKey: (e.target as HTMLInputElement).value,
              };
            }}
          />
          <div class="form-hint">Leave blank to keep the existing key</div>
        </div>
        <div class="form-actions">
          <crowclaw-button
            variant="secondary"
            size="sm"
            aria-label="Cancel provider configuration"
            @click=${this._closeProviderConfig}
          >Cancel</crowclaw-button>
          <crowclaw-button
            variant="primary"
            size="sm"
            aria-label="Save provider configuration"
            @click=${this._saveProviderConfig}
          >Save</crowclaw-button>
        </div>
      </div>
    `;
  }

  /* ---- Section 3: MCP Servers ---- */

  private _renderMcpServers() {
    return html`
      <div class="section-block">
        <div class="section-header">MCP Servers</div>
        ${this.mcpServers.length === 0 && !this.showMcpForm
          ? html`
              <crowclaw-empty
                icon="mcp"
                title="No MCP servers"
                description="Connect Model Context Protocol servers to extend your agent with new tools and resources."
                cta-label="Add from catalog"
              ></crowclaw-empty>
            `
          : html`
              <div class="mcp-list">
                ${this.mcpServers.map((s) => this._renderMcpItem(s))}
              </div>
            `}
        ${this.showMcpForm ? this._renderMcpAddForm() : nothing}
        <div class="row-spacer">
          <crowclaw-button
            variant=${this.showMcpForm ? 'secondary' : 'primary'}
            size="sm"
            aria-label="${this.showMcpForm ? 'Cancel add MCP server' : 'Add MCP server'}"
            @click=${this._toggleMcpForm}
          >${this.showMcpForm ? 'Cancel' : 'Add MCP Server'}</crowclaw-button>
        </div>
      </div>
    `;
  }

  private _renderMcpItem(server: McpServer) {
    return html`
      <div class="mcp-item">
        <crowclaw-status-dot status="ok" aria-live="polite"></crowclaw-status-dot>
        <div class="mcp-info">
          <div class="mcp-name">${server.name}</div>
          <div class="mcp-cmd">${server.command}${server.args?.length ? ` ${server.args.join(' ')}` : ''}</div>
          ${server.description
            ? html`<div class="mcp-desc">${server.description}</div>`
            : nothing}
        </div>
        <crowclaw-button
          variant="ghost"
          size="sm"
          aria-label="Reconnect ${server.name}"
          ?loading=${this.reconnectingMcp === server.name}
          ?disabled=${this.reconnectingMcp === server.name}
          @click=${() => this._reconnectMcpServer(server.name)}
        >${this.reconnectingMcp === server.name ? 'Reconnecting' : 'Reconnect'}</crowclaw-button>
        ${server.custom !== false
          ? html`
              <crowclaw-button
                variant="danger"
                size="sm"
                aria-label="Remove ${server.name}"
                @click=${() => this._removeMcpServer(server.name)}
              >Remove</crowclaw-button>
            `
          : nothing}
      </div>
    `;
  }

  private _renderMcpAddForm() {
    const query = this.mcpCatalogQuery.trim().toLowerCase();
    const catalog = this.mcpCatalog
      .filter((entry) => !query || `${entry.name} ${entry.description} ${entry.package}`.toLowerCase().includes(query))
      .slice(0, 8);
    return html`
      <div class="add-form">
        <div class="add-form-title">Add MCP Server</div>
        <div class="form-group">
          <label class="form-label" for="mcp-catalog-search">Catalog Search</label>
          <input
            id="mcp-catalog-search"
            class="form-input"
            placeholder="filesystem, github, postgres"
            .value=${this.mcpCatalogQuery}
            @input=${(e: InputEvent) => { this.mcpCatalogQuery = (e.target as HTMLInputElement).value; }}
          />
        </div>
        <div class="mcp-list">
          ${catalog.map((entry) => html`
            <div class="mcp-item">
              <div class="mcp-info">
                <div class="mcp-name">${entry.name}</div>
                <div class="mcp-desc">${entry.description}</div>
                <div class="mcp-cmd">${entry.runtime} ${entry.package}</div>
                <div class="tag-row">
                  ${entry.permissions.slice(0, 4).map((permission) => html`<span class="tag">${permission}</span>`)}
                  ${entry.installed ? html`<span class="tag ok">installed</span>` : nothing}
                </div>
              </div>
              <crowclaw-button
                variant=${this.selectedMcpCatalog?.slug === entry.slug ? 'secondary' : 'ghost'}
                size="sm"
                aria-label="Select ${entry.name}"
                ?disabled=${entry.installed}
                @click=${() => this._selectMcpCatalog(entry)}
              >${this.selectedMcpCatalog?.slug === entry.slug ? 'Selected' : 'Use'}</crowclaw-button>
            </div>
          `)}
        </div>
        ${this.selectedMcpCatalog ? this._renderSelectedMcpCatalog(this.selectedMcpCatalog) : nothing}
        <details
          class="sub-card"
          ?open=${this.mcpAdvancedRaw}
          @toggle=${(e: Event) => { this.mcpAdvancedRaw = (e.target as HTMLDetailsElement).open; }}
        >
          <summary class="sec-h">Advanced raw command</summary>
          <div class="status-msg warn" role="status">Raw MCP commands can execute arbitrary packages. Prefer catalog entries when possible.</div>
          ${this.mcpAdvancedRaw ? html`
        <div class="row">
          <div class="form-group">
            <label class="form-label" for="mcp-form-name">Name</label>
            <input
              id="mcp-form-name"
              class="form-input"
              placeholder="my-server"
              .value=${this.mcpForm.name}
              @input=${(e: InputEvent) => {
                this.mcpForm = {
                  ...this.mcpForm,
                  name: (e.target as HTMLInputElement).value,
                };
              }}
            />
          </div>
          <div class="form-group">
            <label class="form-label" for="mcp-form-command">Command</label>
            <input
              id="mcp-form-command"
              class="form-input"
              placeholder="npx @modelcontextprotocol/server-x"
              .value=${this.mcpForm.command}
              @input=${(e: InputEvent) => {
                this.mcpForm = {
                  ...this.mcpForm,
                  command: (e.target as HTMLInputElement).value,
                };
              }}
            />
          </div>
        </div>
        <div class="row">
          <div class="form-group">
            <label class="form-label" for="mcp-form-args">Args (comma-separated)</label>
            <input
              id="mcp-form-args"
              class="form-input"
              placeholder="--port, 3000"
              .value=${this.mcpForm.args}
              @input=${(e: InputEvent) => {
                this.mcpForm = {
                  ...this.mcpForm,
                  args: (e.target as HTMLInputElement).value,
                };
              }}
            />
          </div>
          <div class="form-group">
            <label class="form-label" for="mcp-form-description">Description</label>
            <input
              id="mcp-form-description"
              class="form-input"
              placeholder="Optional description"
              .value=${this.mcpForm.description}
              @input=${(e: InputEvent) => {
                this.mcpForm = {
                  ...this.mcpForm,
                  description: (e.target as HTMLInputElement).value,
                };
              }}
            />
          </div>
        </div>
        <div class="form-group">
          <label class="form-label">Environment Variables</label>
          <div class="env-rows">
            ${this.mcpEnvVars.map(
              (ev, i) => html`
                <div class="env-row">
                  <input
                    class="form-input"
                    placeholder="KEY"
                    aria-label="Environment variable key"
                    .value=${ev.key}
                    @input=${(e: InputEvent) =>
                      this._updateEnvVar(i, 'key', (e.target as HTMLInputElement).value)}
                  />
                  <input
                    class="form-input"
                    placeholder="value"
                    aria-label="Environment variable value"
                    .value=${ev.value}
                    @input=${(e: InputEvent) =>
                      this._updateEnvVar(i, 'value', (e.target as HTMLInputElement).value)}
                  />
                  <crowclaw-button
                    variant="ghost"
                    size="sm"
                    aria-label="Remove environment variable"
                    @click=${() => this._removeEnvVar(i)}
                  >
                    <crowclaw-icon slot="icon" name="x" size="14"></crowclaw-icon>
                  </crowclaw-button>
                </div>
              `,
            )}
          </div>
          <crowclaw-button
            variant="ghost"
            size="sm"
            aria-label="Add environment variable"
            @click=${this._addEnvVar}
          >+ Add variable</crowclaw-button>
        </div>
        <div class="err-msg" role="alert" aria-live="polite">${this.mcpFormError}</div>
        <div class="form-actions">
          <crowclaw-button
            variant="secondary"
            size="sm"
            aria-label="Cancel adding MCP server"
            @click=${this._toggleMcpForm}
          >Cancel</crowclaw-button>
          <crowclaw-button
            variant="primary"
            size="sm"
            aria-label="Add MCP server"
            @click=${this._addMcpServer}
          >Add Server</crowclaw-button>
        </div>
          ` : nothing}
        </details>
        ${!this.mcpAdvancedRaw ? html`<div class="err-msg" role="alert" aria-live="polite">${this.mcpFormError}</div>` : nothing}
      </div>
    `;
  }

  private _renderSelectedMcpCatalog(entry: McpCatalogEntry) {
    const envEntries = Object.entries(entry.env ?? {});
    return html`
      <div class="sub-card">
        <div class="sec-h">${entry.name}</div>
        <div class="mcp-desc">${entry.description}</div>
        <div class="mcp-cmd">${entry.runtime} ${entry.package} ${entry.args.join(' ')}</div>
        <div class="tag-row">
          ${entry.permissions.map((permission) => html`<span class="tag">${permission}</span>`)}
        </div>
        ${envEntries.length > 0 ? html`
          <div class="env-rows" style="margin-top:var(--sp-3)">
            ${envEntries.map(([key, schema]) => html`
              <div class="form-group">
                <label class="form-label" for=${`mcp-env-${key}`}>${key}${schema.required ? ' *' : ''}</label>
                <input
                  id=${`mcp-env-${key}`}
                  class="form-input"
                  type=${schema.secret ? 'password' : 'text'}
                  placeholder=${schema.description}
                  .value=${this.mcpCatalogEnvValues[key] ?? ''}
                  @input=${(e: InputEvent) => this._updateMcpCatalogEnv(key, (e.target as HTMLInputElement).value)}
                />
              </div>
            `)}
          </div>
        ` : nothing}
        <div class="form-actions">
          <crowclaw-button
            variant="primary"
            size="sm"
            aria-label="Install ${entry.name}"
            ?loading=${this.installingMcpSlug === entry.slug}
            ?disabled=${this.installingMcpSlug === entry.slug}
            @click=${() => this._installMcpCatalog(entry)}
          >${this.installingMcpSlug === entry.slug ? 'Installing' : 'Install'}</crowclaw-button>
        </div>
      </div>
    `;
  }

  /* ---- Section: Plugins ---- */

  private _renderPlugins() {
    const installedNames = new Set(this.installedPlugins.map((plugin) => plugin.name));
    const query = this.pluginCatalogQuery.trim().toLowerCase();
    const catalog = this.pluginCatalog
      .filter((entry) => !query || `${entry.manifest.name} ${entry.manifest.description ?? ''}`.toLowerCase().includes(query))
      .slice(0, 12);
    return html`
      <div class="section-block">
        <div class="section-header">Plugins</div>
        <div class="sub-card">
          <div class="sec-h" style="margin-top:0">Installed</div>
          ${this.installedPlugins.length === 0
            ? html`<div class="status-msg" style="color:var(--text-muted)">No plugins installed.</div>`
            : html`
                <div class="mcp-list">
                  ${this.installedPlugins.map((plugin) => this._renderInstalledPluginItem(plugin))}
                </div>
              `}
        </div>
        <div class="sub-card">
          <div class="sec-h" style="margin-top:0">Browse Catalog</div>
          <div class="form-group">
            <label class="form-label" for="plugin-catalog-search">Search</label>
            <input
              id="plugin-catalog-search"
              class="form-input"
              placeholder="memory, policy, transform"
              .value=${this.pluginCatalogQuery}
              @input=${(e: InputEvent) => { this.pluginCatalogQuery = (e.target as HTMLInputElement).value; }}
            />
          </div>
          ${catalog.length === 0
            ? html`<div class="status-msg" style="color:var(--text-muted)">${this.pluginCatalog.length === 0 ? 'No catalog entries available.' : 'No matches.'}</div>`
            : html`
                <div class="mcp-list">
                  ${catalog.map((entry) => this._renderCatalogPluginItem(entry, installedNames))}
                </div>
              `}
        </div>
      </div>
      ${this._renderPluginInstallModal()}
      ${this._renderPluginConfigureModal()}
      ${this._renderPluginUninstallModal()}
    `;
  }

  private _renderInstalledPluginItem(plugin: InstalledPlugin) {
    /* The runtime registers plugins on install and unregisters on uninstall.
     * It has no enable/disable toggle today, so any plugin returned by
     * `GET /api/plugins` is by definition `active`. We surface an explicit
     * status pill so the AC's "active / disabled" requirement is met and to
     * leave a hook for a future toggle without further UI churn. */
    const status: 'active' | 'disabled' = 'active';
    return html`
      <div class="mcp-item">
        <div class="mcp-info">
          <div class="mcp-name">
            ${plugin.manifest.name}
            ${plugin.manifest.version
              ? html`<span class="tag" style="margin-left:var(--sp-2)">v${plugin.manifest.version}</span>`
              : nothing}
            <span class="tag ${status === 'active' ? 'ok' : 'wn'}" style="margin-left:var(--sp-2)">${status}</span>
          </div>
          <div class="mcp-desc">${plugin.manifest.description ?? 'Runtime plugin'}</div>
          <div class="tag-row">
            ${(plugin.manifest.hooks ?? []).map((hook) => html`<span class="tag">${hook}</span>`)}
            ${(plugin.manifest.permissions?.tools ?? []).map((tool) => html`<span class="tag">tool:${tool}</span>`)}
            ${plugin.manifest.permissions?.memory
              ? html`<span class="tag">memory:${plugin.manifest.permissions.memory}</span>`
              : nothing}
            ${plugin.manifest.permissions?.network ? html`<span class="tag">network</span>` : nothing}
          </div>
        </div>
        <crowclaw-button
          variant="ghost"
          size="sm"
          aria-label="Configure ${plugin.name}"
          ?loading=${this.configuringPlugin === plugin.name}
          ?disabled=${this.configuringPlugin === plugin.name}
          @click=${() => this._openConfigurePluginModal(plugin)}
        >Configure</crowclaw-button>
        <crowclaw-button
          variant="danger"
          size="sm"
          aria-label="Uninstall ${plugin.name}"
          @click=${() => this._openUninstallPluginModal(plugin)}
        >Uninstall</crowclaw-button>
      </div>
    `;
  }

  private _renderCatalogPluginItem(entry: PluginCatalogEntry, installedNames: Set<string>) {
    const installed = Boolean(entry.installed || installedNames.has(entry.manifest.name));
    return html`
      <div class="mcp-item">
        <div class="mcp-info">
          <div class="mcp-name">
            ${entry.manifest.name}
            ${entry.manifest.version
              ? html`<span class="tag" style="margin-left:var(--sp-2)">v${entry.manifest.version}</span>`
              : nothing}
            <span class="tag ${entry.source === 'community' ? 'ac' : ''}" style="margin-left:var(--sp-2)">${entry.source}</span>
          </div>
          <div class="mcp-desc">${entry.manifest.description ?? ''}</div>
          <div class="tag-row">
            ${(entry.manifest.hooks ?? []).map((hook) => html`<span class="tag">${hook}</span>`)}
            <span class="tag">${this._pluginPermissionSummary(entry.manifest)}</span>
            ${installed ? html`<span class="tag ok">installed</span>` : nothing}
          </div>
        </div>
        <crowclaw-button
          variant="primary"
          size="sm"
          aria-label="Install ${entry.manifest.name}"
          ?loading=${this.installingPluginSlug === entry.slug}
          ?disabled=${installed || this.installingPluginSlug === entry.slug}
          @click=${() => this._openInstallPluginModal(entry)}
        >${installed ? 'Installed' : (this.installingPluginSlug === entry.slug ? 'Installing' : 'Install')}</crowclaw-button>
      </div>
    `;
  }

  /* #189 — Permission-review modal. Mirrors the MCP install flow's
   * "selectedMcpCatalog -> permissions card -> Confirm" UX, except plugins
   * don't have env vars so the modal only renders manifest metadata + the
   * declared `permissions` block + `hooks`. */
  private _renderPluginInstallModal() {
    const entry = this.selectedPluginToInstall;
    if (!entry) return nothing;
    const installing = this.installingPluginSlug === entry.slug;
    return html`
      <crowclaw-modal
        ?open=${true}
        title="Install ${entry.manifest.name}"
        size="md"
        @close=${this._closeInstallPluginModal}
      >
        <div>
          <div class="mcp-desc" style="margin-bottom:var(--sp-3)">
            ${entry.manifest.description ?? 'Runtime plugin'}
          </div>
          ${entry.manifest.author
            ? html`<div class="form-hint" style="margin-bottom:var(--sp-2)">Author: ${entry.manifest.author}</div>`
            : nothing}
          ${entry.manifest.version
            ? html`<div class="form-hint" style="margin-bottom:var(--sp-2)">Version: v${entry.manifest.version}</div>`
            : nothing}
          ${entry.manifest.repo
            ? html`<div class="form-hint" style="margin-bottom:var(--sp-3)">Repo: <a href=${entry.manifest.repo} target="_blank" rel="noopener">${entry.manifest.repo}</a></div>`
            : nothing}
          <div class="sec-h">Requested permissions</div>
          <div class="tag-row" style="margin-bottom:var(--sp-3)">
            ${(entry.manifest.hooks ?? []).map((hook) => html`<span class="tag">hook:${hook}</span>`)}
            ${(entry.manifest.permissions?.tools ?? []).map((tool) => html`<span class="tag">tool:${tool}</span>`)}
            ${entry.manifest.permissions?.memory
              ? html`<span class="tag">memory:${entry.manifest.permissions.memory}</span>`
              : nothing}
            ${entry.manifest.permissions?.network ? html`<span class="tag wn">network</span>` : nothing}
            ${(entry.manifest.hooks?.length ?? 0) === 0
              && (entry.manifest.permissions?.tools?.length ?? 0) === 0
              && !entry.manifest.permissions?.memory
              && !entry.manifest.permissions?.network
              ? html`<span class="tag">no declared permissions</span>`
              : nothing}
          </div>
          <div class="form-hint">
            Installing this plugin grants the runtime the listed capabilities for every session.
          </div>
        </div>
        <div slot="footer" style="display:flex;gap:var(--sp-2);justify-content:flex-end">
          <crowclaw-button
            variant="secondary"
            size="sm"
            aria-label="Cancel install"
            ?disabled=${installing}
            @click=${this._closeInstallPluginModal}
          >Cancel</crowclaw-button>
          <crowclaw-button
            variant="primary"
            size="sm"
            aria-label="Confirm install ${entry.manifest.name}"
            ?loading=${installing}
            ?disabled=${installing}
            @click=${this._confirmInstallPlugin}
          >${installing ? 'Installing' : 'Confirm install'}</crowclaw-button>
        </div>
      </crowclaw-modal>
    `;
  }

  /* #189 — Configure modal. Renders a typed form when the manifest exposes a
   * supported `defaultConfigSchema`; otherwise falls back to a JSON textarea so
   * arbitrary manifest shapes still work. */
  private _renderPluginConfigureModal() {
    const plugin = this.pluginToConfigure;
    if (!plugin) return nothing;
    const schema = plugin.manifest.defaultConfigSchema;
    const useForm = this._isFormSchema(schema);
    const submitting = this.configuringPlugin === plugin.name;
    return html`
      <crowclaw-modal
        ?open=${true}
        title="Configure ${plugin.manifest.name}"
        size="md"
        @close=${this._closeConfigurePluginModal}
      >
        <div>
          ${plugin.manifest.description
            ? html`<div class="mcp-desc" style="margin-bottom:var(--sp-3)">${plugin.manifest.description}</div>`
            : nothing}
          ${useForm && schema
            ? this._renderPluginConfigForm(schema)
            : html`
                <div class="form-group">
                  <label class="form-label" for="plugin-config-json">Config JSON</label>
                  <textarea
                    id="plugin-config-json"
                    class="form-input"
                    rows="10"
                    spellcheck="false"
                    .value=${this.pluginConfigJson}
                    @input=${(e: InputEvent) => { this.pluginConfigJson = (e.target as HTMLTextAreaElement).value; }}
                  ></textarea>
                  <div class="form-hint">This plugin does not declare a config schema, so config is edited as raw JSON.</div>
                </div>
              `}
          ${this.pluginConfigError
            ? html`<div class="err-msg" role="alert" aria-live="polite" style="color:var(--error)">${this.pluginConfigError}</div>`
            : nothing}
        </div>
        <div slot="footer" style="display:flex;gap:var(--sp-2);justify-content:flex-end">
          <crowclaw-button
            variant="secondary"
            size="sm"
            aria-label="Cancel configure"
            ?disabled=${submitting}
            @click=${this._closeConfigurePluginModal}
          >Cancel</crowclaw-button>
          <crowclaw-button
            variant="primary"
            size="sm"
            aria-label="Save configuration for ${plugin.manifest.name}"
            ?loading=${submitting}
            ?disabled=${submitting}
            @click=${this._confirmConfigurePlugin}
          >${submitting ? 'Saving' : 'Save'}</crowclaw-button>
        </div>
      </crowclaw-modal>
    `;
  }

  private _renderPluginConfigForm(schema: PluginConfigSchema) {
    const required = new Set(schema.required ?? []);
    const entries = Object.entries(schema.properties ?? {});
    return html`
      ${entries.map(([key, prop]) => {
        const inputId = `plugin-config-${key}`;
        const value = this.pluginConfigForm[key];
        const isRequired = required.has(key);
        if (prop.type === 'boolean') {
          return html`
            <div class="form-group">
              <label class="form-label" for=${inputId}>${key}${isRequired ? ' *' : ''}</label>
              <label style="display:flex;gap:var(--sp-2);align-items:center;cursor:pointer">
                <input
                  id=${inputId}
                  type="checkbox"
                  .checked=${Boolean(value)}
                  @change=${(e: Event) => {
                    this.pluginConfigForm = {
                      ...this.pluginConfigForm,
                      [key]: (e.target as HTMLInputElement).checked,
                    };
                  }}
                />
                <span class="form-hint">${prop.description ?? ''}</span>
              </label>
            </div>
          `;
        }
        if (prop.enum && prop.enum.length > 0) {
          const stringValue = typeof value === 'string' ? value : '';
          return html`
            <div class="form-group">
              <label class="form-label" for=${inputId}>${key}${isRequired ? ' *' : ''}</label>
              <select
                id=${inputId}
                class="form-input"
                .value=${stringValue}
                @change=${(e: Event) => {
                  this.pluginConfigForm = {
                    ...this.pluginConfigForm,
                    [key]: (e.target as HTMLSelectElement).value,
                  };
                }}
              >
                ${(prop.enum ?? []).map((option) => html`<option value=${String(option)}>${String(option)}</option>`)}
              </select>
              ${prop.description ? html`<div class="form-hint">${prop.description}</div>` : nothing}
            </div>
          `;
        }
        const stringValue = typeof value === 'string' ? value : '';
        const placeholder = prop.type === 'array'
          ? 'comma-separated values'
          : (prop.type === 'number' || prop.type === 'integer')
            ? 'number'
            : (prop.description ?? '');
        return html`
          <div class="form-group">
            <label class="form-label" for=${inputId}>${key}${isRequired ? ' *' : ''}</label>
            <input
              id=${inputId}
              class="form-input"
              type=${prop.type === 'number' || prop.type === 'integer' ? 'number' : 'text'}
              placeholder=${placeholder}
              .value=${stringValue}
              @input=${(e: InputEvent) => {
                this.pluginConfigForm = {
                  ...this.pluginConfigForm,
                  [key]: (e.target as HTMLInputElement).value,
                };
              }}
            />
            ${prop.description ? html`<div class="form-hint">${prop.description}</div>` : nothing}
          </div>
        `;
      })}
    `;
  }

  /* #189 — Uninstall confirmation modal. Replaces `window.confirm` so the
   * danger button stays in-app and can show what's being removed. */
  private _renderPluginUninstallModal() {
    const plugin = this.pluginToUninstall;
    if (!plugin) return nothing;
    return html`
      <crowclaw-modal
        ?open=${true}
        title="Uninstall ${plugin.manifest.name}"
        size="sm"
        @close=${this._closeUninstallPluginModal}
      >
        <div>
          <p style="margin:0 0 var(--sp-3) 0">
            Remove <strong>${plugin.manifest.name}</strong>${plugin.manifest.version ? html` (v${plugin.manifest.version})` : nothing} from the runtime?
          </p>
          ${plugin.manifest.description
            ? html`<div class="mcp-desc">${plugin.manifest.description}</div>`
            : nothing}
          <div class="form-hint" style="margin-top:var(--sp-3)">
            Hooks the plugin registered will no longer fire after uninstall. The plugin can be reinstalled from the catalog at any time.
          </div>
        </div>
        <div slot="footer" style="display:flex;gap:var(--sp-2);justify-content:flex-end">
          <crowclaw-button
            variant="secondary"
            size="sm"
            aria-label="Cancel uninstall"
            @click=${this._closeUninstallPluginModal}
          >Cancel</crowclaw-button>
          <crowclaw-button
            variant="danger"
            size="sm"
            aria-label="Confirm uninstall ${plugin.manifest.name}"
            @click=${this._confirmUninstallPlugin}
          >Uninstall</crowclaw-button>
        </div>
      </crowclaw-modal>
    `;
  }

  /* ---- Section 4: Gateway Platforms ---- */

  private _renderPlatforms() {
    const totalPending = this.pairings.filter(
      (p) => new Date(p.expiresAt).getTime() > Date.now(),
    ).length;
    return html`
      <div class="section-block">
        <div class="section-header">
          Platforms
          ${totalPending > 0
            ? html`<span class="badge" title="${totalPending} pending pairings">${totalPending}</span>`
            : nothing}
        </div>
        ${this.platforms.length === 0
          ? html`
              <crowclaw-empty
                icon="pairing"
                title="No paired platforms"
                description="Pair Telegram, Slack, or Discord to chat with your agent from anywhere. The setup wizard walks you through bot creation, token validation, and webhook configuration in 4 steps."
              ></crowclaw-empty>
              <div class="platform-actions" style="justify-content:center;margin-top:var(--sp-3)">
                <crowclaw-button
                  variant="primary"
                  size="sm"
                  aria-label="Open Telegram setup wizard"
                  @click=${() => this._openWizard('telegram')}
                >Connect Telegram</crowclaw-button>
                <crowclaw-button
                  variant="primary"
                  size="sm"
                  aria-label="Open Slack setup wizard"
                  @click=${() => this._openWizard('slack')}
                >Connect Slack</crowclaw-button>
                <crowclaw-button
                  variant="primary"
                  size="sm"
                  aria-label="Open Discord setup wizard"
                  @click=${() => this._openWizard('discord')}
                >Connect Discord</crowclaw-button>
              </div>
            `
          : html`
              <div class="platform-grid">
                ${this.platforms.map((p) => this._renderPlatformCard(p))}
              </div>
            `}
      </div>
    `;
  }

  /** v0.8.4 #200 — only Telegram/Slack/Discord get the wizard. Other gateway
   * platforms (whatsapp/matrix/sms/email) keep the legacy expand-panel flow. */
  private _isWizardPlatform(name: string): boolean {
    return name === 'telegram' || name === 'slack' || name === 'discord';
  }

  private _renderPlatformCard(platform: GatewayPlatform) {
    const modeStatus = platform.outboundMode === 'runtime-route' ? 'live'
      : platform.outboundMode === 'not-exposed' ? 'disc'
      : 'sim';
    const isExpanded = this.expandedPlatform === platform.name;
    const isProbing = this.probingPlatform === platform.name;
    const probe = platform.probeResult;
    const pendingPairings = this._pendingPairingsForPlatform(platform.name);
    const showPairingsPanel = this.showPairings[platform.name] ?? false;
    const hasPairingPolicy = platform.policy?.dmPolicy === 'pairing';

    return html`
      <div class="platform-card">
        <!-- Header row: status + name + toggle -->
        <div class="platform-card-header">
          <div class="platform-info">
            <crowclaw-status-dot
              status=${this._statusDotKind(modeStatus)}
              aria-live="polite"
            ></crowclaw-status-dot>
            <span class="platform-name">${platform.name}</span>
            ${hasPairingPolicy && pendingPairings.length > 0
              ? html`<span class="badge" title="${pendingPairings.length} pending pairings">${pendingPairings.length}</span>`
              : nothing}
          </div>
          <crowclaw-toggle
            .checked=${platform.enabled}
            aria-label="Toggle ${platform.name}"
            @change=${() => this._togglePlatform(platform)}
          ></crowclaw-toggle>
        </div>

        <!-- Probe result -->
        ${probe
          ? html`
              <div class="platform-probe-info">
                ${probe.ok
                  ? html`
                      ${probe.botUsername ? html`<span>Bot: @${probe.botUsername}</span>` : nothing}
                      ${probe.webhookUrl ? html`<span>Webhook: ${probe.webhookActive ? 'active' : 'inactive'}</span>` : nothing}
                    `
                  : html`<span class="probe-error">Probe failed: ${probe.error ?? 'unknown'}</span>`}
              </div>
            `
          : nothing}

        <!-- Policy display -->
        ${platform.policy
          ? html`
              <div class="platform-card-body">
                DM: ${platform.policy.dmPolicy} / Group: ${platform.policy.groupPolicy}
                ${platform.policy.requireMention ? ' / mention required' : ''}
              </div>
            `
          : nothing}

        <!-- Actions -->
        <div class="platform-actions">
          <crowclaw-button
            variant="ghost"
            size="sm"
            aria-label="Probe ${platform.name} connectivity"
            ?loading=${isProbing}
            ?disabled=${isProbing}
            @click=${() => this._probePlatform(platform)}
          >${isProbing ? 'Probing' : 'Probe'}</crowclaw-button>
          ${this._isWizardPlatform(platform.name)
            ? html`
                <crowclaw-button
                  variant="primary"
                  size="sm"
                  aria-label="Open ${platform.name} setup wizard"
                  @click=${() => this._openWizard(platform.name as WizardPlatform)}
                >Setup Wizard</crowclaw-button>
              `
            : nothing}
          <crowclaw-button
            variant=${isExpanded ? 'primary' : 'ghost'}
            size="sm"
            aria-label="${isExpanded ? 'Close' : 'Configure'} ${platform.name}"
            @click=${() => this._togglePlatformExpand(platform)}
          >${isExpanded ? 'Close' : 'Configure'}</crowclaw-button>
          ${hasPairingPolicy && pendingPairings.length > 0
            ? html`
                <crowclaw-button
                  variant="ghost"
                  size="sm"
                  aria-label="Show pending pairings for ${platform.name}"
                  @click=${() => this._togglePairingView(platform.name)}
                >Pairings (${pendingPairings.length})</crowclaw-button>
              `
            : nothing}
        </div>

        <!-- Pairing list -->
        ${showPairingsPanel && pendingPairings.length > 0
          ? html`
              <div class="platform-expand-panel">
                <div class="pairing-list">
                  ${pendingPairings.map((p) => this._renderPairingItem(p))}
                </div>
              </div>
            `
          : nothing}

        <!-- Config expand panel -->
        ${isExpanded ? this._renderPlatformConfigPanel(platform) : nothing}
      </div>
    `;
  }

  private _renderPairingItem(pairing: PairingEntry) {
    const isApproving = this.approvingPairing === pairing.code;
    const expiresIn = Math.max(0, new Date(pairing.expiresAt).getTime() - Date.now());
    const expiresMinutes = Math.ceil(expiresIn / 60000);
    return html`
      <div class="pairing-item">
        <span class="pairing-code">${pairing.code}</span>
        <span class="pairing-meta">${pairing.senderId} / ${pairing.channelId}</span>
        <span class="pairing-expires">${expiresMinutes}m left</span>
        <crowclaw-button
          variant="primary"
          size="sm"
          aria-label="Approve pairing ${pairing.code}"
          ?loading=${isApproving}
          ?disabled=${isApproving}
          @click=${() => this._approvePairing(pairing.code)}
        >${isApproving ? 'Approving' : 'Approve'}</crowclaw-button>
        <crowclaw-button
          variant="ghost"
          size="sm"
          aria-label="Reject pairing ${pairing.code}"
          ?loading=${this.rejectingPairing === pairing.code}
          ?disabled=${this.rejectingPairing === pairing.code}
          @click=${() => this._rejectPairing(pairing.code)}
        >${this.rejectingPairing === pairing.code ? 'Rejecting' : 'Reject'}</crowclaw-button>
      </div>
    `;
  }

  private _renderGatewaySecurity() {
    const allowlisted = this.platforms.flatMap((platform) => {
      const cfg = (platform as GatewayPlatform & { allowlist?: string[] });
      return (cfg.allowlist ?? []).map((senderId) => ({ platform: platform.name, senderId }));
    });
    return html`
      <div class="section-block">
        <div class="section-header">Gateway Security</div>
        <div class="platform-grid">
          ${this.platforms.map((platform) => html`
            <div class="platform-card">
              <div class="platform-card-header">
                <span class="platform-name">${platform.name}</span>
                <span class="tag">${platform.configured ? 'configured' : 'not configured'}</span>
              </div>
              <div class="platform-card-body">Current secret: ${platform.configured ? '••••••••' : 'not set'}</div>
              <div class="platform-actions">
                <crowclaw-button
                  variant="secondary"
                  size="sm"
                  aria-label="Rotate webhook secret for ${platform.name}"
                  @click=${() => this._rotateWebhookSecret(platform.name)}
                >Rotate Secret</crowclaw-button>
              </div>
            </div>
          `)}
        </div>
        ${this.rotatedSecret
          ? html`
              <div class="status-msg ok" role="status" aria-live="polite">
                New ${this.rotatedSecret.platform} secret: <code>${this.rotatedSecret.secret}</code>
                ${this.rotatedSecret.graceUntil ? html` · old secret valid until ${new Date(this.rotatedSecret.graceUntil).toLocaleTimeString()}` : nothing}
              </div>
            `
          : nothing}
        ${allowlisted.length > 0
          ? html`
              <div class="sec-h">Approved Pairings</div>
              <div class="mcp-list">
                ${allowlisted.map((entry) => html`
                  <div class="mcp-item">
                    <span class="tag">${entry.platform}</span>
                    <span class="mcp-name">${entry.senderId}</span>
                    <crowclaw-button
                      variant="danger"
                      size="sm"
                      aria-label="Revoke pairing for ${entry.senderId}"
                      @click=${() => this._revokePairing(entry.platform, entry.senderId)}
                    >Revoke</crowclaw-button>
                  </div>
                `)}
              </div>
            `
          : nothing}
      </div>
    `;
  }

  private _renderGatewayActivity() {
    return html`
      <div class="section-block">
        <div class="section-header">Gateway Activity</div>
        ${this.gatewayActivity.length === 0
          ? html`<div class="status-msg" style="color:var(--text-muted)">No gateway activity recorded yet.</div>`
          : html`
              <div class="sub-card" style="overflow-x:auto">
                <table class="data-table">
                  <thead>
                    <tr><th>Time</th><th>Type</th><th>Platform</th><th>Subject</th><th>Status</th></tr>
                  </thead>
                  <tbody>
                    ${this.gatewayActivity.slice(0, 50).map((entry) => html`
                      <tr>
                        <td>${new Date(entry.timestamp).toLocaleTimeString()}</td>
                        <td>${entry.action ?? entry.type}</td>
                        <td>${entry.platform}</td>
                        <td>${entry.userId ?? entry.channelId ?? '--'}</td>
                        <td>${entry.error ?? (entry.ok === false ? 'failed' : 'ok')}</td>
                      </tr>
                    `)}
                  </tbody>
                </table>
              </div>
            `}
      </div>
    `;
  }

  private _renderPlatformConfigPanel(platform: GatewayPlatform) {
    const tokenId = `platform-${platform.name}-token`;
    const webhookId = `platform-${platform.name}-webhook`;
    const dmPolicyId = `platform-${platform.name}-dm-policy`;
    const groupPolicyId = `platform-${platform.name}-group-policy`;
    return html`
      <div class="platform-expand-panel">
        <div class="sub-card" style="margin-bottom:var(--sp-3)">
          <div class="sec-h" style="margin-top:0">Setup Wizard</div>
          <ol style="margin-left:var(--sp-4);color:var(--text-muted);font-size:var(--text-xs);line-height:1.7">
            <li>Open the ${platform.name} developer portal and create a bot/app.</li>
            <li>Paste the bot token or webhook URL below, then save.</li>
            <li>Use Probe to validate the credentials server-side.</li>
            <li>For Telegram, set the webhook in Remote Access after saving the token.</li>
          </ol>
        </div>
        <!-- Token / webhook config -->
        <div class="form-group">
          <label class="form-label" for=${tokenId}>Token</label>
          <input
            id=${tokenId}
            class="form-input"
            type="password"
            placeholder="Bot token or API key"
            aria-label="Token for ${platform.name}"
            .value=${this.platformConfigForm['token'] ?? ''}
            @input=${(e: InputEvent) => {
              this.platformConfigForm = {
                ...this.platformConfigForm,
                token: (e.target as HTMLInputElement).value,
              };
            }}
          />
        </div>
        <div class="form-group">
          <label class="form-label" for=${webhookId}>Webhook URL</label>
          <input
            id=${webhookId}
            class="form-input"
            placeholder="https://..."
            aria-label="Webhook URL for ${platform.name}"
            .value=${this.platformConfigForm['webhookUrl'] ?? ''}
            @input=${(e: InputEvent) => {
              this.platformConfigForm = {
                ...this.platformConfigForm,
                webhookUrl: (e.target as HTMLInputElement).value,
              };
            }}
          />
        </div>

        <!-- Policy settings -->
        <div class="form-group">
          <label class="form-label">Policy</label>
          <div class="policy-row">
            <label for=${dmPolicyId}>DM Policy</label>
            <select
              id=${dmPolicyId}
              aria-label="DM policy for ${platform.name}"
              .value=${this.platformPolicyForm.dmPolicy}
              @change=${(e: Event) => {
                this.platformPolicyForm = {
                  ...this.platformPolicyForm,
                  dmPolicy: (e.target as HTMLSelectElement).value as DmPolicyMode,
                };
              }}
            >
              <option value="pairing">Pairing</option>
              <option value="allowlist">Allowlist</option>
              <option value="open">Open</option>
              <option value="disabled">Disabled</option>
            </select>
          </div>
          <div class="policy-row">
            <label for=${groupPolicyId}>Group Policy</label>
            <select
              id=${groupPolicyId}
              aria-label="Group policy for ${platform.name}"
              .value=${this.platformPolicyForm.groupPolicy}
              @change=${(e: Event) => {
                this.platformPolicyForm = {
                  ...this.platformPolicyForm,
                  groupPolicy: (e.target as HTMLSelectElement).value as GroupPolicyMode,
                };
              }}
            >
              <option value="allowlist">Allowlist</option>
              <option value="open">Open</option>
              <option value="disabled">Disabled</option>
            </select>
          </div>
          <div class="policy-row">
            <label>Require Mention</label>
            <crowclaw-toggle
              .checked=${this.platformPolicyForm.requireMention}
              aria-label="Require mention for ${platform.name}"
              @change=${() => {
                this.platformPolicyForm = {
                  ...this.platformPolicyForm,
                  requireMention: !this.platformPolicyForm.requireMention,
                };
              }}
            ></crowclaw-toggle>
          </div>
        </div>

        <div class="form-actions">
          <crowclaw-button
            variant="secondary"
            size="sm"
            aria-label="Save policy for ${platform.name}"
            @click=${() => this._savePlatformPolicy(platform)}
          >Save Policy</crowclaw-button>
          <crowclaw-button
            variant="primary"
            size="sm"
            aria-label="Save config for ${platform.name}"
            @click=${() => this._savePlatformConfig(platform)}
          >Save Config</crowclaw-button>
        </div>
      </div>
    `;
  }

  /* ---- Section 5: Channels ---- */

  private _renderChannels() {
    return html`
      <div class="section-block">
        <div class="section-header">Channels</div>
        ${this.channels.length === 0
          ? html`
              <crowclaw-empty
                icon="chat"
                title="No active channels"
                description="Channels appear once a paired platform receives its first message."
              ></crowclaw-empty>
            `
          : html`
              <div class="channel-grid">
                ${this.channels.map((c) => this._renderChannelCard(c))}
              </div>
            `}
      </div>
    `;
  }

  private _renderChannelCard(channel: GatewayChannel) {
    const lastMsg = channel.lastMessageAt
      ? new Date(channel.lastMessageAt).toLocaleString()
      : '--';
    return html`
      <div class="channel-card">
        <div class="channel-card-header">
          <span class="channel-platform">${channel.platform}</span>
          <span class="channel-id" title="${channel.channelId}">${channel.channelId}</span>
          ${channel.muted
            ? html`<span class="tag wn">muted</span>`
            : nothing}
        </div>
        <div class="channel-stats">
          <span>Messages: ${channel.messageCount ?? 0}</span>
          <span>Last: ${lastMsg}</span>
        </div>
        <div class="channel-actions">
          <crowclaw-toggle
            .checked=${!channel.muted}
            aria-label="${channel.muted ? 'Unmute' : 'Mute'} channel ${channel.channelId}"
            @change=${() => this._toggleChannelMute(channel)}
          ></crowclaw-toggle>
        </div>
      </div>
    `;
  }

  /* ---- Section 6: Remote Access ---- */

  private _renderRemoteAccess() {
    const origin = typeof location !== 'undefined' ? location.origin : '';
    const hasTelegram = this.platforms.some((p) => p.name === 'telegram');
    const webhookInfo = this.telegramWebhookInfo;

    return html`
      <div class="section-block">
        <div class="section-header">Remote Access</div>
        <div class="remote-grid">
          <!-- Server URL -->
          <div class="remote-row">
            <span class="label">Server URL</span>
            <span class="value">${origin}</span>
            <crowclaw-button
              variant="ghost"
              size="sm"
              aria-label="Copy server URL"
              @click=${() => this._copyToClipboard(origin)}
            >
              <crowclaw-icon slot="icon" name="copy" size="14"></crowclaw-icon>
              Copy
            </crowclaw-button>
          </div>

          <!-- Public URL override -->
          <div class="remote-row">
            <label class="label" for="public-url-override">Public URL</label>
            <input
              id="public-url-override"
              class="form-input remote-flex"
              placeholder="https://your-public-domain.com (for webhook callbacks)"
              aria-label="Public URL override"
              .value=${this.publicUrlOverride}
              @input=${(e: InputEvent) => {
                this.publicUrlOverride = (e.target as HTMLInputElement).value;
              }}
            />
          </div>

          <!-- Gateway URL -->
          <div class="remote-row">
            <span class="label">Gateway URL</span>
            <span class="value">${this.publicUrlOverride || origin}/api/gateway</span>
            <crowclaw-button
              variant="ghost"
              size="sm"
              aria-label="Copy gateway URL"
              @click=${() => this._copyToClipboard(`${this.publicUrlOverride || origin}/api/gateway`)}
            >
              <crowclaw-icon slot="icon" name="copy" size="14"></crowclaw-icon>
              Copy
            </crowclaw-button>
          </div>

          <!-- Telegram webhook management -->
          ${hasTelegram
            ? html`
                <div class="remote-row column">
                  <div class="webhook-row-head">
                    <span class="label">Telegram Webhook</span>
                    ${webhookInfo?.url
                      ? html`<span class="tag ok">active</span>`
                      : html`<span class="tag">not set</span>`}
                  </div>

                  ${webhookInfo?.url
                    ? html`
                        <div class="webhook-info">
                          <div>URL: <span class="webhook-url">${webhookInfo.url}</span></div>
                          ${webhookInfo.pending_update_count != null
                            ? html`<div>Pending updates: ${webhookInfo.pending_update_count}</div>`
                            : nothing}
                          ${webhookInfo.last_error_message
                            ? html`<div class="webhook-error">Last error: ${webhookInfo.last_error_message}</div>`
                            : nothing}
                        </div>
                      `
                    : nothing}

                  <div class="webhook-actions">
                    <input
                      class="form-input"
                      placeholder="${this.publicUrlOverride || origin}/api/gateway/telegram/webhook"
                      aria-label="Webhook URL for Telegram"
                      .value=${this.webhookUrlInput}
                      @input=${(e: InputEvent) => {
                        this.webhookUrlInput = (e.target as HTMLInputElement).value;
                      }}
                    />
                    <crowclaw-button
                      variant="primary"
                      size="sm"
                      aria-label="Set Telegram webhook"
                      ?loading=${this.settingWebhook}
                      ?disabled=${this.settingWebhook}
                      @click=${() => {
                        if (!this.webhookUrlInput.trim()) {
                          this.webhookUrlInput = `${this.publicUrlOverride || origin}/api/gateway/telegram/webhook`;
                        }
                        this._setTelegramWebhook();
                      }}
                    >${this.settingWebhook ? 'Setting' : 'Set Webhook'}</crowclaw-button>
                    ${webhookInfo?.url
                      ? html`
                          <crowclaw-button
                            variant="danger"
                            size="sm"
                            aria-label="Delete Telegram webhook"
                            ?loading=${this.deletingWebhook}
                            ?disabled=${this.deletingWebhook}
                            @click=${() => {
                              if (this.showWebhookDeleteConfirm) {
                                this._deleteTelegramWebhook();
                              } else {
                                this.showWebhookDeleteConfirm = true;
                              }
                            }}
                          >${this.deletingWebhook
                              ? 'Deleting'
                              : this.showWebhookDeleteConfirm
                                ? 'Confirm Delete'
                                : 'Delete Webhook'}</crowclaw-button>
                        `
                      : nothing}
                  </div>
                  ${this.showWebhookDeleteConfirm && !this.deletingWebhook
                    ? html`<div class="confirm-msg" role="alert" aria-live="polite">Click "Confirm Delete" to remove the webhook</div>`
                    : nothing}
                </div>
              `
            : nothing}
        </div>
      </div>
    `;
  }

  /* ---- Section 7: Tools Browser ---- */

  private _renderTools() {
    return html`
      <div class="section-block">
        <div class="section-header">Tools</div>
        <input
          class="srch"
          placeholder="Search tools by name or description..."
          aria-label="Search tools"
          .value=${this.toolSearch}
          @input=${(e: InputEvent) => {
            this.toolSearch = (e.target as HTMLInputElement).value;
          }}
        />
        ${this._filteredTools.length === 0
          ? html`
              <crowclaw-empty
                icon="skills"
                title=${this.toolSearch ? 'No tools match your search' : 'No tools registered'}
                description=${this.toolSearch
                  ? 'Try a different keyword, or clear the search to see every available tool.'
                  : 'Connect an MCP server or enable a runtime plugin to register tools the agent can call.'}
              ></crowclaw-empty>
            `
          : html`
              ${[...this._groupedTools.entries()].map(
                ([ns, tools]) => html`
                  <div class="tool-ns-group">
                    <div class="tool-ns-label">${ns}</div>
                    <div class="tool-list">
                      ${tools.map((t) => this._renderToolItem(t))}
                    </div>
                  </div>
                `,
              )}
            `}
      </div>
    `;
  }

  private _renderToolItem(tool: ToolInfo) {
    const isToggling = this.togglingTool === tool.name;
    return html`
      <div class="tool-item">
        <span class="tool-name">${tool.name}</span>
        <span class="tool-desc">${tool.description}</span>
        <div class="tool-meta">
          ${tool.runtime
            ? html`<span class="tool-runtime">${tool.runtime}</span>`
            : nothing}
          ${tool.dangerLevel
            ? html`<span class="danger-badge ${tool.dangerLevel}">${tool.dangerLevel}</span>`
            : nothing}
          <crowclaw-toggle
            .checked=${!tool.disabled}
            .disabled=${isToggling}
            aria-label="${tool.disabled ? 'Enable' : 'Disable'} tool ${tool.name}"
            @change=${() => this._toggleTool(tool)}
          ></crowclaw-toggle>
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    'crowclaw-connect-view': ConnectView;
  }
}
