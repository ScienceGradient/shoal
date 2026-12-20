/**
 * The first focus of a team dialog: the dialog itself, not a field in it. While a text field of the app's WebView
 * has the focus, WebKit hands mouse events to the input method first, and some (WeType Pinyin among them) keep the
 * release of the next click, which then never happens: a sheet opened on its text box lost its first click. Keys
 * still reach the dialog and Tab still walks its fields.
 */
export function focusTheDialog(event: Event): void {
  event.preventDefault();
  (event.currentTarget as HTMLElement | null)?.focus();
}
