// KAI-130 QChat port: Settings › Harness Configs › QChat agent, Focus Queue's qchatSection
// (QueueSettingsView.swift). The agent, model, and effort are the same qchat.* keys the menus
// above every chat write; auto-clear erases a QChat tab idle for the chosen time (kairosd's
// qchat service applies it; task chats are never cleared automatically).
//
// KAI-154 (the maintainer, 2026-12-06): QChat has two modes with their own models. The Orchestrator (QChat's
// first tab and every task chat) has qchat.orchestrator.* keys: provider, model, effort, Watch agents,
// Quiet, and its theme color. The App assistant keeps the qchat.* keys and auto-clear.
// KAI-165 (the maintainer, 2026-12-07): the Orchestrator also has its own permission mode, bypass by default.
import { useEffect, useRef } from "react";
import {
  AUTO_CLEAR_RANGES, AUTO_CLEAR_UNIT_LABELS, AUTO_CLEAR_UNITS, autoClear, autoClearFromMinutes, autoClearMinutes, autoClearSummary,
  isQChatColor, isQChatProvider, qchatModelDefaults, QCHAT_ORCHESTRATOR_COLOR_DEFAULT, QCHAT_ORCHESTRATOR_PERMISSION_DEFAULT, QCHAT_PROVIDER_LABELS, QCHAT_PROVIDERS, switchAutoClearUnit, type AutoClear, type AutoClearUnit, type QChatMode, type QChatProvider,
} from "@kairos/domain/qchat";
import type { CoreSettings } from "../api/core-agents.js";
import { PERMISSION_HELP, PERMISSION_LABELS, PROVIDER_PERMISSION_MODES, type PermissionMode } from "../launch-options.js";
import { qchatSettingKeys } from "../qchat/model.js";
import { ORCHESTRATOR_SWATCHES } from "../qchat/orchestrator-theme.js";
import { useLiveModels } from "../model-catalog.js";
import { qchatEffortChoices, qchatEffortFor, qchatModelChoices, COPILOT_QCHAT_CAPABILITIES, WATCH_HELP } from "../qchat/QChatPanel.js";
import { useViewPrefs, viewPrefs, type QChatSide } from "../shell/view-prefs.js";
import type { SettingsContext } from "./model.js";
import { Segmented, SettingCaption, SettingRow, SettingsSection, SettingToggle } from "./primitives.js";
import { remoteHost } from "@kairos/domain/host";

export const QCHAT_SECTION_DETAIL = "Answers in the App assistant's tabs about Kairos, its settings, your tasks, and your documents, and makes the changes you ask for. The menus above its chat change the same choice.";
export const ORCHESTRATOR_SECTION_DETAIL = "QChat's first tab and every task's chat. It supervises the agents in your open tasks, keeps them working until their work is ready for review, and brings you in only for a decision. The menus above its chat change the same choice.";
/** KAI-165: why the Orchestrator skips permission checks by default. */
export const ORCHESTRATOR_PERMISSION_HELP = "The mode its turns run in. Full access by default: under a sandbox many of its kairos commands and reads of agents' worktrees were denied, and a headless turn cannot answer a prompt.";
export const QUIET_HELP = "While Watch agents is on, the Orchestrator handles stopped agents first: their own notifications (blocked, idle, waiting for input) stay quiet, and you hear from it when it needs you. Off: you get both.";

/** The caption under Auto-clear idle chats, in Focus Queue's words. */
export function autoClearCaption(value: AutoClear): string {
  return value.unit === "never"
    ? "QChat tabs keep their history until you clear them."
    : `A QChat tab with no new message for ${autoClearSummary(value)} is cleared: its transcript is erased and its session closes. Task chats are never cleared automatically.`;
}

export const KIMI_QCHAT_CAPABILITIES = "Kimi runs non-interactive prompt turns directly; Kimi CLI does not accept separate permission flags with --prompt.";
export const ORCHESTRATOR_FALLBACK_HELP = "When the Orchestrator's provider hits a usage limit or cannot answer, Kairos automatically switches down the backup chain in Provider order above.";

