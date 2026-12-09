// The composer's spell check (UI audit ws10b; desktop docs/SPELLCHECK.md, ComposerSpellCheck.qml): the pref
// `spell-check`, default on — the desktop reads the same key the same way (Main.qml: uiPref("spell-check") !== "0").
// The web's checking is the browser's own (its languages, its menu, its dictionary): docs/WEB-EXCEPTIONS.md.
export const PREF_SPELL_CHECK = "spell-check";
export function spellCheckOn(v: string | null | undefined): boolean {
  return v !== "0";
}
