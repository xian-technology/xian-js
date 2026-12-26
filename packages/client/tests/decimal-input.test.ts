// @vitest-environment jsdom
import { beforeAll, beforeEach, expect, it } from "vitest";
import { typeCommasAsPoints } from "../src/index";

beforeAll(() => typeCommasAsPoints(document));
beforeEach(() => { document.body.innerHTML = '<input inputmode="decimal"><input data-decimal><input>'; });

const [AMOUNT, ARGUMENT, TEXT] = [0, 1, 2];
const field = (index: number) => document.querySelectorAll("input")[index]!;

/** Puts text at the caret like a browser does, which reports it afterwards. */
function enter(input: HTMLInputElement, text: string, inputType: string | undefined = "insertText") {
  input.setRangeText(text, input.selectionStart!, input.selectionEnd!, "end");
  input.dispatchEvent(new InputEvent("input", { bubbles: true, inputType }));
  return input;
}

const type = (input: HTMLInputElement, text: string) => [...text].reduce((into, key) => enter(into, key), input);

it("turns a typed comma into a point", () => {
  expect(type(field(AMOUNT), "1,5").value).toBe("1.5");
  expect(type(field(ARGUMENT), "-0,25").value).toBe("-0.25");
});

it("shows the page the point, not the comma", () => {
  const seen: string[] = [];
  field(AMOUNT).addEventListener("input", (event) => seen.push((event.target as HTMLInputElement).value));
  type(field(AMOUNT), "1,5");
  expect(seen).toEqual(["1", "1.", "1.5"]);
});

it("works for keyboards that compose their text", () => {
  type(field(AMOUNT), "1");
  expect(enter(field(AMOUNT), ",", "insertCompositionText").value).toBe("1.");
});

it("keeps the caret where the comma was typed", () => {
  const input = type(field(AMOUNT), "15");
  input.setSelectionRange(1, 1);
  enter(input, ",");
  expect([input.value, input.selectionStart, input.selectionEnd]).toEqual(["1.5", 2, 2]);
});

// The apps show a thousand as "1,000", so a copied one must not become 1.
it("leaves pasted text and what is done to it as it is", () => {
  expect(enter(field(AMOUNT), "1,000", "insertFromPaste").value).toBe("1,000");
  expect(enter(field(AMOUNT), "", "deleteContentBackward").value).toBe("1,000");
  field(ARGUMENT).value = "";
  expect(enter(field(ARGUMENT), "1,", "insertFromDrop").value).toBe("1,");
  expect(enter(field(ARGUMENT), "", "deleteContentBackward").value).toBe("1,");
  expect(enter(field(ARGUMENT), "0").value).toBe("1,0");
});

it("leaves other fields and events alone", () => {
  expect(type(field(TEXT), "a, b").value).toBe("a, b");
  field(AMOUNT).value = "1,";
  field(AMOUNT).dispatchEvent(new Event("input", { bubbles: true }));
  expect(field(AMOUNT).value).toBe("1,");
});
