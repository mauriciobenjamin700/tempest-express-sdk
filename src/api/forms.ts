/**
 * Limits every form parser of the SDK shares.
 */

/**
 * Fields accepted in one submitted form. The default of Express, 1000, is less than what
 * the admin panel sends for a table of fifty related rows with twenty columns; the size
 * limit of the body still bounds the request.
 */
export const FORM_FIELD_LIMIT = 10_000;
