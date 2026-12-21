// KAI-306: a settings change that was not saved, said after the user left that device's page.
import { useSyncExternalStore } from "react";
import { lostSaves, type LostSaves } from "./saves.js";

export function LostSavesNotice(props: { store?: LostSaves }) {
  const store = props.store ?? lostSaves;
  const read = () => store.current;
  const lost = useSyncExternalStore((listener) => store.subscribe(listener), read, read);
  if (lost.length === 0) return null;
  return (
    <div className="lost-saves" role="alert">
      <div>{lost.map(({ device, reason }) => <p key={device}>A change to {device}&apos;s settings was not saved: {reason}</p>)}</div>
      <button type="button" onClick={() => store.clear()}>Dismiss</button>
    </div>
  );
}
