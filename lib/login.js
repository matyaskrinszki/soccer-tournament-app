// Checking login credentials (POST /api/auth/login).
// Takes the database as a parameter so it can be tested on its own.
import bcrypt from "bcryptjs";

export const LOGIN_FAILED_MESSAGE = "Hibás email cím vagy jelszó";

// A bcrypt hash (cost 10, like every stored password) that no password matches.
// Compared against when the email is unknown, so that case takes as long as a
// wrong password and the response time doesn't reveal which emails are registered.
export const DUMMY_PASSWORD_HASH =
    "$2a$10$WpJ8WWE3VRNwVYI.HXNLEuMObjUBPH4oxQ8eS3eHVwk3aXS2samHy";

/**
 * Check an email + password pair.
 * @param {import("better-sqlite3").Database} db
 * @param {string} email
 * @param {string} password
 * @returns {Promise<{ok: true, player: {id: number, role: string}} | {ok: false, status: number, error: string}>}
 */
export async function checkCredentials(db, email, password) {
    const row = db
        .prepare("SELECT id, password, role FROM players WHERE email = ?")
        .get(email);

    const matches = await bcrypt.compare(
        password,
        row ? row.password : DUMMY_PASSWORD_HASH,
    );
    if (!row || !matches) {
        return { ok: false, status: 401, error: LOGIN_FAILED_MESSAGE };
    }
    return { ok: true, player: { id: row.id, role: row.role } };
}
