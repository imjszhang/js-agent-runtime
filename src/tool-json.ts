export function parseToolJson(text: string, integersOnly = false): unknown {
  // Compare member delimiters outside strings to surviving keys. JSON.parse
  // alone would silently collapse duplicates, including escaped key aliases.
  let count = 0;
  const value: unknown = JSON.parse(text, (key, v: unknown) => {
    if (v && typeof v === "object" && !Array.isArray(v)) count += Object.keys(v).length;
    if (key === "__proto__" || (typeof v === "number" &&
      (!Number.isFinite(v) || ((integersOnly || Number.isInteger(v)) && !Number.isSafeInteger(v)))))
      throw new Error("Invalid JSON value");
    return v;
  });
  if ((text.replace(/"(?:[^"\\]|\\.)*"/gu, "").match(/:/g)?.length ?? 0) !== count)
    throw new Error("Duplicate JSON key");
  return value;
}
