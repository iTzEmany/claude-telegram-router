import { createEvents, type EventsDigest } from "../router/events.ts";
import { createRing, type Ring } from "../router/ring.ts";

/** Test events: the given (possibly partial) digest, an open ring and a quiet that notes nothing. */
export const eventsOf = (
  digest: object,
  ring: Pick<Ring, "rings"> = createRing(),
) =>
  createEvents({
    digest: digest as EventsDigest,
    ring,
    quiet: { note() {} },
  });
