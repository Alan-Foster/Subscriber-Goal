/**
 * Builds the message catalog shipped to the browser (#534). The client bundle
 * leaves out message groups only the server renders, and the translator notes
 * that only the i18n checks read. The server keeps the full catalog.
 *
 * A key left out here is not a message key in the browser: `isMessageKey`
 * returns false, so `localizeError` falls back to the English text the server
 * already sent. `src/client` and `src/shared` must not call `translate` with
 * one; clientMessages.test.ts checks that.
 */
export const serverOnlyMessagePrefixes = Object.freeze([
  "moderator.",
  "menu.",
  "outbound.",
]);

type CatalogShape = {
  definitions: Record<string, Record<string, unknown>>;
  locales: Record<string, { messages: Record<string, string> } & object>;
} & Record<string, unknown>;

/** The catalog as the browser gets it: fewer keys, no translator notes. */
export type ClientCatalog<T extends CatalogShape> = Omit<
  T,
  "definitions" | "locales"
> & {
  definitions: Record<string, { policy: unknown; placeholders: unknown }>;
  locales: {
    [Language in keyof T["locales"]]: Omit<
      T["locales"][Language],
      "messages"
    > & { messages: Record<string, string> };
  };
};

export function isServerOnlyMessageKey(key: string): boolean {
  return serverOnlyMessagePrefixes.some((prefix) => key.startsWith(prefix));
}

export function toClientCatalog<T extends CatalogShape>(
  catalog: T,
): ClientCatalog<T> {
  const definitions = Object.fromEntries(
    Object.entries(catalog.definitions)
      .filter(([key]) => !isServerOnlyMessageKey(key))
      .map(([key, { policy, placeholders }]) => [
        key,
        { policy, placeholders },
      ]),
  );
  const locales = Object.fromEntries(
    Object.entries(catalog.locales).map(([language, locale]) => [
      language,
      {
        ...locale,
        messages: Object.fromEntries(
          Object.entries(locale.messages).filter(
            ([key]) => !isServerOnlyMessageKey(key),
          ),
        ),
      },
    ]),
  );
  return { ...catalog, definitions, locales } as ClientCatalog<T>;
}
