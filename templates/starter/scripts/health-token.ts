// `npm start` runs this first (`npm run health-token` runs it alone): it writes the health
// endpoint's bearer token to .pathways/health-token, the file pathways.yaml names, unless one is
// there already. The token is random and readable by this user only, and .gitignore keeps .pathways/
// out of git. In production the token comes from a secret store, never from a file made like this one.
import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";

const TOKEN_FILE = ".pathways/health-token";

mkdirSync(".pathways", { recursive: true, mode: 0o700 });
try {
  // "wx" refuses a file that exists, so a token a monitor already uses is never replaced.
  writeFileSync(TOKEN_FILE, `${randomBytes(24).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
  process.stdout.write(`wrote ${TOKEN_FILE}\n`);
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
}
