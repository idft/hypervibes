/** Detach JSON data from a Pi Durable draft before its transaction ends.
 * Draft proxies are not structured-cloneable. Only pass document JSON values. */
export function copyDocumentValue<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}
