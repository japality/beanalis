/** Build a minimal unified diff for CLI / audit display (single-hunk, line-based). */
export function unifiedDiff(oldText: string, newText: string, filePath: string): string {
  if (oldText === newText) return "";
  const aLines = oldText.split("\n");
  const bLines = newText.split("\n");

  let start = 0;
  while (start < aLines.length && start < bLines.length && aLines[start] === bLines[start]) {
    start++;
  }

  let endA = aLines.length - 1;
  let endB = bLines.length - 1;
  while (endA >= start && endB >= start && aLines[endA] === bLines[endB]) {
    endA--;
    endB--;
  }

  const removed = endA >= start ? endA - start + 1 : 0;
  const added = endB >= start ? endB - start + 1 : 0;
  const out: string[] = [
    `--- a/${filePath}`,
    `+++ b/${filePath}`,
    `@@ -${start + 1},${removed} +${start + 1},${added} @@`,
  ];

  for (let i = start; i <= endA; i++) out.push(`-${aLines[i] ?? ""}`);
  for (let i = start; i <= endB; i++) out.push(`+${bLines[i] ?? ""}`);
  return out.join("\n");
}
