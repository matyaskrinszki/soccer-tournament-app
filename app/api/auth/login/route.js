import { NextResponse } from "next/server";
import { getDatabase } from "../../../../lib/database";
import { checkCredentials } from "../../../../lib/login";
import { jsonError, serverError } from "../../../../lib/api";
import { validateAuth } from "../../../../lib/validation";
import { signToken } from "../../../../lib/auth";

export async function POST(request) {
    try {
        const { email, password } = await request.json();

        // Validate input using shared utility
        const emailError = validateAuth.email(email);
        if (emailError) {
            return jsonError(400, emailError);
        }

        const passwordError = validateAuth.password(password);
        if (passwordError) {
            return jsonError(400, passwordError);
        }

        const result = await checkCredentials(getDatabase(), email, password);
        if (!result.ok) {
            return jsonError(result.status, result.error);
        }
        const row = result.player;

        const token = signToken({
            playerId: row.id,
            userId: row.id,
            email,
            role: row.role,
        });

        return NextResponse.json(
            {
                success: true,
                token,
                email,
                playerId: row.id,
                role: row.role,
            },
            { status: 200 },
        );
    } catch (err) {
        return serverError(err);
    }
}
