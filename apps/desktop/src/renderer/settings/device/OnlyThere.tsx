// KAI-306: what another computer's Settings cannot show from here, by name. Its app keeps these in its own
// window, files, or CLIs, so the kairosd link has no value for them; a blank or local control would lie.
import { remoteHost } from "@kairos/domain/host";
import { SettingsSection } from "../primitives.js";

export function OnlyThere(props: { device: string; items: readonly string[] }) {
  return (
    <SettingsSection title={`Set on ${props.device} itself`} detail={`This ${remoteHost()} cannot read or change these. Open Settings in Kairos on ${props.device}.`}>
      <ul className="settings-only-there">{props.items.map((item) => <li key={item}>{item}</li>)}</ul>
    </SettingsSection>
  );
}
