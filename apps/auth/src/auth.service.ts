import { createHash, randomBytes, randomUUID } from 'node:crypto';

import { CacheService } from '@app/cache';
import { type AuthConfig, authConfig, SERVICE_NAMES } from '@app/config';
import {
  type AuthResult,
  CreateUserDto,
  type JwtPayload,
  type LogoutResult,
  type PublicUser,
  RefreshTokenDto,
  USERS_PATTERNS,
  ValidateUserByCredentialsDto,
} from '@app/domains';
import { RpcErrors } from '@app/filters';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { type ClientProxy, RpcException } from '@nestjs/microservices';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { firstValueFrom } from 'rxjs';
import { IsNull, LessThan, MoreThan, Not, Repository } from 'typeorm';

import { SessionEntity } from './entities/session.entity.js';

const REFRESH_TOKEN_BYTES = 48;

function generateRefreshToken(): string {
  return randomBytes(REFRESH_TOKEN_BYTES).toString('base64url');
}

function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function sessionCacheKey(sessionId: string): string {
  return `session:${sessionId}`;
}

function isSessionActive(session: SessionEntity): boolean {
  return session.revokedAt === null && new Date(session.expiresAt) > new Date();
}

function nextExpiresAt(refreshTtlMs: number): string {
  return new Date(Date.now() + refreshTtlMs).toISOString();
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    @InjectRepository(SessionEntity)
    private readonly sessions: Repository<SessionEntity>,
    @Inject(SERVICE_NAMES.USERS)
    private readonly users: ClientProxy,
    private readonly jwtService: JwtService,
    @Inject(authConfig.KEY)
    private readonly auth: AuthConfig,
    private readonly cache: CacheService,
  ) {}

  async register(dto: CreateUserDto): Promise<AuthResult> {
    const user = await this.usersCall<PublicUser>(USERS_PATTERNS.CREATE, dto);
    return this.openSession(user);
  }

  async login(dto: ValidateUserByCredentialsDto): Promise<AuthResult> {
    const user = await this.usersCall<PublicUser>(
      USERS_PATTERNS.VALIDATE_CREDENTIALS,
      dto,
    );

    this.logger.log(`User ${user.id} (${user.email}) logged in`);
    return this.openSession(user);
  }

  async verify(sessionId: string): Promise<PublicUser> {
    // JWT guard already verified that passed token is valid
    // This method only validates if current session is active or not
    const session = await this.loadActiveSession(sessionId);
    if (!session) {
      this.logger.warn(`Session ${sessionId} is not active`);
      throw RpcErrors.unauthorized('Invalid or expired token');
    }

    const user = await this.findUserById(session.userId);
    if (!user) {
      this.logger.warn(
        `Session ${sessionId} refers to a user that no longer exists`,
      );
      throw RpcErrors.unauthorized('Invalid or expired token');
    }

    this.logger.debug(`Verified session ${sessionId} for user ${user.id}`);
    return user;
  }

  async refresh(dto: RefreshTokenDto): Promise<AuthResult> {
    const session = await this.sessions.findOneBy({
      refreshTokenHash: hashRefreshToken(dto.refreshToken),
    });
    if (!session || !isSessionActive(session)) {
      this.logger.warn('Refresh rejected: unknown or inactive session');
      throw RpcErrors.unauthorized('Invalid or expired refresh token');
    }

    const user = await this.findUserById(session.userId);
    if (!user) {
      this.logger.warn(`Session ${session.id} refers to a missing user`);
      throw RpcErrors.unauthorized('Invalid or expired refresh token');
    }

    const refreshToken = generateRefreshToken();
    // Compare-and-swap consumes the old token exactly once, even across replicas.
    // Checking revocation here also fences a concurrent logout.
    const patch = {
      refreshTokenHash: hashRefreshToken(refreshToken),
      expiresAt: nextExpiresAt(this.auth.refreshTtlMs),
    };
    const { affected } = await this.sessions.update(
      {
        id: session.id,
        refreshTokenHash: session.refreshTokenHash,
        revokedAt: IsNull(),
        expiresAt: MoreThan(new Date().toISOString()),
      },
      patch,
    );
    if (!affected) {
      throw RpcErrors.unauthorized('Invalid or expired refresh token');
    }

    await this.cache.del(sessionCacheKey(session.id));

    this.logger.log(`Rotated session ${session.id} for user ${user.id}`);
    return this.toAuthResult(user, session.id, refreshToken);
  }

  async logout(sessionId: string): Promise<LogoutResult> {
    const { affected } = await this.sessions.update(
      { id: sessionId, revokedAt: IsNull() },
      { revokedAt: new Date().toISOString() },
    );

    if (affected) {
      this.logger.log(`Revoked session ${sessionId}`);
    }

    await this.cache.del(sessionCacheKey(sessionId));

    return { success: true };
  }

  @Cron(CronExpression.EVERY_DAY_AT_3AM)
  async cleanupSessions(): Promise<number> {
    const { affected } = await this.sessions.delete([
      { expiresAt: LessThan(new Date().toISOString()) },
      { revokedAt: Not(IsNull()) },
    ]);

    if (affected) {
      this.logger.log(`Cleaned up ${affected} dead session(s)`);
    } else {
      this.logger.debug('No dead sessions to clean up');
    }

    return affected ?? 0;
  }

  private findUserById(userId: string): Promise<PublicUser | null> {
    return this.usersCall<PublicUser | null>(USERS_PATTERNS.FIND_BY_ID, userId);
  }

  private async usersCall<T>(pattern: string, payload: unknown): Promise<T> {
    try {
      return await firstValueFrom(this.users.send<T>(pattern, payload));
    } catch (error) {
      throw new RpcException(error as object);
    }
  }

  private async openSession(user: PublicUser): Promise<AuthResult> {
    const refreshToken = generateRefreshToken();
    const newSession = this.sessions.create({
      id: randomUUID(),
      userId: user.id,
      refreshTokenHash: hashRefreshToken(refreshToken),
      expiresAt: nextExpiresAt(this.auth.refreshTtlMs),
      revokedAt: null,
    });
    const savedSession = await this.sessions.save(newSession);

    this.logger.log(`Opened session ${savedSession.id} for user ${user.id}`);
    return this.toAuthResult(user, savedSession.id, refreshToken);
  }

  private async loadActiveSession(
    sessionId: string,
  ): Promise<SessionEntity | null> {
    const key = sessionCacheKey(sessionId);

    const cached = await this.cache.get<SessionEntity>(key);
    if (cached) {
      return isSessionActive(cached) ? cached : null;
    }

    const session = await this.sessions.findOneBy({ id: sessionId });
    if (!session || !isSessionActive(session)) {
      return null;
    }

    await this.cache.set(key, session);

    return session;
  }

  private toAuthResult(
    user: PublicUser,
    sessionId: string,
    refreshToken: string,
  ): AuthResult {
    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      sid: sessionId,
      role: user.role,
    };

    return {
      accessToken: this.jwtService.sign(payload),
      refreshToken,
      user,
    };
  }
}
