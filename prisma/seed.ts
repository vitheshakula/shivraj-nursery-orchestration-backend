// prisma/seed.ts
import * as bcrypt from "bcrypt";
import { PrismaClient } from "@prisma/client";
import { assertPasswordStrength } from "../src/common/security/password-policy";

const prisma = new PrismaClient();

async function main() {
  const email = process.env.SEED_ADMIN_EMAIL?.trim().toLowerCase();
  const password = process.env.SEED_ADMIN_PASSWORD;
  const name = process.env.SEED_ADMIN_NAME?.trim();

  if (!email && !password && !name) {
    console.log(
      "Admin seed skipped: SEED_ADMIN_EMAIL, SEED_ADMIN_PASSWORD, and SEED_ADMIN_NAME are not set",
    );
    return;
  }

  if (!email || !password || !name) {
    throw new Error(
      "SEED_ADMIN_EMAIL, SEED_ADMIN_PASSWORD, and SEED_ADMIN_NAME must all be set",
    );
  }

  assertPasswordStrength(password); // before any database access

  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    console.log(`Admin seed skipped: user ${email} already exists`);
    return;
  }

  const hashedPassword = await bcrypt.hash(password, 10);
  await prisma.user.create({
    data: {
      email,
      name,
      password: hashedPassword,
      role: "ADMIN",
    },
  });

  console.log(`Admin user created: ${email}`);
}

main()
  .catch((error) => {
    // A failed seed must not look like a successful one to scripts and CI.
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());