/** One mode's agent, model, and effort rows on that mode's keys. */
function ModelRows(props: { ctx: SettingsContext; mode: QChatMode; label: string }) {
  useLiveModels(); // KAI-242
  const { ctx, mode, label } = props;
  const s = ctx.settings as Record<string, unknown> | null;
  const keys = qchatSettingKeys(mode);
  const disabled = ctx.disabled;
  const provider: QChatProvider = isQChatProvider(s?.[keys.provider]) ? s[keys.provider] as QChatProvider : "claude";
  // KAI-184: no "Default" choice; an unset key shows the mode's concrete default model and effort.
  const model = typeof s?.[keys.model] === "string" ? s[keys.model] as string : qchatModelDefaults(mode, provider).model;
  const stored = typeof s?.[keys.effort] === "string" ? s[keys.effort] as string : null;
  const effort = qchatEffortFor(provider, model, mode, stored ?? qchatModelDefaults(mode, provider).effort);
  const models = qchatModelChoices(provider, model);
  const efforts = qchatEffortChoices(provider, model, mode);
  const change = (patch: Record<string, unknown>) => ctx.change(patch as Partial<CoreSettings>);
  const pickModel = (next: string) => {
    // A model switch lands on an effort the new model offers.
    const nextEffort = qchatEffortFor(provider, next, mode, effort);
    change({ [keys.model]: next, ...(nextEffort === stored ? {} : { [keys.effort]: nextEffort }) });
  };
  return (
    <>
      {provider === "copilot" ? <SettingCaption>{COPILOT_QCHAT_CAPABILITIES}</SettingCaption> : null}
      {provider === "kimi" ? <SettingCaption>{KIMI_QCHAT_CAPABILITIES}</SettingCaption> : null}
      <Segmented label={label} value={provider} disabled={disabled}
        choices={QCHAT_PROVIDERS.map((p) => ({ value: p, label: QCHAT_PROVIDER_LABELS[p] }))}
        onChange={(next) => { if (next !== provider) change({ [keys.provider]: next, [keys.model]: null, [keys.effort]: null }); }} />
      <SettingRow label="Model">
        <select aria-label={`${label} model`} value={model} disabled={disabled} onChange={(e) => pickModel(e.target.value)}>
          {models.map((m) => <option key={m.model} value={m.model}>{m.label}</option>)}
        </select>
      </SettingRow>
      {efforts.length > 0 && effort !== null ? (
        <SettingRow label="Effort">
          <select aria-label={`${label} effort`} value={effort} disabled={disabled} onChange={(e) => change({ [keys.effort]: e.target.value })}>
            {efforts.map((e) => <option key={e} value={e}>{e}</option>)}
          </select>
        </SettingRow>
      ) : null}
    </>
  );
}

// Copilot's native interactive catalog deliberately excludes auto. QChat uses -p, where the
// installed CLI supports assisted approval; a successful synthetic prompt-mode probe qualified it.
const qchatPermissionModes = (provider: QChatProvider): readonly PermissionMode[] => provider === "copilot" ? ["ask", "auto", "bypass"] : PROVIDER_PERMISSION_MODES[provider];
const isQChatPermissionMode = (provider: QChatProvider, value: unknown): value is PermissionMode => qchatPermissionModes(provider).includes(value as PermissionMode);
const qchatPermissionLabel = (provider: QChatProvider, mode: PermissionMode): string | undefined => provider === "copilot" && mode === "auto" ? "Assisted approval (prompt mode)" : PERMISSION_LABELS[provider][mode];
const qchatPermissionHelp = (provider: QChatProvider, mode: PermissionMode): string => provider === "copilot"
  ? mode === "auto" ? "Copilot’s assisted judge reviews tool requests in this headless QChat turn. It may deny actions; the mode’s Kairos tool policy still applies."
    : mode === "bypass" ? "Copilot approves tool requests for this turn; the mode’s Kairos tool policy still applies."
      : "Copilot’s configured default and existing allow rules apply to this headless turn; the mode’s Kairos tool policy still applies."
  : PERMISSION_HELP[provider][mode] ?? ORCHESTRATOR_PERMISSION_HELP;

