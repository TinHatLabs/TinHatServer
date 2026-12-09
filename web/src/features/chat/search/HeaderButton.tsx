// search/HeaderButton.tsx — the room header's Search button (docs/SEARCH.md; the desktop's RoomHeaderBar Search
// button): opens the right panel's Search tab, its field focused (closes the panel when it shows search already).
import { HeaderIconButton } from "@/ui";
import { bus } from "@/core/bus";
import { useRightPanelStore } from "@/features/spaces";
import { SEARCH_TAB, openSearchPanel } from "./state";

export function SearchHeaderButton({ roomId }: { roomId: string }) {
  const shown = useRightPanelStore((st) => st.open && st.tab === SEARCH_TAB);
  const mobile = document.documentElement.dataset.ff === "mobile";
  const tip = shown ? "Close search" : "Search messages";
  return (
    <HeaderIconButton
      iconName="search"
      tip={tip}
      aria-label={tip}
      accent={shown}
      size={mobile ? 44 : 36}
      onClick={() => (shown ? bus.emit("closeRightPanel", {}) : openSearchPanel(roomId))}
    />
  );
}
