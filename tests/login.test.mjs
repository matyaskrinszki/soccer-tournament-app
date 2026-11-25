// Tests for lib/login.js on an in-memory database with the real schema.
// Run: npm test

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import Database from "better-sqlite3";
import bcrypt from "bcryptjs";
import * as m001 from "../lib/migrations/001_initial_schema.js";
import {
    checkCredentials,
    DUMMY_PASSWORD_HASH,
    LOGIN_FAILED_MESSAGE,
} from "../lib/login.js";

const PASSWORD = "Player1Password";
const PASSWORD_HASH = bcrypt.hashSync(PASSWORD, 10);

function createDatabase() {
    const db = new Database(":memory:");
    m001.up(db);
    db.prepare(
        "INSERT INTO players (id, email, password, name, role) VALUES (?, ?, ?, ?, ?)",
    ).run(7, "player@example.com", PASSWORD_HASH, "Kiss Anna", "Captain");
    return db;
}

describe("checkCredentials", () => {
    let db;
    beforeEach(() => {
        db = createDatabase();
    });

    it("accepts the right password and returns the player's id and role", async () => {
        const result = await checkCredentials(db, "player@example.com", PASSWORD);
        assert.deepEqual(result, { ok: true, player: { id: 7, role: "Captain" } });
    });

    it("gives the same 401 for an unknown email and a wrong password", async () => {
        const unknownEmail = await checkCredentials(db, "nobody@example.com", PASSWORD);
        const wrongPassword = await checkCredentials(db, "player@example.com", "Wrong1Password");
        const expected = { ok: false, status: 401, error: LOGIN_FAILED_MESSAGE };
        assert.deepEqual(unknownEmail, expected);
        assert.deepEqual(wrongPassword, expected);
        assert.equal(LOGIN_FAILED_MESSAGE, "Hibás email cím vagy jelszó");
    });

    it("still runs a bcrypt comparison against the dummy hash for an unknown email", async (t) => {
        const compare = t.mock.method(bcrypt, "compare");
        await checkCredentials(db, "nobody@example.com", PASSWORD);
        assert.equal(compare.mock.callCount(), 1);
        assert.deepEqual(compare.mock.calls[0].arguments, [PASSWORD, DUMMY_PASSWORD_HASH]);
    });

    it("uses a dummy hash with the same cost as stored passwords, matching no password", async () => {
        assert.equal(bcrypt.getRounds(DUMMY_PASSWORD_HASH), bcrypt.getRounds(PASSWORD_HASH));
        assert.equal(await bcrypt.compare(PASSWORD, DUMMY_PASSWORD_HASH), false);
        assert.equal(await bcrypt.compare("", DUMMY_PASSWORD_HASH), false);
    });
});