/** KAI-165: the Orchestrator's prompt-mode permissions; unset is bypass. */
export function orchestratorPermission(settings: Record<string, unknown> | null | undefined, provider: QChatProvider): PermissionMode {
  const stored = settings?.["qchat.orchestrator.permission"];
  // The Copilot runner treats modes belonging only to another provider as configured default
  // (neither --allow-all nor --assisted-approval), so the display must not call them bypass.
  if (provider === "copilot" && stored != null && !isQChatPermissionMode(provider, stored)) return "ask";
  return isQChatPermissionMode(provider, stored) ? stored : QCHAT_ORCHESTRATOR_PERMISSION_DEFAULT;
}

function OrchestratorPermission(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const s = ctx.settings as Record<string, unknown> | null;
  const provider: QChatProvider = isQChatProvider(s?.["qchat.orchestrator.provider"]) ? s["qchat.orchestrator.provider"] as QChatProvider : "claude";
  const value = orchestratorPermission(s, provider);
  return (
    <SettingRow label="Permissions" detail={qchatPermissionHelp(provider, value)}>
      <select aria-label="Orchestrator permissions" value={value} title={qchatPermissionHelp(provider, value)} disabled={ctx.disabled}
        onChange={(e) => { if (isQChatPermissionMode(provider, e.target.value)) ctx.change({ "qchat.orchestrator.permission": e.target.value }); }}>
        {qchatPermissionModes(provider).map((mode) => <option key={mode} value={mode}>{qchatPermissionLabel(provider, mode)}{mode === QCHAT_ORCHESTRATOR_PERMISSION_DEFAULT ? " (default)" : ""}</option>)}
      </select>
    </SettingRow>
  );
}

/** The Orchestrator's theme color: Appearance's swatches plus any color, saved a moment after the picker settles. */
function OrchestratorColor(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const stored = ctx.settings?.["qchat.orchestrator.color"];
  const color = isQChatColor(stored) ? stored.toLowerCase() : QCHAT_ORCHESTRATOR_COLOR_DEFAULT;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current !== null) clearTimeout(timer.current); }, []);
  const save = (next: string | null, wait = 0) => {
    if (timer.current !== null) clearTimeout(timer.current);
    const run = () => { timer.current = null; ctx.change({ "qchat.orchestrator.color": next }); };
    if (wait === 0) run(); else timer.current = setTimeout(run, wait);
  };
  const preset = ORCHESTRATOR_SWATCHES.find((p) => p.color === color);
  return (
    <SettingRow label="Orchestrator color" detail="Its mode switch, menus, messages, and live output wear this color, so it never reads as the App assistant.">
      <div className="hl-row">
        <div className="hl-swatches" role="radiogroup" aria-label="Orchestrator color">
          {ORCHESTRATOR_SWATCHES.map((p) => (
            <button key={p.color} type="button" role="radio" aria-checked={p.color === color} aria-label={p.label} title={p.label} disabled={ctx.disabled}
              className={`hl-swatch${p.color === color ? " on" : ""}`} style={{ background: p.color }}
              onClick={() => save(p.color === QCHAT_ORCHESTRATOR_COLOR_DEFAULT ? null : p.color)} />
          ))}
          <label className={`hl-swatch hl-custom${preset === undefined ? " on" : ""}`} title="Custom: any color" style={preset === undefined ? { background: color } : undefined}>
            <input type="color" aria-label="Custom orchestrator color" value={color} disabled={ctx.disabled}
              onChange={(e) => save(e.target.value.toLowerCase(), 400)} />
          </label>
        </div>
        <span className="hl-name">{preset?.label ?? color}</span>
      </div>
    </SettingRow>
  );
}

export const QCHAT_POSITION_HELP = `Where QChat opens on this ${remoteHost()}. You can also drag its header to the other side.`;
const QCHAT_POSITIONS: readonly { value: QChatSide; label: string }[] = [{ value: "left", label: "Left (over queue)" }, { value: "right", label: "Right (side panel)" }];

