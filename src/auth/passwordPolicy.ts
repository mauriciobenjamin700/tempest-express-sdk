/**
 * The password rule shared by everything that asks for a new password.
 */

/**
 * Shortest new password accepted by default, in characters.
 *
 * Signup, password reset and the bundled reset page all start from it. An application
 * that sets `passwordMinLength` gives the same value to each of them.
 */
export const DEFAULT_PASSWORD_MIN_LENGTH = 12;
