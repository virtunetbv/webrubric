/**
 * The `press.key` vocabulary — audited against pinned `playwright-core@1.62.1`.
 *
 * Playwright resolves every key token against `usKeyboardLayout` and throws
 * `Unknown key: "<token>"` for anything absent (`node_modules/playwright-core/lib/coreBundle.js`,
 * `_keyDescriptionForString` at ~20872–20876). A manifest that names a token Playwright cannot
 * resolve is a manifest that fails only after reaching S2 execution, so the boundary belongs
 * here.
 *
 * This set is **static and audited**, not imported: production code must not depend on a
 * bundler's undocumented internals. It was derived by replicating `buildLayoutClosure`
 * (~20807–20841) over the `USKeyboardLayout` table (~20673–20794) plus the alias map
 * (~21053–21059), which contributes:
 *
 *   - every layout **code** name (`KeyA`, `Digit1`, `NumpadEnter`, `F12`, …);
 *   - the four modifier aliases `Shift`, `Control`, `Alt`, `Meta`;
 *   - each non-located entry's single-character `key` and `shiftKey` (`a`, `A`, `1`, `!`, ` `, …).
 *
 * Two closure members are deliberately **excluded** at the manifest boundary: the `Enter`
 * aliases `LF` and `CR`, which are control characters that no fixed-vocabulary manifest field
 * may carry. `ControlOrMeta` is absent by construction — Playwright rewrites it to `Meta` or
 * `Control` depending on the host platform, so a manifest using it would mean different things
 * on different machines, which a reproducible benchmark cannot allow.
 *
 * `test/s1-final-exception.test.ts` audits representative tokens against the pinned bundle text.
 * Nothing here implements browser behavior.
 */

/** The 115 multi-character tokens the pinned layout closure resolves. */
export const SUPPORTED_KEY_NAMES: ReadonlySet<string> = new Set([
  "Alt", "AltGraph", "AltLeft", "AltRight",
  "ArrowDown", "ArrowLeft", "ArrowRight", "ArrowUp",
  "AudioVolumeDown", "AudioVolumeMute", "AudioVolumeUp", "Backquote",
  "Backslash", "Backspace", "BracketLeft", "BracketRight",
  "CapsLock", "Comma", "ContextMenu", "Control",
  "ControlLeft", "ControlRight", "Delete", "Digit0",
  "Digit1", "Digit2", "Digit3", "Digit4",
  "Digit5", "Digit6", "Digit7", "Digit8",
  "Digit9", "End", "Enter", "Equal",
  "Escape", "F1", "F10", "F11",
  "F12", "F2", "F3", "F4",
  "F5", "F6", "F7", "F8",
  "F9", "Home", "Insert", "KeyA",
  "KeyB", "KeyC", "KeyD", "KeyE",
  "KeyF", "KeyG", "KeyH", "KeyI",
  "KeyJ", "KeyK", "KeyL", "KeyM",
  "KeyN", "KeyO", "KeyP", "KeyQ",
  "KeyR", "KeyS", "KeyT", "KeyU",
  "KeyV", "KeyW", "KeyX", "KeyY",
  "KeyZ", "MediaPlayPause", "MediaTrackNext", "MediaTrackPrevious",
  "Meta", "MetaLeft", "MetaRight", "Minus",
  "NumLock", "Numpad0", "Numpad1", "Numpad2",
  "Numpad3", "Numpad4", "Numpad5", "Numpad6",
  "Numpad7", "Numpad8", "Numpad9", "NumpadAdd",
  "NumpadDecimal", "NumpadDivide", "NumpadEnter", "NumpadMultiply",
  "NumpadSubtract", "PageDown", "PageUp", "Pause",
  "Period", "PrintScreen", "Quote", "ScrollLock",
  "Semicolon", "Shift", "ShiftLeft", "ShiftRight",
  "Slash", "Space", "Tab",
]);

/** The documented modifier set. Playwright's `kModifiers` is `["Alt","Control","Meta","Shift"]`. */
export const KEY_MODIFIERS: ReadonlySet<string> = new Set(["Alt", "Control", "Meta", "Shift"]);

/**
 * Located modifier codes and the logical modifier each resolves to. In the pinned layout every
 * one of these carries `key` equal to its logical modifier — `"ShiftLeft": { key: "Shift",
 * location: 1 }` and so on — and `Control`/`Shift`/`Alt`/`Meta` are aliases of the *Left*
 * descriptions. So `Control+ControlLeft` presses one physical key twice, and `Control+ControlRight`
 * holds the same logical modifier from two codes, which disturbs Playwright's modifier state on
 * release. Both are duplicates, and neither is a chord anyone means to write.
 */
const LOCATED_MODIFIERS: ReadonlyMap<string, string> = new Map([
  ["ControlLeft", "Control"],
  ["ControlRight", "Control"],
  ["ShiftLeft", "Shift"],
  ["ShiftRight", "Shift"],
  ["AltLeft", "Alt"],
  ["AltRight", "Alt"],
  ["MetaLeft", "Meta"],
  ["MetaRight", "Meta"],
]);

/** The logical modifier a token resolves to, or the token itself when it is not a modifier. */
const toLogicalModifier = (token: string): string => LOCATED_MODIFIERS.get(token) ?? token;

/** Single printable ASCII, U+0020 through U+007E — exactly the closure's one-character tokens. */
const isPrintableAscii = (token: string): boolean =>
  token.length === 1 && token.charCodeAt(0) >= 0x20 && token.charCodeAt(0) <= 0x7e;

const isResolvableToken = (token: string): boolean =>
  isPrintableAscii(token) || SUPPORTED_KEY_NAMES.has(token);

/**
 * Splits a chord the way Playwright's `press` does (`split` at ~20921–20933): `+` separates
 * only when a token has already been accumulated, so `"+"` is the plus key and `"Control++"` is
 * Control plus the plus key.
 */
export function splitChord(key: string): string[] {
  const tokens: string[] = [];
  let building = "";
  for (const char of key) {
    if (char === "+" && building !== "") {
      tokens.push(building);
      building = "";
    } else {
      building += char;
    }
  }
  tokens.push(building);
  return tokens;
}

/**
 * True when every token resolves in the pinned layout, every leading token is a distinct
 * documented modifier, and the terminal token does not repeat one of them — including when it
 * names the same modifier through a located code.
 */
export function isSupportedKey(key: string): boolean {
  const tokens = splitChord(key);
  const terminal = tokens.at(-1);
  if (terminal === undefined || !isResolvableToken(terminal)) return false;

  const modifiers = tokens.slice(0, -1);
  const seen = new Set<string>();
  for (const modifier of modifiers) {
    // Leading tokens are the four logical modifiers only, so they need no normalization.
    if (!KEY_MODIFIERS.has(modifier)) return false;
    if (seen.has(modifier)) return false;
    seen.add(modifier);
  }
  // A terminal modifier already held down is not a distinct press, whether it is named
  // logically (`Control+Control`) or through a located code (`Control+ControlLeft`).
  return !seen.has(toLogicalModifier(terminal));
}
