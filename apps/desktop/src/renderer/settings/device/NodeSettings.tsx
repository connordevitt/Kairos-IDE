// KAI-306: a cluster node's page. A node has no Kairos settings: its agents are launched, and their
// permissions and models chosen, by this computer's kairosd.
import { remoteHost } from "@kairos/domain/host";
import type { KairosBridge } from "../../bridge.js";
import { NodeAccounts } from "../../nodes/NodeAccounts.js";
import { SettingsSection } from "../primitives.js";

export function NodeSettings(props: { bridge: KairosBridge; node: string }) {
  return (
    <>
      <SettingsSection title={`${props.node} has no settings of its own`}
        detail={`Agents on ${props.node} start from this ${remoteHost()} and use its settings: permissions, models, and notifications. Choose This ${remoteHost()} in the menu above to change them.`} />
      {/* The key gives each node its own panel, so one node's sign-ins never show under another's name. */}
      <NodeAccounts key={props.node} bridge={props.bridge} node={props.node} />
    </>
  );
}
