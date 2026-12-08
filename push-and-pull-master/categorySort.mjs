export function sortCategories(items, getLabel = (item) => item) {
  return [...items].sort((first, second) =>
    String(getLabel(first) ?? "").localeCompare(
      String(getLabel(second) ?? ""),
      undefined,
      { sensitivity: "base" },
    ),
  );
}

export function sortCategoryText(value) {
  const items = Array.isArray(value) ? value : String(value ?? "").split(/[,\n]+/);
  return sortCategories(items.map((item) => String(item ?? "").trim()).filter(Boolean))
    .join(", ");
}