/** KAI-231: QChat's side, a view preference of this window (not a kairosd setting), so it works while the coordinator is down. */
function QChatPosition() {
  const side = useViewPrefs().qchatSide;
  return (
    <>
      <Segmented label="QChat position" value={side} choices={QCHAT_POSITIONS} onChange={(next) => viewPrefs.update({ qchatSide: next })} />
      <SettingCaption>{QCHAT_POSITION_HELP}</SettingCaption>
    </>
  );
}

/** Settings › Harness › QChat › Orchestrator. */
export function QChatOrchestratorSection(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const s = ctx.settings;
  return (
    <SettingsSection title="QChat Orchestrator" detail={ORCHESTRATOR_SECTION_DETAIL}>
      {ctx.otherDevice === undefined ? <QChatPosition /> : null}
      <ModelRows ctx={ctx} mode="orchestrator" label="Orchestrator agent" />
      <OrchestratorPermission ctx={ctx} />
      {s?.["qchat.orchestrator.provider"] !== "copilot" && s?.["qchat.orchestrator.provider"] !== "kimi" ? <SettingCaption>{ORCHESTRATOR_PERMISSION_HELP}</SettingCaption> : null}
      <SettingCaption>{ORCHESTRATOR_FALLBACK_HELP}</SettingCaption>
      <SettingToggle label="Watch agents" badge="Experimental" detail={WATCH_HELP} checked={s?.["qchat.orchestrator.watch"] === true} disabled={ctx.disabled}
        onChange={(next) => ctx.change({ "qchat.orchestrator.watch": next })} />
      <SettingToggle label="Quiet while it watches" badge="Experimental" detail={QUIET_HELP} checked={s?.["qchat.orchestrator.quiet"] !== false} disabled={ctx.disabled}
        onChange={(next) => ctx.change({ "qchat.orchestrator.quiet": next })} />
      <SettingCaption>When it needs you, it notifies you as Notifications › Orchestrator needs you sets ({ctx.otherDevice ?? `This ${remoteHost()}`} is on by default).</SettingCaption>
      <OrchestratorColor ctx={ctx} />
    </SettingsSection>
  );
}

export function QChatAgentSection(props: { ctx: SettingsContext }) {
  const { ctx } = props;
  const s = ctx.settings;
  const disabled = ctx.disabled;
  const clear = autoClearFromMinutes(s?.["qchat.auto_clear_minutes"] ?? null);
  const [lo, hi] = AUTO_CLEAR_RANGES[clear.unit];
  const change = (patch: Partial<CoreSettings>) => ctx.change(patch);
  const setClear = (next: AutoClear) => change({ "qchat.auto_clear_minutes": autoClearMinutes(next) });
  return (
    <SettingsSection title="QChat App assistant" detail={QCHAT_SECTION_DETAIL}>
      <ModelRows ctx={ctx} mode="assistant" label="QChat agent" />
      <SettingRow label="Auto-clear idle chats">
        <span className="settings-qchat-clear">
          {clear.unit !== "never" ? (
            <input type="number" aria-label="Auto-clear after" min={lo} max={hi} step={1} value={clear.amount} disabled={disabled}
              onChange={(e) => { const n = Number.parseInt(e.target.value, 10); if (Number.isFinite(n)) setClear(autoClear(clear.unit, n)); }} />
          ) : null}
          <select aria-label="Auto-clear unit" value={clear.unit} disabled={disabled} onChange={(e) => setClear(switchAutoClearUnit(clear, e.target.value as AutoClearUnit))}>
            {AUTO_CLEAR_UNITS.map((unit) => <option key={unit} value={unit}>{AUTO_CLEAR_UNIT_LABELS[unit]}</option>)}
          </select>
        </span>
      </SettingRow>
      <SettingCaption>{autoClearCaption(clear)}</SettingCaption>
    </SettingsSection>
  );
}
