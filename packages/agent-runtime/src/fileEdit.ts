/** Pure edit preview for CLI file tools. */
export function computeFileEdit(
  original: string,
  oldStr: string,
  newStr: string,
  replaceAll = false
):
  | { ok: true; next: string; replacements: number }
  | { ok: false; error: string } {
  if (!oldStr) {
    return { ok: false, error: "old_string is empty" };
  }
  const occurrences = original.split(oldStr).length - 1;
  if (occurrences === 0) {
    return {
      ok: false,
      error: "old_string not found in file — read the file and retry with exact text",
    };
  }
  if (!replaceAll && occurrences > 1) {
    return {
      ok: false,
      error:
        `old_string matches ${occurrences} locations — refusing to guess. ` +
        `Include more surrounding lines to make it unique, or set replace_all: true.`,
    };
  }
  const next = replaceAll ? original.split(oldStr).join(newStr) : original.replace(oldStr, newStr);
  return { ok: true, next, replacements: replaceAll ? occurrences : 1 };
}
