/** Draw the plugin's own mark on its settings navigation row. */
import markSvg from '../../assets/together-mono.svg'
import { en, zh } from './locales.ts'

/** Labels the section registers, in every shipped dictionary. */
const LABELS = new Set([zh['perm.nav'], en['perm.nav']])

/** Attribute that marks the injected element, so it is never added twice. */
const MARK_ATTRIBUTE = 'data-federated-harness-nav-mark'

/** Attribute that marks the shipped icon this decoration hid. */
const HIDDEN_ATTRIBUTE = 'data-federated-harness-nav-hidden'

/**
 * One navigation row of the settings dialog: the shipped shell renders the
 * section's label inside a flex button and picks its icon from a fixed id map,
 * which has no entry for this plugin. The row is decorated here: the shipped
 * icon is hidden and the plugin's own mark is appended with `order: -1`, so the
 * host's later re-renders of the label leave it in place.
 * @param dialog - the open settings dialog.
 */
function decorate(dialog: ParentNode): void {
  for (const button of dialog.querySelectorAll<HTMLButtonElement>('button')) {
    // The icon may itself be wrapped in a span, so the row is recognized by
    // the one span that carries the section label.
    const label = [...button.querySelectorAll('span')]
      .find(span => LABELS.has(span.textContent?.trim() ?? ''))
    if (label === undefined) continue
    // The shipped icon's own class sets `display: flex`, which outranks the
    // `[hidden]` user-agent rule, so it is hidden inline instead.
    const shipped = button.firstElementChild
    if (shipped !== null && shipped !== label) {
      shipped.setAttribute(HIDDEN_ATTRIBUTE, '')
      ;(shipped as HTMLElement).style.display = 'none'
    }
    if (button.querySelector(`[${MARK_ATTRIBUTE}]`) !== null) continue
    const mark = document.createElement('span')
    mark.setAttribute(MARK_ATTRIBUTE, '')
    mark.setAttribute('aria-hidden', 'true')
    mark.style.cssText = 'order:-1;flex:none;display:inline-flex;width:16px;height:16px'
    mark.innerHTML = markSvg
    mark.querySelector('svg')?.setAttribute('style', 'display:block;width:100%;height:100%')
    button.append(mark)
  }
}

/**
 * Decorate the settings navigation whenever the dialog opens, and keep it
 * decorated while the shell re-renders the row.
 * @returns the disposer that removes the marks and stops watching.
 */
export function watchSettingsNav(): () => void {
  /** Dialogs seen in the current scan. */
  const scan = (): void => {
    for (const dialog of document.querySelectorAll<HTMLElement>('[role="dialog"]')) decorate(dialog)
  }
  // The dialog is portaled as a child of `body`, so watching that level alone
  // catches it without subscribing to the conversation's DOM churn.
  const observer = new MutationObserver(() => { scan() })
  observer.observe(document.body, { childList: true })
  scan()
  return () => {
    observer.disconnect()
    for (const mark of document.querySelectorAll(`[${MARK_ATTRIBUTE}]`)) mark.remove()
    for (const hidden of document.querySelectorAll<HTMLElement>(`[${HIDDEN_ATTRIBUTE}]`)) {
      hidden.style.removeProperty('display')
      hidden.removeAttribute(HIDDEN_ATTRIBUTE)
    }
  }
}
