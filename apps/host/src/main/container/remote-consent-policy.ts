export interface ConsentParentState {
  exists: boolean
  visible: boolean
  minimized: boolean
}

/**
 * Determine whether the consent dialog should attach to its parent window and float on top.
 * When the main window is minimized or hidden to tray, attaching as a modal child can keep
 * the dialog hidden or off-screen on Windows. Incoming requests always float on top so they
 * cannot be buried behind other active apps and time out as "电脑未应答".
 */
export function resolveConsentParent(
  parent: ConsentParentState,
  isIncomingShare: boolean
): { attachParent: boolean; alwaysOnTop: boolean } {
  const attachParent = parent.exists && parent.visible && !parent.minimized
  return { attachParent, alwaysOnTop: isIncomingShare }
}
