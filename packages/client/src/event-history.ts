import type { XianEventPage, XianIndexedEvent } from "./types.js";

const EVENTS_PER_PAGE = 1_000;
const MAX_PAGES = 20;

export interface EventHistoryClient {
  getEventPage(contract: string, event: string, filters: Record<string, string>, options?: { limit?: number; afterId?: number }): Promise<XianEventPage>;
}

/** The events with these indexed texts, the oldest first. `complete` is false if there are too many to look at. */
export async function matchingEvents(
  client: EventHistoryClient,
  contract: string,
  event: string,
  filters: Record<string, string>
): Promise<{ events: XianIndexedEvent[]; complete: boolean }> {
  const events: XianIndexedEvent[] = [];
  let afterId = 0;
  for (let count = 0; count < MAX_PAGES; count++) {
    const page = await client.getEventPage(contract, event, filters, { limit: EVENTS_PER_PAGE, afterId });
    events.push(...page.items);
    if (!page.full) return { events, complete: true };
    afterId = page.scannedId;
  }
  return { events, complete: false };
}
