// True in the handheld ground unit's own build (HYRAK_BUILD=edge, see
// next.config.ts), where the backend runs on the unit beside the radio.
export const IS_EDGE = process.env.NEXT_PUBLIC_HYRAK_EDGE === '1'
