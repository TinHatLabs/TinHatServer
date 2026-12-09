// houseControlsAllow.ts — where the web keeps a Basic* control on purpose (ui/ws07-controls, 2026-12-06): file →
// reason. The desktop has no stock Controls.Button / ToolButton / TextField left outside Kirigami's own components;
// these files mirror those. Read by src/ui/houseControls.test.ts (the lint) and tools/house-controls-sweep.mjs.
export const HOUSE_ALLOW: Record<string, string> = {
  "src/ui/Button.tsx": "defines BasicButton / BasicToolButton",
  "src/ui/TextField.tsx": "defines BasicTextField",
  "src/ui/Dialog.tsx": "Kirigami.Dialog's footer buttons are the platform style's own on the desktop",
  "src/ui/OverlaySheet.tsx": "Kirigami's prompt / overlay sheet buttons are the platform style's own on the desktop",
  "src/ui/Toast.tsx": "Kirigami's passive notification action button is the platform style's own on the desktop",
  "src/app/Gallery.tsx": "the component gallery: shows every component, the Basic ones Dialog / Toast still use included",
  "src/ui/InlineMessage.tsx": "Kirigami.InlineMessage's action buttons are the platform style's own on the desktop",
};
