/** What to tell someone whose number has a comma, whatever they meant by it. */
export const NO_COMMAS = "Use a point for decimals, like 1.5, and no commas.";

const DECIMAL_FIELDS = '[inputmode="decimal"], [data-decimal]';

/**
 * Turn a comma typed into a decimal field of the page into a point. Many phone
 * keyboards for numbers have only a comma. Pasted text stays as it is: "1,000"
 * can mean a thousand, and no number parser accepts it.
 */
export function typeCommasAsPoints(page: Document): void {
  // Capturing, so the page's own listeners already read the point.
  page.addEventListener("input", (event) => {
    const { inputType } = event as InputEvent;
    if (!inputType?.startsWith("insert") || inputType.startsWith("insertFrom")) return;
    const field = event.target as HTMLInputElement;
    if (!field.matches(DECIMAL_FIELDS)) return;
    const caret = field.selectionStart ?? 0;
    if (field.value[caret - 1] === ",") field.setRangeText(".", caret - 1, caret, "end");
  }, true);
}
