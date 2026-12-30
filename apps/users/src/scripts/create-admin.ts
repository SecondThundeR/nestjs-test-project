import { randomUUID } from 'node:crypto';

import { argon2id, hash } from 'argon2';
import type { Repository } from 'typeorm';
import { z } from 'zod';

import { UserRole } from '@app/domains';
import { UserEntity } from '../entities/user.entity.js';

export const adminCredentialsSchema = z.object({
  email: z.email().transform((email) => email.toLowerCase()),
  name: z.string().trim().min(2),
  password: z.string().min(12),
});

export async function createAdmin(
  users: Repository<UserEntity>,
  credentials: z.output<typeof adminCredentialsSchema>,
): Promise<void> {
  if (await users.existsBy({ email: credentials.email })) {
    throw new Error('Email is already registered; no account was changed');
  }
  await users.insert({
    id: randomUUID(),
    email: credentials.email,
    name: credentials.name,
    passwordHash: await hash(credentials.password, { type: argon2id }),
    role: UserRole.ADMIN,
  });
}
