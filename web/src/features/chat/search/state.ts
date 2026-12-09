// search/state.ts — message search (docs/SEARCH.md): the right panel's "Search" tab and its focus requests (the header's
// Search button, the room.search action's key). The desktop's RightPanel.openSearch().
import { create } from "zustand";
import { bus } from "@/core/bus";

export const SEARCH_TAB = "search";

/** a new number each time the field should take the keyboard (also when the tab already shows) */
export const useSearchFocus = create<{ seq: number }>()(() => ({ seq: 0 }));

export function openSearchPanel(roomId: string): void {
  bus.emit("openRightPanel", { roomId, tab: SEARCH_TAB });
  useSearchFocus.setState((s) => ({ seq: s.seq + 1 }));
}
