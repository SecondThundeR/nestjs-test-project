import { describe, expect, it } from 'vitest';
import { verify } from 'argon2';

import { usePostgresTestDatabase } from '@test/utils/postgresql';
import source from '../src/data-source.js';
import { UserRole } from '@app/domains';
import { UserEntity } from '../src/entities/user.entity.js';
import {
  adminCredentialsSchema,
  createAdmin,
} from '../src/scripts/create-admin.js';

describe('Administrator provisioning', () => {
  const database = usePostgresTestDatabase('create_admin', source, ['users']);
  const credentials = adminCredentialsSchema.parse({
    email: 'Owner@example.com',
    name: 'Owner',
    password: 'a-long-unique-password',
  });

  it('creates an admin with a normalized email and hashed password', async () => {
    const users = database().getRepository(UserEntity);
    await createAdmin(users, credentials);
    const user = await users.findOneByOrFail({ email: 'owner@example.com' });
    expect(user.role).toBe(UserRole.ADMIN);
    expect(user.passwordHash).toMatch(/^\$argon2id\$/);
    expect(await verify(user.passwordHash, credentials.password)).toBe(true);
  });

  it('does not promote or overwrite an existing account', async () => {
    const users = database().getRepository(UserEntity);
    await users.insert({
      id: 'existing',
      email: 'owner@example.com',
      name: 'Existing',
      passwordHash: 'original',
      role: UserRole.REGULAR,
    });
    await expect(createAdmin(users, credentials)).rejects.toThrow(
      'already registered',
    );
    expect(await users.findOneByOrFail({ id: 'existing' })).toMatchObject({
      role: UserRole.REGULAR,
      passwordHash: 'original',
    });
  });

  it('preserves passwords longer than 72 UTF-8 bytes', async () => {
    const password = 'я'.repeat(40);
    const users = database().getRepository(UserEntity);
    await createAdmin(
      users,
      adminCredentialsSchema.parse({ ...credentials, password }),
    );
    const user = await users.findOneByOrFail({ email: 'owner@example.com' });
    expect(await verify(user.passwordHash, password)).toBe(true);
    expect(await verify(user.passwordHash, password.slice(0, 36))).toBe(false);
  });
});
